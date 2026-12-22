// Permanent regression test suite for Phase C.3C:
// Durable Maintenance Control Document (systemMaintenance/wpCredentialCutover),
// Strict Operator State Transitions with OCC Generation & Nanosecond Fencing,
// Multi-Instance In-Transaction Fencing, Fail-Closed Read/Malformed Guards,
// HTTP Route Freeze Enforcement (Connect/Import/Disconnect/Delete Website),
// and Zero-Network /api/health Maintenance Status Redaction.
// Uses ephemeral synthetic keys, synthetic JWTs, and mocked Admin Firestore adapter only.
// Run with: npx tsx --test tests/credential-maintenance.test.ts
import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp, type WpApplyDeps } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import { encryptSecretsV1 } from '../server/cryptoVault.ts';
import {
  AuthoritativeReadinessError,
  type AuthoritativeReadinessConfig,
  type RestrictedClientRuleVerifier,
  createAuthoritativeReadinessEngine,
} from '../server/authoritativeReadiness.ts';
import {
  CredentialMaintenanceError,
  MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
  SYSTEM_MAINTENANCE_COLLECTION,
  WP_CREDENTIAL_CUTOVER_DOC_ID,
  WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID,
  WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
  abortCredentialCutoverFreeze,
  assertConfiguredMaintenanceAllowsWrites,
  assertMaintenanceFencingInTransaction,
  getCredentialMaintenanceStatus,
  inspectDurableMaintenanceState,
  preflightMaintenanceWriteCheck,
  transitionCredentialMaintenanceState,
  type MaintenanceDocSnapshot,
  type MaintenanceFirestoreAdapter,
  type MaintenanceTimestamp,
  type MaintenanceTransactionHandle,
} from '../server/credentialMaintenance.ts';
import {
  DELETE_FIELD_SENTINEL,
  SERVER_TIMESTAMP_SENTINEL,
  deleteWebsiteServerAuthoritative,
  disconnectAuthorizedConnection,
  readAuthorizedConnection,
  saveAuthorizedConnection,
  updateConnectionStatusAfterImport,
  type AdminCredentialFirestoreAdapter,
  type AdminDocSnapshot,
  type AdminTransactionHandle,
  type ExactFirestoreTimestamp,
  type WpCredentialStorageRuntimeOptions,
} from '../server/wpCredentialStore.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = FIREBASE_CFG.projectId;
const DATABASE_ID = FIREBASE_CFG.firestoreDatabaseId;
const TEST_GEMINI_KEY = 'synthetic-legacy-gemini-test-key-c3c';

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = `maint-c3c-${crypto.randomUUID().slice(0, 8)}`;
  testCertRegistry[kid] = pubPem;

  const now = Math.floor(Date.now() / 1000);
  const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const headerB64 = b64url({ alg: 'RS256', kid });
  const payloadB64 = b64url({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: uid,
    iat: now - 10,
    auth_time: now - 10,
    exp: now + 3600,
    email: `${uid}@example.com`,
    email_verified: true,
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return {
    token: `${headerB64}.${payloadB64}.${sig}`,
    uid,
  };
}

function isLocalLoopbackUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const origFetch = globalThis.fetch;

function installCertOnlyFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (isLocalLoopbackUrl(rawUrl)) {
      return origFetch(input, init);
    }
    if (rawUrl.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
      return new Response(JSON.stringify(testCertRegistry), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
      });
    }
    throw new Error(`Unexpected external network call during test: ${rawUrl}`);
  }) as typeof fetch;
}

interface StoredRecord {
  data: Record<string, unknown>;
  updateTime: ExactFirestoreTimestamp | null;
}

function cloneRecord(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function materializeSentinels(
  incoming: Record<string, unknown>,
  txNow: ExactFirestoreTimestamp
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === SERVER_TIMESTAMP_SENTINEL || v === MAINTENANCE_SERVER_TIMESTAMP_SENTINEL) {
      out[k] = { ...txNow };
    } else if (v === DELETE_FIELD_SENTINEL) {
      continue;
    } else if (v !== undefined) {
      out[k] = JSON.parse(JSON.stringify(v));
    }
  }
  return out;
}

class SyntheticMaintenanceFirestoreStore
  implements AdminCredentialFirestoreAdapter, MaintenanceFirestoreAdapter
{
  readonly projectId: string;
  readonly databaseId: string;
  private collections = new Map<string, Map<string, StoredRecord>>();
  private tickSec = 1_765_500_000;
  private tickNano = 100_000;
  txCount = 0;
  getDocCount = 0;
  throwOnMaintenanceGet = false;
  throwOnTxMaintenanceGet = false;
  beforeCommitHook?: (writes: Array<{ op: string; col: string; id: string }>) => void;

  constructor(projectId = PROJECT_ID, databaseId = DATABASE_ID) {
    this.projectId = projectId;
    this.databaseId = databaseId;
  }

  private getCol(name: string): Map<string, StoredRecord> {
    let m = this.collections.get(name);
    if (!m) {
      m = new Map<string, StoredRecord>();
      this.collections.set(name, m);
    }
    return m;
  }

  nextTimestamp(): ExactFirestoreTimestamp {
    this.tickNano += 1000;
    return { seconds: this.tickSec, nanoseconds: this.tickNano };
  }

  seed(
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>,
    updateTime: ExactFirestoreTimestamp | null = this.nextTimestamp()
  ) {
    this.getCol(collectionPath).set(docId, {
      data: cloneRecord(data),
      updateTime: updateTime ? { ...updateTime } : null,
    });
  }

  readRaw(collectionPath: string, docId: string): StoredRecord | null {
    const rec = this.getCol(collectionPath).get(docId);
    if (!rec) return null;
    return {
      data: cloneRecord(rec.data),
      updateTime: rec.updateTime ? { ...rec.updateTime } : null,
    };
  }

  async getDoc<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<AdminDocSnapshot<T> & MaintenanceDocSnapshot<T>> {
    this.getDocCount += 1;
    if (
      this.throwOnMaintenanceGet &&
      collectionPath === SYSTEM_MAINTENANCE_COLLECTION &&
      docId === WP_CREDENTIAL_CUTOVER_DOC_ID
    ) {
      throw new Error('Simulated Firestore read failure');
    }
    const rec = this.getCol(collectionPath).get(docId);
    if (!rec) {
      return { exists: false, id: docId, updateTime: null, data: null };
    }
    return {
      exists: true,
      id: docId,
      updateTime: rec.updateTime ? { ...rec.updateTime } : null,
      data: cloneRecord(rec.data) as T,
    };
  }

  async runTransaction<R>(fn: (tx: AdminTransactionHandle & MaintenanceTransactionHandle) => Promise<R>): Promise<R> {
    this.txCount += 1;
    const txNow = this.nextTimestamp();
    const pendingWrites: Array<
      | { op: 'set'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'update'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'delete'; col: string; id: string }
    > = [];

    const handle: AdminTransactionHandle & MaintenanceTransactionHandle = {
      get: async <T = Record<string, unknown>>(collectionPath: string, docId: string) => {
        if (
          this.throwOnTxMaintenanceGet &&
          collectionPath === SYSTEM_MAINTENANCE_COLLECTION &&
          docId === WP_CREDENTIAL_CUTOVER_DOC_ID
        ) {
          throw new Error('Simulated Firestore transaction read failure');
        }
        return this.getDoc<T>(collectionPath, docId);
      },
      set: (collectionPath, docId, data) => {
        pendingWrites.push({ op: 'set', col: collectionPath, id: docId, data });
      },
      update: (collectionPath, docId, data) => {
        pendingWrites.push({ op: 'update', col: collectionPath, id: docId, data });
      },
      delete: (collectionPath, docId) => {
        pendingWrites.push({ op: 'delete', col: collectionPath, id: docId });
      },
    };

    const result = await fn(handle);
    this.beforeCommitHook?.(
      pendingWrites.map((w) => ({ op: w.op, col: w.col, id: w.id }))
    );

    const staged = new Map<string, Map<string, StoredRecord>>();
    for (const [k, m] of this.collections.entries()) {
      const cloneMap = new Map<string, StoredRecord>();
      for (const [dk, dv] of m.entries()) {
        cloneMap.set(dk, {
          data: cloneRecord(dv.data),
          updateTime: dv.updateTime ? { ...dv.updateTime } : null,
        });
      }
      staged.set(k, cloneMap);
    }

    for (const w of pendingWrites) {
      let colMap = staged.get(w.col);
      if (!colMap) {
        colMap = new Map<string, StoredRecord>();
        staged.set(w.col, colMap);
      }
      if (w.op === 'delete') {
        colMap.delete(w.id);
      } else if (w.op === 'set') {
        colMap.set(w.id, {
          data: materializeSentinels(w.data, txNow),
          updateTime: { ...txNow },
        });
      } else if (w.op === 'update') {
        const existing = colMap.get(w.id);
        if (!existing) {
          throw new Error(`Cannot update non-existent doc ${w.col}/${w.id}`);
        }
        const merged = cloneRecord(existing.data);
        for (const [k, v] of Object.entries(w.data)) {
          if (v === DELETE_FIELD_SENTINEL) {
            delete merged[k];
          } else if (v === SERVER_TIMESTAMP_SENTINEL || v === MAINTENANCE_SERVER_TIMESTAMP_SENTINEL) {
            merged[k] = { ...txNow };
          } else if (v !== undefined) {
            merged[k] = JSON.parse(JSON.stringify(v));
          }
        }
        colMap.set(w.id, {
          data: merged,
          updateTime: { ...txNow },
        });
      }
    }

    this.collections = staged;
    return result;
  }
}

function createPassingReadinessSetup(nowFn = () => Date.now()) {
  const engine = createAuthoritativeReadinessEngine({
    ttlMs: 30_000,
    now: nowFn,
    expectedProjectId: PROJECT_ID,
    expectedDatabaseId: DATABASE_ID,
  });
  const clientRuleVerifier: RestrictedClientRuleVerifier = {
    verifierId: 'c3c_synthetic_rule_probe',
    isConfigured: true,
    isSynthetic: true,
    verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => ({
      authContextType: 'verified_non_admin_client',
      projectId,
      databaseId,
      attemptId,
      wpConnectionSecretsDenied: true,
      wpConnectionsClientWriteDenied: true,
      verifierId: 'c3c_synthetic_rule_probe',
      checkedAtMs: nowFn(),
    }),
  };
  const readinessConfig: AuthoritativeReadinessConfig = {
    ttlMs: 30_000,
    now: nowFn,
    expectedProjectId: PROJECT_ID,
    expectedDatabaseId: DATABASE_ID,
  };
  return { engine, clientRuleVerifier, readinessConfig };
}

async function seedAuthoritativeReadyEnv(
  store: SyntheticMaintenanceFirestoreStore
): Promise<WpCredentialStorageRuntimeOptions> {
  const { engine, clientRuleVerifier, readinessConfig } = createPassingReadinessSetup();
  await engine.ensureReady({
    storageMode: 'authoritative',
    adminConfigValid: true,
    adminNamedDatabaseEnforced: true,
    adminErrorCode: 'ok',
    binding: {
      appName: 'rankpilot-synthetic',
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      credentialFingerprint: 'synthetic-c3c',
      emulatorHost: null,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
      isProduction: false,
    },
    connectivityProbe: async () => {},
    clientRuleVerifier,
    isProduction: false,
    runtimeConfig: readinessConfig,
  });

  return {
    storageMode: 'authoritative',
    adminStore: store,
    adminConnectivityVerified: true,
    securityRulesCutoverVerified: true,
    readinessEngine: engine,
    readinessOptions: {
      ...readinessConfig,
      connectivityProbe: async () => {},
      clientRuleVerifier,
    },
    vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
    isProduction: false,
    maintenanceOptions: {
      isProduction: false,
      expectedProjectId: PROJECT_ID,
      expectedDatabaseId: DATABASE_ID,
    },
  };
}

afterEach(() => {
  globalThis.fetch = origFetch;
});

after(() => {
  globalThis.fetch = origFetch;
});

describe('Phase C.3C — Durable Maintenance State, Multi-Instance Fencing, and Write-Freeze Security', () => {
  it('1. Disabled / active default preserves legacy mode and reports zero-network health status cleanly', async () => {
    installCertOnlyFetchMock();
    const store = new SyntheticMaintenanceFirestoreStore();
    const userA = createTestAuthFixture(PROJECT_ID, 'user_c3c_1');

    const legacyMem = new Map<string, { data: Record<string, unknown>; updateTime: string }>([
      ['websites/site_1', { data: { ownerId: userA.uid, url: 'https://example.com' }, updateTime: '2026-12-09T00:00:00.123456Z' }],
    ]);

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'legacy',
        adminStore: store,
      },
      wpApplyDeps: {
        fsGetDoc: async <T>(_tok: string, col: string, id: string) =>
          (legacyMem.get(`${col}/${id}`)?.data as T) ?? null,
        fsGetDocWithMeta: async <T>(_tok: string, col: string, id: string) => {
          const item = legacyMem.get(`${col}/${id}`);
          return item ? { data: item.data as T, updateTime: item.updateTime } : null;
        },
        fsCreateDoc: async (_tok, col, id, data) => {
          legacyMem.set(`${col}/${id}`, { data: { ...data }, updateTime: '2026-12-09T00:00:01.000001Z' });
        },
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async () => ({
          normalizedSiteUrl: 'https://example.com',
          seoPlugin: 'yoast',
          wpVerified: true,
          wcVerified: false,
          message: 'Verified OK',
        }),
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as { port: number }).port;
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        maintenance: {
          state: string;
          generation: number | null;
          writeFrozen: boolean;
          durableStateVerified: boolean;
          statusCode: string;
        };
        capabilities: {
          wpCredentialMaintenanceState: string;
          wpCredentialWriteFrozen: boolean;
        };
      };
      assert.equal(health.ok, true);
      assert.equal(health.maintenance.state, 'active');
      assert.equal(health.maintenance.writeFrozen, false);
      assert.equal(health.maintenance.durableStateVerified, false);
      assert.equal(health.maintenance.statusCode, 'ok');
      assert.equal(health.capabilities.wpCredentialMaintenanceState, 'active');
      assert.equal(health.capabilities.wpCredentialWriteFrozen, false);
      assert.equal(store.getDocCount, 0, 'GET /api/health must perform zero Firestore reads');
      assert.equal(store.txCount, 0, 'GET /api/health must perform zero Firestore transactions');

      const connectRes = await fetch(`http://127.0.0.1:${port}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${userA.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site_1',
          siteUrl: 'https://example.com',
          wpUsername: 'admin',
          wpAppPassword: 'secret-app-password',
        }),
      });
      assert.equal(connectRes.status, 200);
      assert.ok(legacyMem.has('wpConnections/site_1'));
    } finally {
      await closeHttpServer(server);
    }
  });

  it('2. Maintenance state machine enforces operator auth, valid transitions, OCC timestamps, and generation monotonicity', async () => {
    const store = new SyntheticMaintenanceFirestoreStore();

    // Unauthorized attempt rejected (403)
    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: false,
          operatorId: 'alice-ops',
          targetState: 'maintenance_read_only',
          expectedGeneration: 0,
          reason: 'Cutover freeze requested',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_UNAUTHORIZED' &&
        err.status === 403
    );

    // Direct unseeded -> cutover_frozen blocked
    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'alice-ops',
          targetState: 'cutover_frozen',
          expectedGeneration: 0,
          reason: 'Skip stage',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_INVALID_TRANSITION'
    );

    // Initialize -> active (gen 1)
    const t1 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'alice-ops',
      targetState: 'active',
      expectedGeneration: 0,
      reason: 'Seed initial active control doc',
    });
    assert.equal(t1.state, 'active');
    assert.equal(t1.generation, 1);
    assert.equal(t1.freezeToken, null);

    // Invalid jump active -> cutover_frozen rejected (must stage maintenance_read_only first)
    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'alice-ops',
          targetState: 'cutover_frozen',
          expectedGeneration: 1,
          reason: 'Unsafe direct jump',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_INVALID_TRANSITION'
    );

    // active -> maintenance_read_only (gen 2)
    const t2 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'alice-ops',
      targetState: 'maintenance_read_only',
      expectedGeneration: 1,
      reason: 'Drain in-flight requests',
    });
    assert.equal(t2.state, 'maintenance_read_only');
    assert.equal(t2.generation, 2);

    // Stale expectedGeneration rejected
    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'alice-ops',
          targetState: 'cutover_frozen',
          expectedGeneration: 1,
          reason: 'Stale gen',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_FENCING_MISMATCH'
    );

    // maintenance_read_only -> cutover_frozen (gen 3, mints freezeToken)
    const t3 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'alice-ops',
      targetState: 'cutover_frozen',
      expectedGeneration: 2,
      reason: 'Exclusive credential relocation',
    });
    assert.equal(t3.state, 'cutover_frozen');
    assert.equal(t3.generation, 3);
    assert.ok(t3.freezeToken && t3.freezeToken.startsWith('frz_3_'));

    // Exiting cutover_frozen without durable completion verification is rejected fail-closed
    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'alice-ops',
          targetState: 'active',
          expectedGeneration: 3,
          reason: 'Unsafe unfreeze before completion proof',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_RELOCATION_INCOMPLETE'
    );

    // Concurrent nanosecond updateTime tamper between stage1 read and tx commit aborts
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
      verified: true,
      maintenanceGeneration: 3,
      freezeToken: t3.freezeToken,
      migrationId: 'mig_test_2',
      totalScanned: 2,
      verifiedAlreadyRelocatedCount: 2,
      pendingRelocationCount: 0,
      relocatedWithLegacyResidueCount: 0,
      conflictingCount: 0,
      malformedCount: 0,
      orphanedCount: 0,
      legacyCiphertextRemainingCount: 0,
      verifiedBy: 'alice-ops',
      verifiedAtMs: Date.now(),
      progressDocUpdateTime: null,
    });

    const prevRunTx = store.runTransaction.bind(store);
    let racedOnce = false;
    store.runTransaction = (async (fn) => {
      if (!racedOnce) {
        racedOnce = true;
        // Concurrent operator write updates updateTime before tx runs
        store.seed(
          SYSTEM_MAINTENANCE_COLLECTION,
          WP_CREDENTIAL_CUTOVER_DOC_ID,
          {
            state: 'cutover_frozen',
            generation: 3,
            freezeToken: t3.freezeToken,
            reason: 'Concurrent touch',
            updatedBy: 'bob-ops',
          },
          store.nextTimestamp()
        );
      }
      return prevRunTx(fn);
    }) as typeof store.runTransaction;

    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'alice-ops',
          targetState: 'active',
          expectedGeneration: 3,
          reason: 'Resume after race',
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'CONCURRENT_MODIFICATION'
    );
    store.runTransaction = prevRunTx;

    // cutover_frozen -> active (gen 4) succeeds once verified completion proof exists
    const t4 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'alice-ops',
      targetState: 'active',
      expectedGeneration: 3,
      reason: 'Cutover verification passed',
    });
    assert.equal(t4.state, 'active');
    assert.equal(t4.generation, 4);
    assert.equal(t4.freezeToken, null);
  });

  it('3. Write routes (/connect, /import, /disconnect, DELETE /websites/:id) fail closed with 503 during durable freeze without partial writes or HTTP freeze endpoint', async () => {
    installCertOnlyFetchMock();
    const store = new SyntheticMaintenanceFirestoreStore();
    const userA = createTestAuthFixture(PROJECT_ID, 'user_c3c_freeze');
    const storageOpts = await seedAuthoritativeReadyEnv(store);

    const legacyCipher = encryptSecretsV1(
      {
        wpUsername: 'wpadmin',
        wpAppPassword: 'app-password-secret',
        wcConsumerKey: '',
        wcConsumerSecret: '',
      },
      { geminiKey: TEST_GEMINI_KEY }
    );

    store.seed('websites', 'site_frozen', {
      ownerId: userA.uid,
      trackingId: 'trk_frozen',
      url: 'https://frozen-site.example',
    });
    store.seed('trackingKeys', 'trk_frozen', {
      ownerId: userA.uid,
      websiteId: 'site_frozen',
      trackingId: 'trk_frozen',
    });
    store.seed('wpConnections', 'site_frozen', {
      ownerId: userA.uid,
      websiteId: 'site_frozen',
      siteUrl: 'https://frozen-site.example',
      wpUsername: 'wpadmin',
      seoPlugin: 'rank_math',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: legacyCipher,
      status: 'connected',
    });

    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'sec-ops',
      targetState: 'maintenance_read_only',
      expectedGeneration: 0,
      reason: 'Scheduled credential cutover window',
    });

    let fsCreatesCalled = 0;
    let wpVerifyCalled = 0;
    const deps: WpApplyDeps = {
      fsGetDoc: async () => null,
      fsCreateDoc: async () => {
        fsCreatesCalled += 1;
      },
      fsUpdateDoc: async () => {
        fsCreatesCalled += 1;
      },
      fsWriteSyncLog: async () => {},
      verifyWordPressConnection: async () => {
        wpVerifyCalled += 1;
        return {
          normalizedSiteUrl: 'https://frozen-site.example',
          seoPlugin: 'rank_math',
          wpVerified: true,
          wcVerified: false,
          message: 'Verified',
        };
      },
      importWordPressCatalog: async () => ({
        entities: [
          {
            remoteId: 101,
            entityType: 'post',
            title: 'Should never be imported while frozen',
            slug: 'frozen',
            url: 'https://frozen-site.example/frozen',
            status: 'publish',
            description: 'Body',
            shortDescription: '',
            seoTitle: '',
            seoDescription: '',
            focusKeyword: '',
            seoPlugin: 'rank_math',
            imagesCount: 0,
            missingAltCount: 0,
          },
        ],
        warnings: [],
      }),
    };

    const app = createApp({
      wpCredentialStorageOptions: storageOpts,
      wpApplyDeps: deps,
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as { port: number }).port;
      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${userA.token}`,
      };

      // Confirm no public HTTP maintenance mutation endpoints exist
      for (const route of ['/api/admin/maintenance', '/api/maintenance', '/api/wordpress/maintenance']) {
        const res = await fetch(`http://127.0.0.1:${port}${route}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ state: 'active' }),
        });
        assert.equal(res.status, 404, `Unexpected maintenance HTTP endpoint ${route}`);
      }

      // Connect rejected fail-closed (503 MAINTENANCE_WRITE_FROZEN) before Stage 2 WP verification
      const connectRes = await fetch(`http://127.0.0.1:${port}/api/wordpress/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          websiteId: 'site_frozen',
          siteUrl: 'https://frozen-site.example',
          wpUsername: 'wpadmin',
          wpAppPassword: 'new-password',
        }),
      });
      assert.equal(connectRes.status, 503);
      const connectJson = (await connectRes.json()) as { code?: string };
      assert.equal(connectJson.code, 'MAINTENANCE_WRITE_FROZEN');
      assert.equal(wpVerifyCalled, 0);

      // Import rejected BEFORE touching wpEntities or wpConnections
      const importRes = await fetch(`http://127.0.0.1:${port}/api/wordpress/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ websiteId: 'site_frozen' }),
      });
      assert.equal(importRes.status, 503);
      const importJson = (await importRes.json()) as { code?: string };
      assert.equal(importJson.code, 'MAINTENANCE_WRITE_FROZEN');
      assert.equal(fsCreatesCalled, 0);

      // Disconnect rejected and credentials untouched
      const disconnectRes = await fetch(
        `http://127.0.0.1:${port}/api/wordpress/disconnect?websiteId=site_frozen`,
        { method: 'DELETE', headers }
      );
      assert.equal(disconnectRes.status, 503);
      assert.equal(((await disconnectRes.json()) as { code?: string }).code, 'MAINTENANCE_WRITE_FROZEN');
      assert.ok(store.readRaw('wpConnections', 'site_frozen'));

      // Atomic website delete rejected and docs preserved
      const delRes = await fetch(`http://127.0.0.1:${port}/api/websites/site_frozen`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(delRes.status, 503);
      assert.equal(((await delRes.json()) as { code?: string }).code, 'MAINTENANCE_WRITE_FROZEN');
      assert.ok(store.readRaw('websites', 'site_frozen'));
      assert.ok(store.readRaw('trackingKeys', 'trk_frozen'));
      assert.ok(store.readRaw('wpConnections', 'site_frozen'));
    } finally {
      await closeHttpServer(server);
    }
  });

  it('4. Multi-instance durable fencing aborts in-flight save/disconnect/delete/import transactions when another instance freezes or bumps generation', async () => {
    const store = new SyntheticMaintenanceFirestoreStore();
    const storageOpts = await seedAuthoritativeReadyEnv(store);
    const uid = 'user_c3c_race';

    store.seed('websites', 'site_race', {
      ownerId: uid,
      trackingId: 'trk_race',
      url: 'https://race.example',
    });
    store.seed('trackingKeys', 'trk_race', {
      ownerId: uid,
      websiteId: 'site_race',
      trackingId: 'trk_race',
    });

    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-1',
      targetState: 'active',
      expectedGeneration: 0,
      reason: 'Baseline active state',
    });

    // Case A: Instance A starts saveAuthorizedConnection while active (gen 1);
    // during Stage 2 verification, Instance B transitions maintenance to cutover_frozen.
    await assert.rejects(
      () =>
        saveAuthorizedConnection({
          uid,
          websiteId: 'site_race',
          siteUrl: 'https://race.example',
          wpUsername: 'admin',
          wpAppPassword: 'initial-password',
          verifyWordPressConnection: async ({ siteUrl }) => {
            // Simulate Instance B freezing maintenance during external WP verification
            await transitionCredentialMaintenanceState({
              adapter: store,
              operatorAuthorized: true,
              operatorId: 'ops-2',
              targetState: 'maintenance_read_only',
              expectedGeneration: 1,
              reason: 'Emergency cutover freeze during flight',
            });
            return {
              normalizedSiteUrl: siteUrl,
              seoPlugin: 'rank_math',
              wpVerified: true,
              wcVerified: false,
              message: 'Verified',
            };
          },
          options: storageOpts,
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WRITE_FROZEN'
    );
    assert.equal(store.readRaw('wpConnections', 'site_race'), null);
    assert.equal(store.readRaw('wpConnectionSecrets', 'site_race'), null);

    // Unfreeze back to active (gen 3) and create a real connection so disconnect/delete/import can be tested
    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-2',
      targetState: 'active',
      expectedGeneration: 2,
      reason: 'Resume normal ops',
    });

    const saved = await saveAuthorizedConnection({
      uid,
      websiteId: 'site_race',
      siteUrl: 'https://race.example',
      wpUsername: 'admin',
      wpAppPassword: 'initial-password',
      verifyWordPressConnection: async ({ siteUrl }) => ({
        normalizedSiteUrl: siteUrl,
        seoPlugin: 'rank_math',
        wpVerified: true,
        wcVerified: false,
        message: 'Verified',
      }),
      options: storageOpts,
    });
    assert.equal(saved.connected, true);
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_race'));

    // Case B: Instance A passes preflightMaintenanceWriteCheck at gen 3 ('active'),
    // Instance B cycles active(3) -> maintenance_read_only(4) -> active(5),
    // then Instance A executes assertMaintenanceFencingInTransaction inside runTransaction -> ABORTS!
    const staleLease = await preflightMaintenanceWriteCheck({
      adapter: store,
      options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
    });
    assert.equal(staleLease.expectedGeneration, 3);

    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-2',
      targetState: 'maintenance_read_only',
      expectedGeneration: 3,
      reason: 'Brief freeze cycle',
    });
    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-2',
      targetState: 'active',
      expectedGeneration: 4,
      reason: 'Resume after brief cycle',
    });

    await assert.rejects(
      () =>
        store.runTransaction(async (tx) => {
          await assertMaintenanceFencingInTransaction(tx, staleLease);
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_FENCING_MISMATCH'
    );

    // Case C: Wrap disconnectAuthorizedConnection / updateConnectionStatusAfterImport / deleteWebsiteServerAuthoritative
    // so maintenance becomes frozen right before tx commits -> all abort atomically without mutating docs
    const connMetaBefore = store.readRaw('wpConnections', 'site_race')!;
    const siteMetaBefore = store.readRaw('websites', 'site_race')!;

    const wrapFreezeOnTx = (currentGen: number) => {
      const origTx = store.runTransaction.bind(store);
      let tripped = false;
      store.runTransaction = (async (fn) => {
        if (!tripped) {
          tripped = true;
          await transitionCredentialMaintenanceState({
            adapter: store,
            operatorAuthorized: true,
            operatorId: 'ops-fence',
            targetState: 'maintenance_read_only',
            expectedGeneration: currentGen,
            reason: 'Race freeze inside tx',
          });
        }
        return origTx(fn);
      }) as typeof store.runTransaction;
      return () => {
        store.runTransaction = origTx;
      };
    };

    const restore1 = wrapFreezeOnTx(5);
    await assert.rejects(
      () =>
        updateConnectionStatusAfterImport({
          uid,
          websiteId: 'site_race',
          expectedWebsiteUpdateTime: siteMetaBefore.updateTime!,
          expectedConnUpdateTime: connMetaBefore.updateTime!,
          lastSyncAt: new Date().toISOString(),
          seoPlugin: 'yoast',
          syncMessage: 'Should abort',
          options: storageOpts,
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WRITE_FROZEN'
    );
    restore1();
    assert.equal(store.readRaw('wpConnections', 'site_race')?.data.seoPlugin, 'rank_math');

    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-fence',
      targetState: 'active',
      expectedGeneration: 6,
      reason: 'Restore for next tx race',
    });

    const restore2 = wrapFreezeOnTx(7);
    await assert.rejects(
      () =>
        disconnectAuthorizedConnection({
          uid,
          websiteId: 'site_race',
          options: storageOpts,
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WRITE_FROZEN'
    );
    restore2();
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_race'));

    await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-fence',
      targetState: 'active',
      expectedGeneration: 8,
      reason: 'Restore for delete tx race',
    });

    const restore3 = wrapFreezeOnTx(9);
    await assert.rejects(
      () =>
        deleteWebsiteServerAuthoritative({
          uid,
          websiteId: 'site_race',
          options: storageOpts,
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WRITE_FROZEN'
    );
    restore3();
    assert.ok(store.readRaw('websites', 'site_race'));
    assert.ok(store.readRaw('trackingKeys', 'trk_race'));
    assert.ok(store.readRaw('wpConnections', 'site_race'));
    assert.ok(store.readRaw('wpConnectionSecrets', 'site_race'));
  });

  it('5. Fails closed when maintenance control doc is unreadable, malformed, missing in production, or configuredMode is invalid', async () => {
    const store = new SyntheticMaintenanceFirestoreStore();

    // Unreadable maintenance doc fails closed
    store.throwOnMaintenanceGet = true;
    await assert.rejects(
      () =>
        preflightMaintenanceWriteCheck({
          adapter: store,
          options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_STATE_UNAVAILABLE'
    );
    await assert.rejects(
      () =>
        inspectDurableMaintenanceState({
          adapter: store,
          options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_STATE_UNAVAILABLE'
    );
    store.throwOnMaintenanceGet = false;

    // Missing maintenance doc fails closed in authoritative production or when requireDurableDoc=true
    await assert.rejects(
      () =>
        preflightMaintenanceWriteCheck({
          adapter: store,
          options: {
            requireDurableDoc: true,
            isProduction: false,
            expectedProjectId: PROJECT_ID,
            expectedDatabaseId: DATABASE_ID,
          },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_STATE_UNAVAILABLE'
    );

    // Malformed generation (0 or non-integer) fails closed
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID, {
      state: 'active',
      generation: 0,
      freezeToken: null,
      reason: 'Corrupt generation',
      updatedBy: 'unknown',
    });
    await assert.rejects(
      () =>
        preflightMaintenanceWriteCheck({
          adapter: store,
          options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_INVALID_STATE'
    );

    // cutover_frozen missing freezeToken fails closed as invalid state
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID, {
      state: 'cutover_frozen',
      generation: 2,
      freezeToken: null,
      reason: 'Missing token',
      updatedBy: 'unknown',
    });
    await assert.rejects(
      () =>
        preflightMaintenanceWriteCheck({
          adapter: store,
          options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_INVALID_STATE'
    );

    // Invalid configuredMode fails closed synchronously
    assert.throws(
      () => assertConfiguredMaintenanceAllowsWrites({ configuredMode: 'bogus_mode' }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_INVALID_STATE'
    );
    const badStatus = getCredentialMaintenanceStatus({ configuredMode: 'bogus_mode' });
    assert.equal(badStatus.state, 'invalid');
    assert.equal(badStatus.writeFrozen, true);
    assert.equal(badStatus.statusCode, 'MAINTENANCE_INVALID_STATE');
  });

  it('6. Health endpoint reports configured maintenance freeze cleanly without leaking sensitive tokens/reasons and allows readAuthorizedConnection while frozen', async () => {
    installCertOnlyFetchMock();
    const store = new SyntheticMaintenanceFirestoreStore();
    const storageOpts = await seedAuthoritativeReadyEnv(store);
    const userA = createTestAuthFixture(PROJECT_ID, 'user_c3c_read');

    const legacyCipher = encryptSecretsV1(
      {
        wpUsername: 'wpreader',
        wpAppPassword: 'app-password-read-only',
        wcConsumerKey: '',
        wcConsumerSecret: '',
      },
      { geminiKey: TEST_GEMINI_KEY }
    );
    store.seed('websites', 'site_ro', { ownerId: userA.uid, url: 'https://ro.example' });
    store.seed('wpConnections', 'site_ro', {
      ownerId: userA.uid,
      websiteId: 'site_ro',
      siteUrl: 'https://ro.example',
      wpUsername: 'wpreader',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: legacyCipher,
      status: 'connected',
    });

    const freezeResult = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'secret-operator@internal.corp',
      targetState: 'maintenance_read_only',
      expectedGeneration: 0,
      reason: 'Internal incident #9991',
    });
    const frozenResult = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'secret-operator@internal.corp',
      targetState: 'cutover_frozen',
      expectedGeneration: freezeResult.generation,
      reason: 'Relocating credentials',
    });
    assert.ok(frozenResult.freezeToken);

    const observed = await inspectDurableMaintenanceState({
      adapter: store,
      options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
    });
    assert.equal(observed.state, 'cutover_frozen');
    assert.equal(observed.writeFrozen, true);
    assert.equal(observed.durableStateVerified, true);

    const app = createApp({
      wpCredentialStorageOptions: {
        ...storageOpts,
        maintenanceOptions: {
          ...storageOpts.maintenanceOptions,
          configuredMode: 'cutover_frozen',
          observedState: observed,
        },
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as { port: number }).port;
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
      const rawHealthText = await healthRes.text();
      assert.ok(!rawHealthText.includes(frozenResult.freezeToken!));
      assert.ok(!rawHealthText.includes('secret-operator@internal.corp'));
      assert.ok(!rawHealthText.includes('Internal incident'));
      const healthJson = JSON.parse(rawHealthText) as {
        maintenance: {
          state: string;
          generation: number | null;
          writeFrozen: boolean;
          statusCode: string;
        };
      };
      assert.equal(healthJson.maintenance.state, 'cutover_frozen');
      assert.equal(healthJson.maintenance.generation, 2);
      assert.equal(healthJson.maintenance.writeFrozen, true);
      assert.equal(healthJson.maintenance.statusCode, 'MAINTENANCE_WRITE_FROZEN');

      // Read-only credential read still succeeds for authorized owner while frozen
      const readRes = await readAuthorizedConnection({
        uid: userA.uid,
        websiteId: 'site_ro',
        options: storageOpts,
      });
      assert.equal(readRes.source, 'legacy');
      assert.equal(readRes.secrets.wpAppPassword, 'app-password-read-only');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('7. Maintenance unfreeze protection blocks incomplete/active/stale exit from cutover_frozen and abortCredentialCutoverFreeze recovers strictly into read-only mode', async () => {
    const store = new SyntheticMaintenanceFirestoreStore();
    const fixedNow = 1_765_550_000_000;

    // Enter active(1) -> maintenance_read_only(2) -> cutover_frozen(3)
    const g1 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-unfreeze',
      targetState: 'active',
      expectedGeneration: 0,
      reason: 'Init',
    });
    const g2 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-unfreeze',
      targetState: 'maintenance_read_only',
      expectedGeneration: g1.generation,
      reason: 'Drain',
    });
    const g3 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-unfreeze',
      targetState: 'cutover_frozen',
      expectedGeneration: g2.generation,
      reason: 'Freeze',
    });

    // 1) Block BOTH cutover_frozen -> active AND cutover_frozen -> maintenance_read_only when no completion doc exists
    for (const targetState of ['active', 'maintenance_read_only'] as const) {
      await assert.rejects(
        () =>
          transitionCredentialMaintenanceState({
            adapter: store,
            operatorAuthorized: true,
            operatorId: 'ops-unfreeze',
            targetState,
            expectedGeneration: g3.generation,
            reason: 'Premature exit',
            options: { now: () => fixedNow },
          }),
        (err: unknown) =>
          err instanceof CredentialMaintenanceError &&
          err.code === 'MAINTENANCE_RELOCATION_INCOMPLETE'
      );
    }

    // 2) Active worker lease blocks unfreeze with MAINTENANCE_WORKER_ACTIVE
    const progressTs = store.nextTimestamp();
    store.seed(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
      {
        status: 'running',
        leaseActive: true,
        leaseOwnerWorkerId: 'worker-running-1',
        leaseGeneration: 1,
        leaseToken: 'lease_1_abc',
        leaseExpiresAtMs: fixedNow + 30_000,
        maintenanceGeneration: g3.generation,
        freezeToken: g3.freezeToken,
        migrationId: 'mig_running',
      },
      progressTs
    );
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
      verified: true,
      maintenanceGeneration: g3.generation,
      freezeToken: g3.freezeToken,
      migrationId: 'mig_running',
      totalScanned: 1,
      verifiedAlreadyRelocatedCount: 1,
      pendingRelocationCount: 0,
      relocatedWithLegacyResidueCount: 0,
      conflictingCount: 0,
      malformedCount: 0,
      orphanedCount: 0,
      legacyCiphertextRemainingCount: 0,
      verifiedBy: 'ops-unfreeze',
      verifiedAtMs: fixedNow,
      progressDocUpdateTime: progressTs,
    });

    await assert.rejects(
      () =>
        transitionCredentialMaintenanceState({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'ops-unfreeze',
          targetState: 'active',
          expectedGeneration: g3.generation,
          reason: 'Worker still active',
          options: { now: () => fixedNow },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WORKER_ACTIVE'
    );

    // 3) Unresolved/conflicting/wrong-gen/stale-progress completion records blocked
    store.seed(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
      {
        status: 'completed',
        leaseActive: false,
        maintenanceGeneration: g3.generation,
        freezeToken: g3.freezeToken,
        migrationId: 'mig_running',
      },
      progressTs
    );

    const badCompletionPayloads = [
      { pendingRelocationCount: 1 },
      { relocatedWithLegacyResidueCount: 1 },
      { conflictingCount: 1 },
      { malformedCount: 1 },
      { orphanedCount: 1 },
      { legacyCiphertextRemainingCount: 1 },
      { maintenanceGeneration: g3.generation - 1 },
      { freezeToken: 'frz_wrong_token' },
      { progressDocUpdateTime: store.nextTimestamp() }, // Progress mutated after verification!
    ];

    for (const bad of badCompletionPayloads) {
      store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
        verified: true,
        maintenanceGeneration: g3.generation,
        freezeToken: g3.freezeToken,
        migrationId: 'mig_running',
        totalScanned: 1,
        verifiedAlreadyRelocatedCount: 1,
        pendingRelocationCount: 0,
        relocatedWithLegacyResidueCount: 0,
        conflictingCount: 0,
        malformedCount: 0,
        orphanedCount: 0,
        legacyCiphertextRemainingCount: 0,
        verifiedBy: 'ops-unfreeze',
        verifiedAtMs: fixedNow,
        progressDocUpdateTime: progressTs,
        ...bad,
      });
      await assert.rejects(
        () =>
          transitionCredentialMaintenanceState({
            adapter: store,
            operatorAuthorized: true,
            operatorId: 'ops-unfreeze',
            targetState: 'active',
            expectedGeneration: g3.generation,
            reason: 'Bad completion',
            options: { now: () => fixedNow },
          }),
        (err: unknown) =>
          err instanceof CredentialMaintenanceError &&
          err.code === 'MAINTENANCE_RELOCATION_INCOMPLETE'
      );
    }

    // 4) abortCredentialCutoverFreeze requires explicit confirmation, blocks active worker, and clears expired worker lease strictly into maintenance_read_only
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      status: 'running',
      leaseActive: true,
      leaseOwnerWorkerId: 'crashed-worker',
      leaseExpiresAtMs: fixedNow + 20_000,
      maintenanceGeneration: g3.generation,
      freezeToken: g3.freezeToken,
      migrationId: 'mig_running',
    });

    await assert.rejects(
      () =>
        abortCredentialCutoverFreeze({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'ops-unfreeze',
          abortConfirmed: false,
          expectedGeneration: g3.generation,
          abortReason: 'Missing confirm flag',
          options: { now: () => fixedNow },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError &&
        err.code === 'MAINTENANCE_ABORT_CONFIRMATION_REQUIRED'
    );

    await assert.rejects(
      () =>
        abortCredentialCutoverFreeze({
          adapter: store,
          operatorAuthorized: true,
          operatorId: 'ops-unfreeze',
          abortConfirmed: true,
          expectedGeneration: g3.generation,
          abortReason: 'Active lease must block abort',
          options: { now: () => fixedNow },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WORKER_ACTIVE'
    );

    // Advance past worker lease expiry -> abort succeeds ONLY into maintenance_read_only and clears stale lease
    const aborted = await abortCredentialCutoverFreeze({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-unfreeze',
      abortConfirmed: true,
      expectedGeneration: g3.generation,
      expectedFreezeToken: g3.freezeToken!,
      abortReason: 'Worker crashed cleanly aborted for investigation',
      options: { now: () => fixedNow + 25_000 },
    });
    assert.equal(aborted.state, 'maintenance_read_only');
    assert.equal(aborted.generation, 4);
    assert.equal(aborted.freezeToken, null);
    assert.equal(aborted.clearedExpiredWorkerLease, true);
    assert.equal(store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID)?.data.leaseActive, false);

    // Confirm writes remain frozen in maintenance_read_only after abort
    await assert.rejects(
      () =>
        preflightMaintenanceWriteCheck({
          adapter: store,
          options: { isProduction: false, expectedProjectId: PROJECT_ID, expectedDatabaseId: DATABASE_ID },
        }),
      (err: unknown) =>
        err instanceof CredentialMaintenanceError && err.code === 'MAINTENANCE_WRITE_FROZEN'
    );

    // Re-entering cutover_frozen (gen 5) invalidates prior completion doc
    store.seed(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
      verified: true,
      maintenanceGeneration: 4,
      freezeToken: 'old_frz',
    });
    const g5 = await transitionCredentialMaintenanceState({
      adapter: store,
      operatorAuthorized: true,
      operatorId: 'ops-unfreeze',
      targetState: 'cutover_frozen',
      expectedGeneration: aborted.generation,
      reason: 'Re-enter freeze',
    });
    assert.equal(g5.generation, 5);
    assert.equal(
      store.readRaw(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID)?.data.verified,
      false
    );
  });
});

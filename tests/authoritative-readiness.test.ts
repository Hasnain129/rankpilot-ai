// Permanent behavioral test suite for Phase C.3A:
// Serverless Readiness Engine, Bounded TTL & Timeouts, Single-Flight Coalescing,
// Exponential Backoff, Stale Async Completion Guards, Independent Serverless Isolates,
// Production Fail-Closed Bypass Rejection, and Stage 2 -> Stage 3 Pre-Commit Revalidation.
// Uses ephemeral synthetic keys, synthetic JWTs, fake deterministic clocks, and mocked Admin Firestore only.
// Run with: npx tsx --test tests/authoritative-readiness.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../server/app.ts';
import {
  AuthoritativeReadinessError,
  DEFAULT_READINESS_TTL_MS,
  createAuthoritativeReadinessEngine,
  validateClientRuleProbeEvidence,
  type BindingValidationInput,
  type RestrictedClientRuleVerifier,
} from '../server/authoritativeReadiness.ts';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  deleteFirebaseAdminAppForTest,
  getFirebaseAdminFirestore,
  getFirebaseAdminStatus,
  validateFirebaseAdminConfig,
  verifyFirebaseAdminConnectivity,
  type FirebaseAdminRuntimeOptions,
} from '../server/firebaseAdmin.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  SERVER_TIMESTAMP_SENTINEL,
  DELETE_FIELD_SENTINEL,
  WpCredentialStoreError,
  deleteWebsiteServerAuthoritative,
  disconnectAuthorizedConnection,
  getWpCredentialStorageStatus,
  readAuthorizedConnection,
  saveAuthorizedConnection,
  updateConnectionStatusAfterImport,
  verifyAuthoritativeRulesCutoverPrerequisites,
  type AdminCredentialFirestoreAdapter,
  type AdminDocSnapshot,
  type AdminTransactionHandle,
  type ExactFirestoreTimestamp,
} from '../server/wpCredentialStore.ts';
import { encryptSecretsV2 } from '../server/cryptoVault.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = PRODUCTION_FIREBASE_PROJECT_ID;
const DATABASE_ID = PRODUCTION_FIREBASE_DATABASE_ID;

const TEST_DEDICATED_KEY = crypto.randomBytes(32).toString('base64');
const TEST_GEMINI_KEY = 'synthetic-legacy-gemini-test-key-c3a';

const TEST_SA_KEYS = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_SA_PRIVATE_KEY = TEST_SA_KEYS.privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = `c3a-auth-${crypto.randomUUID().slice(0, 8)}`;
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

async function startServerApp(app: ReturnType<typeof createApp>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function buildAdminRuntimeOpts(
  overrides: Partial<FirebaseAdminRuntimeOptions> = {}
): FirebaseAdminRuntimeOptions {
  return {
    appName: `c3a-app-${crypto.randomUUID().slice(0, 8)}`,
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    authMode: 'service_account',
    credentialProjectId: PROJECT_ID,
    clientEmail: 'synthetic-sa@gen-lang-client-0459883385.iam.gserviceaccount.com',
    privateKey: TEST_SA_PRIVATE_KEY,
    isProduction: false,
    ...overrides,
  };
}

function buildBinding(overrides: Partial<BindingValidationInput> = {}): BindingValidationInput {
  return {
    appName: 'c3a-binding-app',
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    credentialFingerprint: 'synthetic-cred-fp-1',
    emulatorHost: null,
    expectedProjectId: PROJECT_ID,
    expectedDatabaseId: DATABASE_ID,
    isProduction: false,
    ...overrides,
  };
}

function buildPassingClientVerifier(params?: {
  verifierId?: string;
  isSynthetic?: boolean;
  now?: () => number;
  onCall?: () => Promise<void> | void;
}): RestrictedClientRuleVerifier {
  const verifierId = params?.verifierId ?? 'restricted_client_probe_v1';
  const nowFn = params?.now ?? Date.now;
  return {
    verifierId,
    isConfigured: true,
    isSynthetic: params?.isSynthetic ?? false,
    async verifyClientRulesCutover(ctx) {
      await params?.onCall?.();
      return {
        authContextType: 'verified_non_admin_client',
        projectId: ctx.projectId,
        databaseId: ctx.databaseId,
        attemptId: ctx.attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        verifierId,
        checkedAtMs: nowFn(),
      };
    },
  };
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
    if (v === SERVER_TIMESTAMP_SENTINEL) {
      out[k] = { ...txNow };
    } else if (v === DELETE_FIELD_SENTINEL) {
      continue;
    } else if (v !== undefined) {
      out[k] = JSON.parse(JSON.stringify(v));
    }
  }
  return out;
}

class SyntheticAdminFirestoreStore implements AdminCredentialFirestoreAdapter {
  readonly projectId: string;
  readonly databaseId: string;
  private collections = new Map<string, Map<string, StoredRecord>>();
  private tickSec = 1_765_100_000;
  private tickNano = 100_000;
  txCount = 0;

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
  ): Promise<AdminDocSnapshot<T>> {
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

  async runTransaction<R>(fn: (tx: AdminTransactionHandle) => Promise<R>): Promise<R> {
    this.txCount += 1;
    const txNow = this.nextTimestamp();
    const pendingWrites: Array<
      | { op: 'set'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'update'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'delete'; col: string; id: string }
    > = [];

    const handle: AdminTransactionHandle = {
      get: async <T = Record<string, unknown>>(collectionPath: string, docId: string) =>
        this.getDoc<T>(collectionPath, docId),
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
    for (const w of pendingWrites) {
      const colMap = this.getCol(w.col);
      if (w.op === 'delete') {
        colMap.delete(w.id);
      } else if (w.op === 'set') {
        colMap.set(w.id, {
          data: materializeSentinels(w.data, txNow),
          updateTime: { ...txNow },
        });
      } else {
        const existing = colMap.get(w.id);
        if (!existing) {
          throw new Error(`Document ${w.col}/${w.id} missing on update`);
        }
        const nextData = cloneRecord(existing.data);
        for (const [k, v] of Object.entries(w.data)) {
          if (v === DELETE_FIELD_SENTINEL) {
            delete nextData[k];
          } else if (v === SERVER_TIMESTAMP_SENTINEL) {
            nextData[k] = { ...txNow };
          } else if (v !== undefined) {
            nextData[k] = JSON.parse(JSON.stringify(v));
          }
        }
        colMap.set(w.id, { data: nextData, updateTime: { ...txNow } });
      }
    }
    return result;
  }
}

describe('Phase C.3A — Serverless Readiness Engine', () => {
  after(() => {
    globalThis.fetch = origFetch;
  });

  it('1. Default legacy mode does not trigger connectivity or client-rule probes', async () => {
    let connProbeCalls = 0;
    let ruleProbeCalls = 0;
    const engine = createAuthoritativeReadinessEngine();

    const status = getWpCredentialStorageStatus({
      readinessEngine: engine,
      readinessOptions: {
        connectivityProbe: async () => {
          connProbeCalls += 1;
        },
        clientRuleVerifier: buildPassingClientVerifier({
          onCall: () => {
            ruleProbeCalls += 1;
          },
        }),
      },
    });

    assert.equal(status.mode, 'legacy');
    assert.equal(status.readinessState, 'legacy_disabled');
    assert.equal(status.authoritativeReady, false);
    assert.equal(connProbeCalls, 0);
    assert.equal(ruleProbeCalls, 0);

    await assert.rejects(
      () =>
        engine.ensureReady({
          storageMode: 'legacy',
          adminConfigValid: true,
          adminNamedDatabaseEnforced: true,
          binding: buildBinding(),
          connectivityProbe: async () => {
            connProbeCalls += 1;
          },
          clientRuleVerifier: buildPassingClientVerifier({
            onCall: () => {
              ruleProbeCalls += 1;
            },
          }),
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_STORAGE_MODE_NOT_AUTHORITATIVE'
    );
    assert.equal(connProbeCalls, 0);
    assert.equal(ruleProbeCalls, 0);
  });

  it('2. Cold start begins unverified and read-only status never auto-verifies', () => {
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });
    const status = getWpCredentialStorageStatus({
      storageMode: 'authoritative',
      adminRuntimeOptions: adminOpts,
      readinessEngine: engine,
    });

    assert.equal(status.readinessState, 'unverified');
    assert.equal(status.adminConnectivityVerified, false);
    assert.equal(status.securityRulesCutoverVerified, false);
    assert.equal(status.readinessFresh, false);
    assert.equal(status.readinessExpiresAt, null);
    assert.equal(status.connectivityStatus, 'unverified');
    assert.equal(status.clientRulesStatus, 'unverified');
    assert.equal(status.authoritativeReady, false);
    assert.equal(status.statusCode, 'WP_ADMIN_CONNECTIVITY_UNVERIFIED');
  });

  it('3. Missing Admin configuration fails closed without granting readiness', async () => {
    const engine = createAuthoritativeReadinessEngine();
    const unconfiguredAdminOpts: FirebaseAdminRuntimeOptions = {
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'disabled',
      isProduction: false,
      readinessEngine: engine,
    };

    const status = getWpCredentialStorageStatus({
      storageMode: 'authoritative',
      adminRuntimeOptions: unconfiguredAdminOpts,
      readinessEngine: engine,
    });

    assert.equal(status.adminConfigured, false);
    assert.equal(status.readinessState, 'invalid_config');
    assert.equal(status.authoritativeReady, false);

    await assert.rejects(
      () =>
        readAuthorizedConnection({
          uid: 'user_missing_admin',
          websiteId: 'site_missing_admin',
          options: {
            storageMode: 'authoritative',
            adminRuntimeOptions: unconfiguredAdminOpts,
            readinessEngine: engine,
          },
        }),
      (err: unknown) =>
        err instanceof FirebaseAdminError ||
        (err instanceof WpCredentialStoreError &&
          (err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE' ||
            err.code === 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'))
    );
  });

  it('4. Successful Admin SDK initialization alone is insufficient for connectivity or readiness', async () => {
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });

    try {
      const firestore = getFirebaseAdminFirestore(adminOpts);
      assert.ok(firestore);

      const adminStatus = getFirebaseAdminStatus(adminOpts);
      assert.equal(adminStatus.configured, true);
      assert.equal(adminStatus.configValid, true);
      assert.equal(adminStatus.connectivityVerified, false);

      const storageStatus = getWpCredentialStorageStatus({
        storageMode: 'authoritative',
        adminRuntimeOptions: adminOpts,
        readinessEngine: engine,
      });
      assert.equal(storageStatus.adminConnectivityVerified, false);
      assert.equal(storageStatus.authoritativeReady, false);
      assert.equal(storageStatus.readinessState, 'unverified');
    } finally {
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('5. Successful connectivity verification alone is insufficient while client rules remain unverified', async () => {
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });

    try {
      const conn = await verifyFirebaseAdminConnectivity(adminOpts, async () => {});
      assert.equal(conn.verified, true);

      const status = getWpCredentialStorageStatus({
        storageMode: 'authoritative',
        adminRuntimeOptions: adminOpts,
        readinessEngine: engine,
      });
      assert.equal(status.adminConnectivityVerified, true);
      assert.equal(status.securityRulesCutoverVerified, false);
      assert.equal(status.authoritativeReady, false);
      assert.equal(status.readinessFresh, false);
      assert.equal(status.readinessState, 'unverified');
      assert.equal(status.statusCode, 'WP_RULES_CUTOVER_UNVERIFIED');
    } finally {
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('6. Missing restricted client-rule verifier prevents readiness and blocks ensureReady', async () => {
    let connProbeCalls = 0;
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });

    const status = getWpCredentialStorageStatus({
      storageMode: 'authoritative',
      adminRuntimeOptions: adminOpts,
      readinessEngine: engine,
    });
    assert.equal(status.clientRuleVerifierConfigured, false);
    assert.equal(status.clientRuleVerifierId, null);
    assert.equal(status.authoritativeReady, false);

    // Explicitly invoking verifyClientRules with unconfigured verifier fails with WP_CLIENT_RULE_VERIFIER_UNAVAILABLE
    await assert.rejects(
      () =>
        engine.verifyClientRules({
          binding: buildBinding(),
          verifier: {
            verifierId: 'unconfigured_verifier',
            isConfigured: false,
            async verifyClientRulesCutover() {
              throw new Error('Must not execute');
            },
          },
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE'
    );

    // ensureReady also refuses to grant readiness without executing unnecessary connectivity calls
    await assert.rejects(
      () =>
        engine.ensureReady({
          storageMode: 'authoritative',
          adminConfigValid: true,
          adminNamedDatabaseEnforced: true,
          binding: buildBinding(),
          connectivityProbe: async () => {
            connProbeCalls += 1;
          },
          clientRuleVerifier: null,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
    );
    assert.equal(connProbeCalls, 0);
  });

  it('7. Failed or invalid-context client-rule verification prevents readiness (rejects admin_sdk & unauthenticated)', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 30_000,
      backoffBaseMs: 2_000,
      backoffMaxMs: 20_000,
      now: () => clockMs,
    });

    // Reject invalid authContextType ('admin_sdk') cleanly in contract validator
    assert.throws(
      () =>
        validateClientRuleProbeEvidence(
          {
            authContextType: 'admin_sdk' as unknown as 'verified_non_admin_client',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_1',
            wpConnectionSecretsDenied: true,
            wpConnectionsClientWriteDenied: true,
            verifierId: 'v1',
            checkedAtMs: clockMs,
          },
          {
            expectedVerifierId: 'v1',
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_1',
          }
        ),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );

    // Verifier returning unauthenticated / admin_sdk context via engine fails closed and invalidates
    const adminContextSpoofVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'spoofed_admin_ctx_probe',
      isConfigured: true,
      async verifyClientRulesCutover(ctx) {
        return {
          authContextType: 'admin_sdk' as unknown as 'verified_non_admin_client',
          projectId: ctx.projectId,
          databaseId: ctx.databaseId,
          attemptId: ctx.attemptId,
          wpConnectionSecretsDenied: true,
          wpConnectionsClientWriteDenied: true,
          verifierId: 'spoofed_admin_ctx_probe',
          checkedAtMs: clockMs,
        };
      },
    };

    await assert.rejects(
      () =>
        engine.verifyClientRules({
          binding: buildBinding(),
          verifier: adminContextSpoofVerifier,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );

    // Advance past backoff cooldown and test verifier returning false for wpConnectionSecretsDenied
    clockMs += 5_000;
    const weakRuleVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'weak_rule_probe',
      isConfigured: true,
      async verifyClientRulesCutover(ctx) {
        return {
          authContextType: 'verified_non_admin_client',
          projectId: ctx.projectId,
          databaseId: ctx.databaseId,
          attemptId: ctx.attemptId,
          wpConnectionSecretsDenied: false,
          wpConnectionsClientWriteDenied: true,
          verifierId: 'weak_rule_probe',
          checkedAtMs: clockMs,
        };
      },
    };
    await assert.rejects(
      () =>
        engine.verifyClientRules({
          binding: buildBinding(),
          verifier: weakRuleVerifier,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );
  });

  it('8. Both genuine fresh connectivity and verified non-admin client rule results are required to enter ready state', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 30_000,
      now: () => clockMs,
    });
    const adminOpts = buildAdminRuntimeOpts({
      readinessEngine: engine,
      readinessConfig: { ttlMs: 30_000, now: () => clockMs },
    });

    const snap = await engine.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding: buildBinding({ appName: adminOpts.appName }),
      connectivityProbe: async () => {},
      clientRuleVerifier: buildPassingClientVerifier({ now: () => clockMs }),
      runtimeConfig: { ttlMs: 30_000, now: () => clockMs },
    });

    assert.equal(snap.state, 'ready');
    assert.equal(snap.authoritativeReady, true);
    assert.equal(snap.fresh, true);
    assert.equal(snap.statusCode, 'ok');
    assert.equal(snap.connectivity.status, 'verified');
    assert.equal(snap.clientRules.status, 'verified');
    assert.equal(snap.clientRules.verifierId, 'restricted_client_probe_v1');
    assert.equal(snap.expiresAtMs, clockMs + 30_000);
  });

  it('9. Concurrent verification requests share single-flight execution across callers', async () => {
    let connProbeCalls = 0;
    let clientProbeCalls = 0;
    let releaseConn!: () => void;
    let releaseRules!: () => void;
    const connGate = new Promise<void>((r) => {
      releaseConn = r;
    });
    const rulesGate = new Promise<void>((r) => {
      releaseRules = r;
    });

    const engine = createAuthoritativeReadinessEngine();
    const binding = buildBinding();

    const verifier = buildPassingClientVerifier({
      onCall: async () => {
        clientProbeCalls += 1;
        await rulesGate;
      },
    });

    const pCalls = Array.from({ length: 6 }, () =>
      engine.ensureReady({
        storageMode: 'authoritative',
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        binding,
        connectivityProbe: async () => {
          connProbeCalls += 1;
          await connGate;
        },
        clientRuleVerifier: verifier,
      })
    );

    // Yield a microtask so probes enter in-flight state
    await new Promise((r) => setTimeout(r, 15));
    const duringSnap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      clientRuleVerifier: verifier,
    });
    assert.equal(duringSnap.state, 'verifying');
    assert.equal(connProbeCalls, 1);

    releaseConn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(clientProbeCalls, 1);
    releaseRules();

    const results = await Promise.all(pCalls);
    assert.equal(connProbeCalls, 1);
    assert.equal(clientProbeCalls, 1);
    for (const r of results) {
      assert.equal(r.state, 'ready');
      assert.equal(r.authoritativeReady, true);
    }
  });

  it('10. Successful verification expires automatically after bounded TTL elapses', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 10_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    const verifier = buildPassingClientVerifier({ now: () => clockMs });

    await engine.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    });

    clockMs += 9_999;
    const stillFresh = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      clientRuleVerifier: verifier,
    });
    assert.equal(stillFresh.state, 'ready');
    assert.equal(stillFresh.fresh, true);
    assert.equal(stillFresh.remainingTtlMs, 1);

    // Advance strictly to expiration boundary
    clockMs += 1;
    const expiredSnap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      clientRuleVerifier: verifier,
    });
    assert.equal(expiredSnap.state, 'expired');
    assert.equal(expiredSnap.fresh, false);
    assert.equal(expiredSnap.authoritativeReady, false);
    assert.equal(expiredSnap.statusCode, 'WP_READINESS_EXPIRED');
    assert.equal(expiredSnap.connectivity.status, 'expired');
    assert.equal(expiredSnap.clientRules.status, 'expired');
  });

  it('11. Expired verification cannot authorize a protected operation when re-verification is unavailable', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 5_000,
      now: () => clockMs,
    });
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'site_exp', { ownerId: 'u_exp' });
    const cipher = encryptSecretsV2(
      { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
      {
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        collection: 'wpConnectionSecrets',
        documentId: 'site_exp',
        ownerId: 'u_exp',
      },
      { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true }
    );
    store.seed('wpConnections', 'site_exp', {
      ownerId: 'u_exp',
      websiteId: 'site_exp',
      siteUrl: 'https://expired.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'site_exp', {
      ownerId: 'u_exp',
      websiteId: 'site_exp',
      encryptedSecrets: cipher,
      vaultVersion: 'v2',
    });

    const verifier = buildPassingClientVerifier({ now: () => clockMs });
    await engine.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding: buildBinding({
        appName: 'rankpilot-synthetic',
        credentialFingerprint: 'synthetic-admin-store',
        expectedProjectId: FIREBASE_CFG.projectId,
        expectedDatabaseId: FIREBASE_CFG.firestoreDatabaseId,
      }),
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    });

    // Works while fresh
    const readOk = await readAuthorizedConnection({
      uid: 'u_exp',
      websiteId: 'site_exp',
      options: {
        storageMode: 'authoritative',
        adminStore: store,
        requireReadinessForSyntheticStore: true,
        readinessEngine: engine,
        readinessOptions: {
          ttlMs: 5_000,
          now: () => clockMs,
          clientRuleVerifier: verifier,
        },
        vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
      },
    });
    assert.equal(readOk.secrets.wpAppPassword, 'p');

    // Expire TTL and attempt read without connectivityProbe (cannot auto-reverify)
    clockMs += 5_001;
    await assert.rejects(
      () =>
        readAuthorizedConnection({
          uid: 'u_exp',
          websiteId: 'site_exp',
          options: {
            storageMode: 'authoritative',
            adminStore: store,
            requireReadinessForSyntheticStore: true,
            readinessEngine: engine,
            readinessOptions: {
              ttlMs: 5_000,
              now: () => clockMs,
              clientRuleVerifier: verifier,
            },
            vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
          },
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );
  });

  it('12. Connectivity probe timeout fails closed and cleans up in-flight state', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      probeTimeoutMs: 250,
      backoffBaseMs: 250,
      backoffMaxMs: 2_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    let seenAborted = false;

    await assert.rejects(
      () =>
        engine.verifyConnectivity({
          binding,
          probe: async ({ signal }) => {
            signal.addEventListener('abort', () => {
              seenAborted = true;
            });
            await new Promise((r) => setTimeout(r, 1_500));
          },
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_TIMEOUT'
    );

    assert.equal(seenAborted, true);
    const snap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
    });
    assert.equal(snap.connectivity.status, 'failed');
    assert.equal(snap.connectivity.verified, false);
    assert.equal(snap.state, 'degraded_backoff');

    // Once backoff passes, subsequent healthy probe succeeds cleanly (no lingering in-flight)
    clockMs += 300;
    const recovered = await engine.verifyConnectivity({
      binding,
      probe: async () => {},
    });
    assert.equal(recovered.verified, true);
  });

  it('13. Client-rule verifier timeout fails closed without granting readiness', async () => {
    const clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      probeTimeoutMs: 250,
      backoffBaseMs: 500,
      backoffMaxMs: 5_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    await engine.verifyConnectivity({ binding, probe: async () => {} });

    const slowVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'slow_client_verifier',
      isConfigured: true,
      async verifyClientRulesCutover({ projectId, databaseId, attemptId, signal }) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({
              authContextType: 'verified_non_admin_client',
              projectId,
              databaseId,
              attemptId,
              wpConnectionSecretsDenied: true,
              wpConnectionsClientWriteDenied: true,
              verifierId: 'slow_client_verifier',
              checkedAtMs: clockMs,
            });
          }, 2_000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        });
      },
    };

    await assert.rejects(
      () => engine.verifyClientRules({ binding, verifier: slowVerifier }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_TIMEOUT'
    );

    const snap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      clientRuleVerifier: slowVerifier,
    });
    assert.equal(snap.authoritativeReady, false);
    assert.equal(snap.clientRules.status, 'failed');
    assert.equal(snap.state, 'degraded_backoff');
  });

  it('14. Subsequent verification failure immediately invalidates previous verified success', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 60_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    const verifier = buildPassingClientVerifier({ now: () => clockMs });

    const ready = await engine.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    });
    assert.equal(ready.authoritativeReady, true);

    // Explicit connectivity failure immediately drops verified readiness
    await assert.rejects(() =>
      engine.verifyConnectivity({
        binding,
        probe: async () => {
          throw new Error('Firestore permission revoked');
        },
      })
    );

    const afterFailure = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      clientRuleVerifier: verifier,
    });
    assert.equal(afterFailure.authoritativeReady, false);
    assert.equal(afterFailure.connectivity.verified, false);
    assert.equal(afterFailure.state, 'degraded_backoff');
  });

  it('15. Failure backoff is exponential and bounded across repeated failures', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      backoffBaseMs: 1_000,
      backoffMaxMs: 4_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    let probeCalls = 0;
    const failingProbe = async () => {
      probeCalls += 1;
      throw new Error('upstream unavailable');
    };

    // Failure 1 -> backoff 1_000ms
    await assert.rejects(() => engine.verifyConnectivity({ binding, probe: failingProbe }));
    assert.equal(probeCalls, 1);

    // Immediate retry rejected without invoking probe
    clockMs += 500;
    await assert.rejects(
      () => engine.verifyConnectivity({ binding, probe: failingProbe }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_BACKOFF'
    );
    assert.equal(probeCalls, 1);

    // After 1_000ms elapsed -> Failure 2 -> backoff 2_000ms
    clockMs += 500;
    await assert.rejects(() => engine.verifyConnectivity({ binding, probe: failingProbe }));
    assert.equal(probeCalls, 2);

    // At +1_500ms -> still in 2_000ms backoff
    clockMs += 1_500;
    await assert.rejects(
      () => engine.verifyConnectivity({ binding, probe: failingProbe }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_BACKOFF'
    );
    assert.equal(probeCalls, 2);

    // After 2_000ms -> Failure 3 -> backoff capped at backoffMaxMs=4_000ms (2^2 * 1000 = 4000)
    clockMs += 500;
    await assert.rejects(() => engine.verifyConnectivity({ binding, probe: failingProbe }));
    assert.equal(probeCalls, 3);

    // Failure 4 after 4_000ms -> 2^3 * 1000 = 8000 capped strictly to backoffMaxMs = 4_000ms!
    clockMs += 4_000;
    await assert.rejects(() => engine.verifyConnectivity({ binding, probe: failingProbe }));
    assert.equal(probeCalls, 4);

    const snap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
    });
    assert.equal(snap.connectivity.consecutiveFailures, 4);
    assert.equal(snap.connectivity.nextRetryAtMs, clockMs + 4_000);

    // Recovers cleanly once backoffMaxMs (4_000ms) passes
    clockMs += 4_000;
    const ok = await engine.verifyConnectivity({ binding, probe: async () => {} });
    assert.equal(ok.verified, true);
    assert.equal(ok.consecutiveFailures, 0);
  });

  it('16. Stale async probe results completing after invalidation or reset cannot restore readiness', async () => {
    const engine = createAuthoritativeReadinessEngine();
    const binding = buildBinding();
    let releaseStaleConn!: () => void;
    const staleGate = new Promise<void>((r) => {
      releaseStaleConn = r;
    });

    const slowPromise = engine.verifyConnectivity({
      binding,
      probe: async () => {
        await staleGate;
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    // Concurrently invalidate while async probe is still awaiting
    engine.invalidate(binding, 'ADMIN_CONNECTIVITY_FAILED');
    releaseStaleConn();

    await assert.rejects(
      () => slowPromise,
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
    );

    const snapAfterStale = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
    });
    assert.equal(snapAfterStale.connectivity.verified, false);
    assert.equal(snapAfterStale.authoritativeReady, false);
  });

  it('17. Independent serverless engine instances do NOT share cached readiness state', async () => {
    const engineInstanceA = createAuthoritativeReadinessEngine();
    const engineInstanceB = createAuthoritativeReadinessEngine();
    assert.notEqual(engineInstanceA.instanceId, engineInstanceB.instanceId);

    const adminOptsA = buildAdminRuntimeOpts({ readinessEngine: engineInstanceA });
    const adminOptsB = buildAdminRuntimeOpts({
      appName: adminOptsA.appName,
      readinessEngine: engineInstanceB,
    });

    const validatedA = validateFirebaseAdminConfig(adminOptsA);
    const binding = buildBinding({
      appName: validatedA.appName,
      credentialFingerprint: validatedA.credentialFingerprint,
    });
    const verifier = buildPassingClientVerifier();

    await engineInstanceA.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding,
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    });

    const statusA = getWpCredentialStorageStatus({
      storageMode: 'authoritative',
      adminRuntimeOptions: adminOptsA,
      readinessEngine: engineInstanceA,
      readinessOptions: { clientRuleVerifier: verifier },
    });
    const statusB = getWpCredentialStorageStatus({
      storageMode: 'authoritative',
      adminRuntimeOptions: adminOptsB,
      readinessEngine: engineInstanceB,
      readinessOptions: { clientRuleVerifier: verifier },
    });

    assert.equal(statusA.authoritativeReady, true);
    assert.equal(statusB.authoritativeReady, false);
    assert.equal(statusB.readinessState, 'unverified');
  });

  it('18. Invalid TTL, timeout, and backoff bounds are rejected fail-closed with WP_READINESS_INVALID_CONFIG', async () => {
    const invalidConfigs = [
      { ttlMs: 0 },
      { ttlMs: -1000 },
      { ttlMs: Number.NaN },
      { ttlMs: Number.POSITIVE_INFINITY },
      { ttlMs: 4_999 },
      { ttlMs: 300_001 },
      { ttlMs: 10_000.5 },
      { probeTimeoutMs: 0 },
      { probeTimeoutMs: 100 },
      { probeTimeoutMs: 20_000 },
      { backoffBaseMs: 5_000, backoffMaxMs: 2_000 },
    ];

    for (const bad of invalidConfigs) {
      assert.throws(
        () => createAuthoritativeReadinessEngine(bad),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_INVALID_CONFIG'
      );

      const engine = createAuthoritativeReadinessEngine();
      const snap = engine.getSnapshot({
        storageMode: 'authoritative',
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        binding: buildBinding(),
        runtimeConfig: bad,
      });
      assert.equal(snap.state, 'invalid_config');
      assert.equal(snap.authoritativeReady, false);
      assert.equal(snap.statusCode, 'WP_READINESS_INVALID_CONFIG');

      await assert.rejects(
        () =>
          engine.verifyConnectivity({
            binding: buildBinding(),
            probe: async () => {},
            runtimeConfig: bad,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_INVALID_CONFIG'
      );
    }
  });

  it('19. GET /api/health is strictly non-mutating and does NOT initiate probes or Firestore writes', async () => {
    installCertOnlyFetchMock();
    let connProbeCalls = 0;
    let ruleProbeCalls = 0;
    const store = new SyntheticAdminFirestoreStore();
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });

    const app = createApp({
      firebaseAdminRuntimeOptions: adminOpts,
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        readinessEngine: engine,
        readinessOptions: {
          connectivityProbe: async () => {
            connProbeCalls += 1;
          },
          clientRuleVerifier: buildPassingClientVerifier({
            onCall: () => {
              ruleProbeCalls += 1;
            },
          }),
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const res1 = await origFetch(`${baseUrl}/api/health`);
      const res2 = await origFetch(`${baseUrl}/api/health`);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);

      const payload = (await res1.json()) as {
        wpCredentialStorage: Record<string, unknown>;
        capabilities: Record<string, unknown>;
      };
      assert.equal(payload.wpCredentialStorage.readinessState, 'unverified');
      assert.equal(payload.wpCredentialStorage.authoritativeReady, false);
      assert.equal(payload.wpCredentialStorage.readinessFresh, false);
      assert.equal(payload.wpCredentialStorage.clientRuleVerifierConfigured, true);
      assert.equal(payload.capabilities.wpCredentialStorageReadinessState, 'unverified');
      assert.equal(payload.capabilities.wpCredentialStorageReady, false);
      assert.equal(payload.capabilities.vaultServerAuthoritativeReady, false);

      const serialized = JSON.stringify(payload);
      assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);
      assert.equal(serialized.includes(TEST_SA_PRIVATE_KEY), false);
      assert.equal(connProbeCalls, 0);
      assert.equal(ruleProbeCalls, 0);
      assert.equal(store.txCount, 0);
    } finally {
      await closeHttpServer(server);
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('20. Legacy compatibility remains intact across WordPress connect while readiness flags stay inactive', async () => {
    installCertOnlyFetchMock();
    const uid = `c3a_legacy_${crypto.randomUUID().slice(0, 8)}`;
    const auth = createTestAuthFixture(FIREBASE_CFG.projectId, uid);
    const createdDocs: Array<{ col: string; id: string }> = [];

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'legacy',
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsGetDoc: async (_t, col, id) => {
          if (col === 'websites') return { ownerId: uid, trackingId: 'rp_leg1' } as never;
          return null;
        },
        fsGetDocWithMeta: async () => null,
        fsCreateDoc: async (_t, col, id) => {
          createdDocs.push({ col, id });
        },
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'yoast',
          wpVerified: true,
          wcVerified: false,
          message: 'Legacy WP OK',
        }),
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const res = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_c3a_legacy',
          siteUrl: 'https://legacy-c3a.example.com',
          wpUsername: 'leg',
          wpAppPassword: 'pw',
        }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(createdDocs, [{ col: 'wpConnections', id: 'web_c3a_legacy' }]);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('21. Authoritative operations NEVER fall back to legacy Firestore writes when readiness fails or expires', async () => {
    installCertOnlyFetchMock();
    const uid = `c3a_nofallback_${crypto.randomUUID().slice(0, 8)}`;
    const auth = createTestAuthFixture(FIREBASE_CFG.projectId, uid);
    let legacyWrites = 0;
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ readinessEngine: engine });

    const app = createApp({
      firebaseAdminRuntimeOptions: adminOpts,
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        readinessEngine: engine,
      },
      wpApplyDeps: {
        fsCreateDoc: async () => {
          legacyWrites += 1;
        },
        fsUpdateDoc: async () => {
          legacyWrites += 1;
        },
        fsDeleteDoc: async () => {
          legacyWrites += 1;
        },
        fsWriteSyncLog: async () => {},
      },
    });

    const { server, baseUrl } = await startServerApp(app);
    try {
      const res = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_c3a_nofb',
          siteUrl: 'https://nofallback.example.com',
          wpUsername: 'u',
          wpAppPassword: 'secret-never-legacy',
        }),
      });
      assert.equal(res.status, 503);
      assert.equal(legacyWrites, 0);
    } finally {
      await closeHttpServer(server);
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('22. Wrong Firebase project or default/mismatched Firestore database fails closed', async () => {
    const engine = createAuthoritativeReadinessEngine();

    await assert.rejects(
      () =>
        engine.verifyConnectivity({
          binding: buildBinding({ databaseId: DEFAULT_FIRESTORE_DATABASE_ID }),
          probe: async () => {},
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
    );

    await assert.rejects(
      () =>
        engine.verifyConnectivity({
          binding: buildBinding({ projectId: 'other-rogue-project' }),
          probe: async () => {},
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'ADMIN_PROJECT_MISMATCH'
    );

    await assert.rejects(
      () =>
        engine.verifyConnectivity({
          binding: buildBinding({ databaseId: 'other-named-db' }),
          probe: async () => {},
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'ADMIN_DATABASE_MISMATCH'
    );
  });

  it('23. Production synthetic bypass attempts and HTTP spoofing headers/body are rejected fail-closed', async () => {
    installCertOnlyFetchMock();
    const uid = `c3a_prod_spoof_${crypto.randomUUID().slice(0, 8)}`;
    const auth = createTestAuthFixture(FIREBASE_CFG.projectId, uid);
    const store = new SyntheticAdminFirestoreStore();
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ isProduction: true, readinessEngine: engine });
    const syntheticVerifier = buildPassingClientVerifier({ isSynthetic: true });

    // Synthetic verifier in production blocked directly
    await assert.rejects(
      () =>
        engine.verifyClientRules({
          binding: buildBinding({ isProduction: true }),
          verifier: syntheticVerifier,
          isProduction: true,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    );

    // Production app with synthetic overrides attempts -> health reports authoritativeReady=false & connect fails closed
    const app = createApp({
      firebaseAdminRuntimeOptions: adminOpts,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
        adminConnectivityVerified: true,
        securityRulesCutoverVerified: true,
        vaultServerAuthoritativeReady: true,
        isProduction: true,
        readinessEngine: engine,
        readinessOptions: {
          clientRuleVerifier: syntheticVerifier,
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const hRes = await origFetch(`${baseUrl}/api/health`);
      const hJson = (await hRes.json()) as {
        wpCredentialStorage: Record<string, unknown>;
        capabilities: Record<string, unknown>;
      };
      assert.equal(hJson.wpCredentialStorage.authoritativeReady, false);
      assert.equal(hJson.wpCredentialStorage.readinessState, 'invalid_config');
      assert.equal(hJson.capabilities.vaultServerAuthoritativeReady, false);
      assert.equal(hJson.capabilities.vaultV2WritesEnabled, false);

      const connRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
          'X-Authoritative-Ready': 'true',
          'X-Readiness-State': 'ready',
          'X-Client-Rules-Verified': 'true',
        },
        body: JSON.stringify({
          websiteId: 'web_c3a_spoof',
          siteUrl: 'https://spoof.example.com',
          authoritativeReady: true,
          securityRulesCutoverVerified: true,
          vaultServerAuthoritativeReady: true,
        }),
      });
      assert.equal(connRes.status, 503);
      assert.equal(store.txCount, 0);
    } finally {
      await closeHttpServer(server);
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('24. Readiness expiration during Stage 2 external WP verification aborts Stage 3 commit before runTransaction', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 10_000,
      now: () => clockMs,
    });
    const store = new SyntheticAdminFirestoreStore(FIREBASE_CFG.projectId, FIREBASE_CFG.firestoreDatabaseId);
    store.seed('websites', 'web_stage2_exp', { ownerId: 'u_s2', trackingId: 'rp_s2' });

    const verifier = buildPassingClientVerifier({ now: () => clockMs });
    const opts = {
      storageMode: 'authoritative',
      adminStore: store,
      requireReadinessForSyntheticStore: true,
      readinessEngine: engine,
      readinessOptions: {
        ttlMs: 10_000,
        now: () => clockMs,
        connectivityProbe: async () => {},
        clientRuleVerifier: verifier,
        allowReprobeBeforeCommit: false,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
    };

    // Pre-verify readiness cleanly before Stage 1
    await engine.ensureReady({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      binding: buildBinding({
        appName: 'rankpilot-synthetic',
        projectId: FIREBASE_CFG.projectId,
        databaseId: FIREBASE_CFG.firestoreDatabaseId,
        credentialFingerprint: 'synthetic-admin-store',
        expectedProjectId: FIREBASE_CFG.projectId,
        expectedDatabaseId: FIREBASE_CFG.firestoreDatabaseId,
      }),
      connectivityProbe: async () => {},
      clientRuleVerifier: verifier,
    });

    await assert.rejects(
      () =>
        saveAuthorizedConnection({
          uid: 'u_s2',
          websiteId: 'web_stage2_exp',
          siteUrl: 'https://stage2exp.example.com',
          wpUsername: 's2user',
          wpAppPassword: 's2-secret-never-committed',
          options: opts,
          verifyWordPressConnection: async ({ siteUrl }) => {
            // Readiness TTL expires during Stage 2 external network call!
            clockMs += 15_000;
            return {
              normalizedSiteUrl: siteUrl,
              seoPlugin: 'yoast',
              wpVerified: true,
              wcVerified: false,
              message: 'Verified externally',
            };
          },
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );

    // Stage 3 transaction was NEVER entered and no secrets/metadata were persisted
    assert.equal(store.txCount, 0);
    assert.equal(store.readRaw('wpConnections', 'web_stage2_exp'), null);
    assert.equal(store.readRaw('wpConnectionSecrets', 'web_stage2_exp'), null);
  });

  it('25. Live publishing, rollback, and v2 encryption writes stay disabled while readiness prerequisites are unverified or expired', async () => {
    installCertOnlyFetchMock();
    let clockMs = 1_765_000_000_000;
    const uid = `c3a_flags_${crypto.randomUUID().slice(0, 8)}`;
    const auth = createTestAuthFixture(FIREBASE_CFG.projectId, uid);
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 5_000,
      now: () => clockMs,
    });
    const adminOpts = buildAdminRuntimeOpts({
      isProduction: true,
      readinessEngine: engine,
      readinessConfig: { ttlMs: 5_000, now: () => clockMs },
    });

    const app = createApp({
      firebaseAdminRuntimeOptions: adminOpts,
      vaultV2WritesEnabled: true,
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        isProduction: true,
        readinessEngine: engine,
        readinessOptions: {
          ttlMs: 5_000,
          now: () => clockMs,
          clientRuleVerifier: buildPassingClientVerifier({ now: () => clockMs }),
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const hBefore = (await (await origFetch(`${baseUrl}/api/health`)).json()) as {
        capabilities: Record<string, unknown>;
      };
      assert.equal(hBefore.capabilities.wpLivePublishingEnabled, false);
      assert.equal(hBefore.capabilities.vaultV2WritesEnabled, false);
      assert.equal(hBefore.capabilities.vaultServerAuthoritativeReady, false);

      // Verify apply and rollback remain strictly disabled (503 LIVE_PUBLISHING_DISABLED)
      const applyRes = await origFetch(`${baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt_flag_check',
          expectedApprovalRevision: 1,
          expectedApprovedValues: { title: 'Test' },
        }),
      });
      assert.equal(applyRes.status, 503);
      assert.equal(((await applyRes.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');

      const rbRes = await origFetch(`${baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt_flag_check' }),
      });
      assert.equal(rbRes.status, 503);
      assert.equal(((await rbRes.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');

      // Even if readiness was verified and later expires, v2 writes drop immediately back to false
      const validatedProd = validateFirebaseAdminConfig(adminOpts);
      await engine.ensureReady({
        storageMode: 'authoritative',
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        binding: buildBinding({
          appName: validatedProd.appName,
          credentialFingerprint: validatedProd.credentialFingerprint,
          isProduction: true,
        }),
        connectivityProbe: async () => {},
        clientRuleVerifier: buildPassingClientVerifier({ now: () => clockMs }),
        isProduction: true,
      });
      const hReady = (await (await origFetch(`${baseUrl}/api/health`)).json()) as {
        capabilities: Record<string, unknown>;
      };
      assert.equal(hReady.capabilities.vaultV2WritesEnabled, true);
      assert.equal(hReady.capabilities.wpLivePublishingEnabled, false);

      clockMs += 5_001;
      const hExpired = (await (await origFetch(`${baseUrl}/api/health`)).json()) as {
        wpCredentialStorage: Record<string, unknown>;
        capabilities: Record<string, unknown>;
      };
      assert.equal(hExpired.wpCredentialStorage.readinessState, 'expired');
      assert.equal(hExpired.capabilities.vaultV2WritesEnabled, false);
      assert.equal(hExpired.capabilities.vaultServerAuthoritativeReady, false);
      assert.equal(hExpired.capabilities.wpLivePublishingEnabled, false);
      assert.equal(DEFAULT_READINESS_TTL_MS, 60_000);
    } finally {
      await closeHttpServer(server);
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });

  it('26. Evidence validator binds projectId/databaseId/attemptId and rejects replayed, stale, or future-dated timestamps', async () => {
    const baseClock = 1_765_000_000_000;
    const baseExpectation = {
      expectedVerifierId: 'strict_v1',
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      attemptId: 'rules_99',
      attemptStartedAtMs: baseClock,
      completedAtMs: baseClock + 100,
      lastAcceptedCheckedAtMs: baseClock - 50,
      usedAttemptIds: new Set(['rules_98']),
    };

    // Valid evidence passes
    const valid = validateClientRuleProbeEvidence(
      {
        authContextType: 'verified_non_admin_client',
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        attemptId: 'rules_99',
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        verifierId: 'strict_v1',
        checkedAtMs: baseClock + 50,
      },
      baseExpectation
    );
    assert.equal(valid.attemptId, 'rules_99');

    const badPayloads = [
      // Missing / wrong projectId
      { projectId: 'other-proj' },
      // Default or wrong databaseId
      { databaseId: DEFAULT_FIRESTORE_DATABASE_ID },
      { databaseId: 'other-db' },
      // Wrong attemptId & replayed attemptId
      { attemptId: 'rules_other' },
      { attemptId: 'rules_98' },
      // Stale timestamp before attempt start tolerance
      { checkedAtMs: baseClock - 2_000 },
      // Backward timestamp relative to previously accepted evidence
      { checkedAtMs: baseClock - 60 },
      // Future-dated timestamp beyond tolerance
      { checkedAtMs: baseClock + 10_000 },
      // Non-integer timestamp
      { checkedAtMs: baseClock + 10.5 },
    ];

    for (const bad of badPayloads) {
      assert.throws(
        () =>
          validateClientRuleProbeEvidence(
            {
              authContextType: 'verified_non_admin_client',
              projectId: PROJECT_ID,
              databaseId: DATABASE_ID,
              attemptId: 'rules_99',
              wpConnectionSecretsDenied: true,
              wpConnectionsClientWriteDenied: true,
              verifierId: 'strict_v1',
              checkedAtMs: baseClock + 50,
              ...bad,
            },
            baseExpectation
          ),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );
    }

    // Engine verifyClientRules rejects attemptId replay/spoofing cleanly and increments backoff
    let clockMs = baseClock;
    const engine = createAuthoritativeReadinessEngine({
      backoffBaseMs: 1_000,
      backoffMaxMs: 8_000,
      now: () => clockMs,
    });
    const binding = buildBinding();
    const seenAttemptIds: string[] = [];

    // First call succeeds cleanly
    await engine.verifyClientRules({
      binding,
      verifier: buildPassingClientVerifier({
        verifierId: 'replay_guard_verifier',
        now: () => clockMs,
        onCall: () => {
          clockMs += 10;
        },
      }),
    });

    // Second call spoofs the previous attemptId -> rejected!
    const spoofAttemptVerifier: RestrictedClientRuleVerifier = {
      verifierId: 'replay_guard_verifier',
      isConfigured: true,
      async verifyClientRulesCutover(ctx) {
        seenAttemptIds.push(ctx.attemptId);
        return {
          authContextType: 'verified_non_admin_client',
          projectId: ctx.projectId,
          databaseId: ctx.databaseId,
          attemptId: 'replayed_or_mismatched_attempt',
          wpConnectionSecretsDenied: true,
          wpConnectionsClientWriteDenied: true,
          verifierId: 'replay_guard_verifier',
          checkedAtMs: clockMs,
        };
      },
    };
    await assert.rejects(
      () => engine.verifyClientRules({ binding, verifier: spoofAttemptVerifier }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );
    assert.equal(seenAttemptIds.length, 1);
  });

  it('27. In-transaction expiration before staging writes aborts save, import-status, disconnect, and deleteWebsite atomically', async () => {
    let clockMs = 1_765_000_000_000;
    const engine = createAuthoritativeReadinessEngine({
      ttlMs: 10_000,
      now: () => clockMs,
    });

    const store = new SyntheticAdminFirestoreStore(FIREBASE_CFG.projectId, FIREBASE_CFG.firestoreDatabaseId);
    const uid = 'u_intx';

    // Wrap adapter so tx.get advances clock past TTL right inside runTransaction
    // (simulating transaction wait / retry after pre_commit passed!)
    let advanceClockOnTxGet = false;
    let stagedWritesAttempted = 0;
    const wrappedStore: AdminCredentialFirestoreAdapter = {
      projectId: store.projectId,
      databaseId: store.databaseId,
      getDoc: (col, id) => store.getDoc(col, id),
      runTransaction: (fn) =>
        store.runTransaction(async (tx) => {
          const guardedTx: AdminTransactionHandle = {
            get: async <T = Record<string, unknown>>(col: string, id: string) => {
              const snap = await tx.get<T>(col, id);
              if (advanceClockOnTxGet) {
                clockMs += 15_000;
              }
              return snap;
            },
            set: (col, id, data) => {
              stagedWritesAttempted += 1;
              tx.set(col, id, data);
            },
            update: (col, id, data) => {
              stagedWritesAttempted += 1;
              tx.update(col, id, data);
            },
            delete: (col, id) => {
              stagedWritesAttempted += 1;
              tx.delete(col, id);
            },
          };
          return fn(guardedTx);
        }),
    };

    const verifier = buildPassingClientVerifier({ now: () => clockMs });
    const storeOpts = {
      storageMode: 'authoritative',
      adminStore: wrappedStore,
      requireReadinessForSyntheticStore: true,
      readinessEngine: engine,
      readinessOptions: {
        ttlMs: 10_000,
        now: () => clockMs,
        connectivityProbe: async () => {},
        clientRuleVerifier: verifier,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
    };

    async function refreshReady() {
      await engine.ensureReady({
        storageMode: 'authoritative',
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        binding: buildBinding({
          appName: 'rankpilot-synthetic',
          projectId: FIREBASE_CFG.projectId,
          databaseId: FIREBASE_CFG.firestoreDatabaseId,
          credentialFingerprint: 'synthetic-admin-store',
          expectedProjectId: FIREBASE_CFG.projectId,
          expectedDatabaseId: FIREBASE_CFG.firestoreDatabaseId,
        }),
        connectivityProbe: async () => {},
        clientRuleVerifier: verifier,
      });
    }

    // Seed data cleanly
    store.seed('websites', 'web_tx_1', { ownerId: uid, trackingId: 'rp_tx_1' });
    const siteMeta = await store.getDoc('websites', 'web_tx_1');

    // 1) saveAuthorizedConnection aborts inside tx
    await refreshReady();
    advanceClockOnTxGet = true;
    await assert.rejects(
      () =>
        saveAuthorizedConnection({
          uid,
          websiteId: 'web_tx_1',
          siteUrl: 'https://intx.example.com',
          wpUsername: 'u',
          wpAppPassword: 'p',
          options: storeOpts,
          verifyWordPressConnection: async ({ siteUrl }) => ({
            normalizedSiteUrl: siteUrl,
            seoPlugin: 'none',
            wpVerified: true,
            wcVerified: false,
            message: 'OK',
          }),
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );
    assert.equal(stagedWritesAttempted, 0);

    // Seed existing connection + secret cleanly for tests 2, 3, 4
    advanceClockOnTxGet = false;
    clockMs += 1_000;
    const connTime = store.nextTimestamp();
    store.seed(
      'wpConnections',
      'web_tx_1',
      {
        ownerId: uid,
        websiteId: 'web_tx_1',
        siteUrl: 'https://intx.example.com',
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
      },
      connTime
    );
    store.seed('wpConnectionSecrets', 'web_tx_1', {
      ownerId: uid,
      websiteId: 'web_tx_1',
      encryptedSecrets: 'v1:placeholder',
    });

    // 2) updateConnectionStatusAfterImport aborts inside tx
    await refreshReady();
    advanceClockOnTxGet = true;
    await assert.rejects(
      () =>
        updateConnectionStatusAfterImport({
          uid,
          websiteId: 'web_tx_1',
          expectedWebsiteUpdateTime: siteMeta.updateTime!,
          expectedConnUpdateTime: connTime,
          lastSyncAt: new Date().toISOString(),
          seoPlugin: 'yoast',
          syncMessage: 'Imported',
          options: storeOpts,
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );
    assert.equal(stagedWritesAttempted, 0);

    // 3) disconnectAuthorizedConnection aborts inside tx
    advanceClockOnTxGet = false;
    await refreshReady();
    advanceClockOnTxGet = true;
    await assert.rejects(
      () =>
        disconnectAuthorizedConnection({
          uid,
          websiteId: 'web_tx_1',
          options: storeOpts,
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );
    assert.equal(stagedWritesAttempted, 0);
    assert.ok(store.readRaw('wpConnectionSecrets', 'web_tx_1'));

    // 4) deleteWebsiteServerAuthoritative aborts inside tx
    advanceClockOnTxGet = false;
    await refreshReady();
    advanceClockOnTxGet = true;
    await assert.rejects(
      () =>
        deleteWebsiteServerAuthoritative({
          uid,
          websiteId: 'web_tx_1',
          options: storeOpts,
        }),
      (err: unknown) => err instanceof WpCredentialStoreError && err.code === 'WP_READINESS_EXPIRED'
    );
    assert.equal(stagedWritesAttempted, 0);
    assert.ok(store.readRaw('websites', 'web_tx_1'));
    assert.ok(store.readRaw('wpConnections', 'web_tx_1'));
    assert.ok(store.readRaw('wpConnectionSecrets', 'web_tx_1'));
  });

  it('28. Production strictly rejects legacy boolean client callbacks, backoff bypasses, and custom connectivity probe functions', async () => {
    const engine = createAuthoritativeReadinessEngine();
    const adminOpts = buildAdminRuntimeOpts({ isProduction: true, readinessEngine: engine });

    try {
      // Legacy boolean callback verifier forbidden in production
      await assert.rejects(
        () =>
          verifyAuthoritativeRulesCutoverPrerequisites({
            options: { isProduction: true, readinessEngine: engine },
            probeSecretsDenied: async () => true,
            probeConnectionsClientWriteDenied: async () => true,
          }),
        (err: unknown) =>
          err instanceof WpCredentialStoreError &&
          err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
      );

      // Test backoff bypass forbidden in production for connectivity & client rules
      await assert.rejects(
        () =>
          engine.verifyConnectivity({
            binding: buildBinding({ isProduction: true }),
            probe: async () => {},
            bypassBackoffForTestProbe: true,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError &&
          err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
      );

      await assert.rejects(
        () =>
          engine.verifyClientRules({
            binding: buildBinding({ isProduction: true }),
            verifier: buildPassingClientVerifier(),
            isProduction: true,
            bypassBackoffForTestProbe: true,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError &&
          err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
      );

      // Custom probeFn forbidden in production on verifyFirebaseAdminConnectivity
      await assert.rejects(
        () => verifyFirebaseAdminConnectivity(adminOpts, async () => {}),
        (err: unknown) =>
          err instanceof FirebaseAdminError && err.code === 'ADMIN_INVALID_CONFIG'
      );
    } finally {
      await deleteFirebaseAdminAppForTest(adminOpts.appName!);
    }
  });
});

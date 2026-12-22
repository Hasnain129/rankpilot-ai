// Permanent regression test suite for Phase C.2B:
// Server-Authoritative Private WordPress Credential Storage (wpConnectionSecrets),
// Explicit Storage Mode Activation Gate, Fail-Closed Dual-Read Transition,
// 3-Stage Atomic Transactions with Exact Nanosecond OCC, and Atomic Website Deletion.
// Uses ephemeral synthetic keys, synthetic JWTs, and mocked Admin Firestore adapter only.
// Run with: npx tsx --test tests/wp-credential-store.test.ts
import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp, type WpApplyDeps } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  RANKPILOT_ADMIN_APP_NAME,
  deleteFirebaseAdminAppForTest,
  resetFirebaseAdminConnectivityForTest,
  verifyFirebaseAdminConnectivity,
} from '../server/firebaseAdmin.ts';
import {
  encryptSecretsV1,
  encryptSecretsV2,
  getCiphertextVersion,
} from '../server/cryptoVault.ts';
import {
  SERVER_TIMESTAMP_SENTINEL,
  DELETE_FIELD_SENTINEL,
  WpCredentialStoreError,
  getWpCredentialStorageStatus,
  resetAuthoritativeRulesVerificationForTest,
  resolveWpCredentialStorageMode,
  verifyAuthoritativeRulesCutoverPrerequisites,
  type AdminCredentialFirestoreAdapter,
  type AdminDocSnapshot,
  type AdminTransactionHandle,
  type ExactFirestoreTimestamp,
} from '../server/wpCredentialStore.ts';
import type { WpSecrets } from '../server/wordpress.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = FIREBASE_CFG.projectId;
const DATABASE_ID = FIREBASE_CFG.firestoreDatabaseId;

const TEST_DEDICATED_KEY = crypto.randomBytes(32).toString('base64');
const TEST_GEMINI_KEY = 'synthetic-legacy-gemini-test-key-c2b';

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = `wpstore-c2b-${crypto.randomUUID().slice(0, 8)}`;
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
  private tickSec = 1_765_000_000;
  private tickNano = 100_000;
  txActive = false;
  beforeCommitHook?: (writes: Array<{ op: string; col: string; id: string }>) => void;
  beforeTxReadHook?: () => void;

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
    if (this.txActive) {
      throw new Error('Nested transactions are not supported.');
    }
    this.txActive = true;
    const txNow = this.nextTimestamp();
    const pendingWrites: Array<
      | { op: 'set'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'update'; col: string; id: string; data: Record<string, unknown> }
      | { op: 'delete'; col: string; id: string }
    > = [];
    let readHookFired = false;

    const handle: AdminTransactionHandle = {
      get: async <T = Record<string, unknown>>(collectionPath: string, docId: string) => {
        if (!readHookFired) {
          readHookFired = true;
          this.beforeTxReadHook?.();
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

    try {
      const result = await fn(handle);
      this.beforeCommitHook?.(
        pendingWrites.map((w) => ({ op: w.op, col: w.col, id: w.id }))
      );

      // Commit atomically into in-memory snapshot map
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

      const getStagedCol = (c: string) => {
        let m = staged.get(c);
        if (!m) {
          m = new Map<string, StoredRecord>();
          staged.set(c, m);
        }
        return m;
      };

      for (const w of pendingWrites) {
        const colMap = getStagedCol(w.col);
        if (w.op === 'delete') {
          colMap.delete(w.id);
        } else if (w.op === 'set') {
          colMap.set(w.id, {
            data: materializeSentinels(w.data, txNow),
            updateTime: { ...txNow },
          });
        } else if (w.op === 'update') {
          const cur = colMap.get(w.id);
          if (!cur) {
            throw new Error(`NOT_FOUND: ${w.col}/${w.id}`);
          }
          const nextData = cloneRecord(cur.data);
          for (const [k, v] of Object.entries(w.data)) {
            if (v === DELETE_FIELD_SENTINEL) {
              delete nextData[k];
            } else if (v === SERVER_TIMESTAMP_SENTINEL) {
              nextData[k] = { ...txNow };
            } else if (v !== undefined) {
              nextData[k] = JSON.parse(JSON.stringify(v));
            }
          }
          colMap.set(w.id, {
            data: nextData,
            updateTime: { ...txNow },
          });
        }
      }

      this.collections = staged;
      return result;
    } finally {
      this.txActive = false;
    }
  }
}

async function startServerApp(app: ReturnType<typeof createApp>) {
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert(addr && typeof addr === 'object');
  return {
    server: srv,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

let uidCounter = 1;
function uniqueUid(prefix = 'wp_c2b') {
  return `${prefix}_${uidCounter++}`;
}

afterEach(async () => {
  await deleteFirebaseAdminAppForTest(RANKPILOT_ADMIN_APP_NAME);
  globalThis.fetch = origFetch;
});

after(() => {
  globalThis.fetch = origFetch;
});

describe('Phase C.2B — Server-Authoritative Private Credential Storage', () => {
  it('1. Defaults WP_CREDENTIAL_STORAGE_MODE to legacy with disabled Admin SDK & health safety', async () => {
    installCertOnlyFetchMock();
    const prevMode = process.env.WP_CREDENTIAL_STORAGE_MODE;
    delete process.env.WP_CREDENTIAL_STORAGE_MODE;

    try {
      assert.equal(resolveWpCredentialStorageMode(), 'legacy');
      const status = getWpCredentialStorageStatus();
      assert.equal(status.mode, 'legacy');
      assert.equal(status.authoritativeReady, false);

      const app = createApp();
      const { server, baseUrl } = await startServerApp(app);
      try {
        const res = await origFetch(`${baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          wpCredentialStorage: { mode: string; authoritativeReady: boolean };
          capabilities: {
            wpCredentialStorageMode: string;
            wpCredentialStorageReady: boolean;
            firebaseAdminConfigured: boolean;
            vaultV2WritesEnabled: boolean;
            wpLivePublishingEnabled: boolean;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.wpCredentialStorage.mode, 'legacy');
        assert.equal(body.capabilities.wpCredentialStorageMode, 'legacy');
        assert.equal(body.capabilities.wpCredentialStorageReady, false);
        assert.equal(body.capabilities.firebaseAdminConfigured, false);
        assert.equal(body.capabilities.vaultV2WritesEnabled, false);
        assert.equal(body.capabilities.wpLivePublishingEnabled, false);
      } finally {
        await closeHttpServer(server);
      }
    } finally {
      if (prevMode !== undefined) process.env.WP_CREDENTIAL_STORAGE_MODE = prevMode;
    }
  });

  it('2. Fails closed on unknown WP_CREDENTIAL_STORAGE_MODE values', () => {
    assert.throws(
      () => resolveWpCredentialStorageMode({ storageMode: 'dual_mode' }),
      (err: unknown) =>
        err instanceof WpCredentialStoreError && err.code === 'WP_INVALID_STORAGE_MODE'
    );
    const status = getWpCredentialStorageStatus({ storageMode: 'auto_migrate' });
    assert.equal(status.mode, 'invalid');
    assert.equal(status.authoritativeReady, false);
    assert.equal(status.statusCode, 'WP_INVALID_STORAGE_MODE');
  });

  it('3. Fails closed in authoritative mode when Admin SDK is unconfigured/disabled and never falls back to legacy writes', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('fail_admin');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    let legacyWriteCalled = false;

    const app = createApp({
      firebaseAdminRuntimeOptions: { authMode: 'disabled' },
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
      },
      wpApplyDeps: {
        fsGetDoc: async () => ({ ownerId: uid }) as never,
        fsCreateDoc: async () => {
          legacyWriteCalled = true;
        },
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'none',
          wpVerified: true,
          wcVerified: false,
          message: 'OK',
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
          websiteId: 'web_1',
          siteUrl: 'https://store.example.com',
          wpUsername: 'editor',
          wpAppPassword: 'secret-password',
        }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'ADMIN_NOT_CONFIGURED');
      assert.equal(legacyWriteCalled, false);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('4. Request headers, query params, and body cannot override or downgrade WP_CREDENTIAL_STORAGE_MODE', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('no_override');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_hdr', { ownerId: uid, trackingId: 'rp_hdr1' });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'rank_math',
          wpVerified: true,
          wcVerified: false,
          message: 'Connected',
        }),
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const res = await origFetch(`${baseUrl}/api/wordpress/connect?storageMode=legacy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
          'X-WP-Storage-Mode': 'legacy',
        },
        body: JSON.stringify({
          websiteId: 'web_hdr',
          siteUrl: 'https://hdr.example.com',
          wpUsername: 'seo',
          wpAppPassword: 'app-pw-1234',
          storageMode: 'legacy',
          wpCredentialStorageMode: 'legacy',
        }),
      });
      assert.equal(res.status, 200);
      const pub = store.readRaw('wpConnections', 'web_hdr');
      const sec = store.readRaw('wpConnectionSecrets', 'web_hdr');
      assert.ok(pub && !('encryptedSecrets' in pub.data));
      assert.ok(sec && typeof sec.data.encryptedSecrets === 'string');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('5. Executes external WP verification outside Firestore transaction and keeps wpConnections free of encryptedSecrets', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('stage_sep');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_sep', { ownerId: uid, trackingId: 'rp_sep1' });

    let txWasActiveDuringVerify = true;
    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => {
          txWasActiveDuringVerify = store.txActive;
          return {
            normalizedSiteUrl: siteUrl,
            seoPlugin: 'yoast',
            wpVerified: true,
            wcVerified: true,
            message: 'Verified outside tx',
          };
        },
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
          websiteId: 'web_sep',
          siteUrl: 'https://sep.example.com',
          wpUsername: 'seo_user',
          wpAppPassword: 'pw-value-1',
          wcConsumerKey: 'ck_live_abc',
          wcConsumerSecret: 'cs_live_xyz',
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(txWasActiveDuringVerify, false);

      const pub = store.readRaw('wpConnections', 'web_sep');
      const sec = store.readRaw('wpConnectionSecrets', 'web_sep');
      assert.ok(pub);
      assert.equal(pub.data.ownerId, uid);
      assert.equal(pub.data.websiteId, 'web_sep');
      assert.equal(pub.data.hasWpAppPassword, true);
      assert.equal(pub.data.hasWcKeys, true);
      assert.equal('encryptedSecrets' in pub.data, false);
      assert.ok(sec);
      assert.equal(sec.data.ownerId, uid);
      assert.equal(sec.data.websiteId, 'web_sep');
      assert.equal(sec.data.vaultVersion, 'v1');
      assert.equal(getCiphertextVersion(String(sec.data.encryptedSecrets)), 'v1');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('6. Binds v2 ciphertext in wpConnectionSecrets to collection=wpConnectionSecrets AAD when v2 writes enabled', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('v2_secret_aad');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_v2', { ownerId: uid, trackingId: 'rp_v2_1' });

    const app = createApp({
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'rank_math',
          wpVerified: true,
          wcVerified: false,
          message: 'OK',
        }),
        importWordPressCatalog: async ({ secrets }) => {
          assert.equal(secrets.wpAppPassword, 'ultra-secret-v2');
          return { entities: [], warnings: [] };
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const connRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_v2',
          siteUrl: 'https://v2.example.com',
          wpUsername: 'admin_v2',
          wpAppPassword: 'ultra-secret-v2',
        }),
      });
      assert.equal(connRes.status, 200);
      const sec = store.readRaw('wpConnectionSecrets', 'web_v2');
      assert.ok(sec);
      assert.equal(sec.data.vaultVersion, 'v2');
      assert.equal(getCiphertextVersion(String(sec.data.encryptedSecrets)), 'v2');

      const importRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_v2' }),
      });
      assert.equal(importRes.status, 200);

      // Copy v2 ciphertext minted under wpConnections AAD into wpConnectionSecrets -> must fail closed!
      const wrongCollectionV2 = encryptSecretsV2(
        {
          wpUsername: 'admin_v2',
          wpAppPassword: 'forged-wrong-aad',
          wcConsumerKey: '',
          wcConsumerSecret: '',
        },
        {
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          collection: 'wpConnections',
          documentId: 'web_v2',
          ownerId: uid,
        },
        { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true }
      );
      store.seed('wpConnectionSecrets', 'web_v2', {
        ownerId: uid,
        websiteId: 'web_v2',
        encryptedSecrets: wrongCollectionV2,
        vaultVersion: 'v2',
      });
      const failImportRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_v2' }),
      });
      assert.equal(failImportRes.status, 409);
      const failBody = (await failImportRes.json()) as { code?: string };
      assert.equal(failBody.code, 'VAULT_DECRYPTION_FAILED');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('7. Upgrades legacy wpConnections record on explicit connect, preserves omitted credentials, and removes encryptedSecrets from wpConnections', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('upgrade_partial');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_up', { ownerId: uid, trackingId: 'rp_up_1' });

    const legacyCipher = encryptSecretsV1(
      {
        wpUsername: 'legacy_user',
        wpAppPassword: 'legacy-app-password',
        wcConsumerKey: 'ck_legacy_keep',
        wcConsumerSecret: 'cs_legacy_keep',
      },
      { geminiKey: TEST_GEMINI_KEY, isProduction: false }
    );
    store.seed('wpConnections', 'web_up', {
      ownerId: uid,
      websiteId: 'web_up',
      siteUrl: 'https://legacy.example.com',
      wpUsername: 'legacy_user',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: true,
      encryptedSecrets: legacyCipher,
      status: 'connected',
      createdAt: { seconds: 1700000000, nanoseconds: 0 },
    });

    let capturedMerged: WpSecrets | null = null;
    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl, secrets }) => {
          capturedMerged = secrets;
          return {
            normalizedSiteUrl: siteUrl,
            seoPlugin: 'rank_math',
            wpVerified: true,
            wcVerified: true,
            message: 'Upgraded',
          };
        },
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
          websiteId: 'web_up',
          siteUrl: 'https://legacy.example.com',
          wpUsername: 'legacy_user',
          wpAppPassword: 'rotated-app-password',
          // Omit wcConsumerKey and wcConsumerSecret intentionally
        }),
      });
      assert.equal(res.status, 200);
      assert.ok(capturedMerged);
      assert.equal((capturedMerged as WpSecrets).wpAppPassword, 'rotated-app-password');
      assert.equal((capturedMerged as WpSecrets).wcConsumerKey, 'ck_legacy_keep');
      assert.equal((capturedMerged as WpSecrets).wcConsumerSecret, 'cs_legacy_keep');

      const pub = store.readRaw('wpConnections', 'web_up');
      const sec = store.readRaw('wpConnectionSecrets', 'web_up');
      assert.ok(pub && !('encryptedSecrets' in pub.data));
      assert.deepEqual(pub.data.createdAt, { seconds: 1700000000, nanoseconds: 0 });
      assert.ok(sec && typeof sec.data.encryptedSecrets === 'string');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('8. Blocks v2 -> v1 downgrade when v2 secret exists in wpConnectionSecrets and v2 writes disabled', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('no_downgrade');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_dg', { ownerId: uid, trackingId: 'rp_dg1' });
    store.seed('wpConnections', 'web_dg', {
      ownerId: uid,
      websiteId: 'web_dg',
      siteUrl: 'https://dg.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    const v2Cipher = encryptSecretsV2(
      { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
      {
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        collection: 'wpConnectionSecrets',
        documentId: 'web_dg',
        ownerId: uid,
      },
      { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true }
    );
    store.seed('wpConnectionSecrets', 'web_dg', {
      ownerId: uid,
      websiteId: 'web_dg',
      encryptedSecrets: v2Cipher,
      vaultVersion: 'v2',
    });

    const app = createApp({
      vaultV2WritesEnabled: false,
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: false },
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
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
          websiteId: 'web_dg',
          siteUrl: 'https://dg.example.com',
          wpUsername: 'u',
        }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'VAULT_V2_DOWNGRADE_BLOCKED');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('9. Preserves atomicity on Stage 3 transaction failure and rejects sub-millisecond nanosecond concurrent changes & missing updateTime', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('occ_atomic');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    store.seed('websites', 'web_occ', { ownerId: uid, trackingId: 'rp_occ1' });

    // First test: Transaction failure leaves neither wpConnections nor wpConnectionSecrets persisted
    store.beforeCommitHook = () => {
      throw new Error('Synthetic Stage 3 commit failure');
    };
    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'none',
          wpVerified: true,
          wcVerified: false,
          message: 'OK',
        }),
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const failRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_occ',
          siteUrl: 'https://occ.example.com',
          wpUsername: 'u',
          wpAppPassword: 'p',
        }),
      });
      assert.equal(failRes.status, 400);
      assert.equal(store.readRaw('wpConnections', 'web_occ'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_occ'), null);

      // Clear commit hook; seed missing updateTime -> CONCURRENCY_METADATA_REQUIRED
      store.beforeCommitHook = undefined;
      const v1Cipher = encryptSecretsV1(
        { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
        { geminiKey: TEST_GEMINI_KEY, isProduction: false }
      );
      store.seed(
        'wpConnections',
        'web_occ',
        {
          ownerId: uid,
          websiteId: 'web_occ',
          siteUrl: 'https://occ.example.com',
          seoPlugin: 'none',
          hasWpAppPassword: true,
          hasWcKeys: false,
          status: 'connected',
        },
        null
      );
      const missingTsRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_occ',
          siteUrl: 'https://occ.example.com',
          wpUsername: 'u',
        }),
      });
      assert.equal(missingTsRes.status, 409);
      assert.equal(((await missingTsRes.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');

      // Seed valid timestamps on both docs, then mutate by +1 nanosecond right before tx read
      store.seed(
        'wpConnections',
        'web_occ',
        {
          ownerId: uid,
          websiteId: 'web_occ',
          siteUrl: 'https://occ.example.com',
          seoPlugin: 'none',
          hasWpAppPassword: true,
          hasWcKeys: false,
          status: 'connected',
        },
        { seconds: 1_765_000_500, nanoseconds: 100_000 }
      );
      store.seed(
        'wpConnectionSecrets',
        'web_occ',
        {
          ownerId: uid,
          websiteId: 'web_occ',
          encryptedSecrets: v1Cipher,
          vaultVersion: 'v1',
        },
        { seconds: 1_765_000_500, nanoseconds: 200_000 }
      );
      store.beforeTxReadHook = () => {
        store.beforeTxReadHook = undefined;
        // Advance nanoseconds by 1 within the exact same millisecond!
        store.seed(
          'wpConnectionSecrets',
          'web_occ',
          {
            ownerId: uid,
            websiteId: 'web_occ',
            encryptedSecrets: v1Cipher,
            vaultVersion: 'v1',
          },
          { seconds: 1_765_000_500, nanoseconds: 200_001 }
        );
      };
      const conflictRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'web_occ',
          siteUrl: 'https://occ.example.com',
          wpUsername: 'u',
          wpAppPassword: 'new-password',
        }),
      });
      assert.equal(conflictRes.status, 409);
      assert.equal(((await conflictRes.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('10. Dual-read compatibility, fail-closed corruption handling (no legacy fallback), and missing secret preservation during import', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('dual_read');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    const legacySecretPayload = encryptSecretsV1(
      {
        wpUsername: 'leg_u',
        wpAppPassword: 'leg-password-ok',
        wcConsumerKey: '',
        wcConsumerSecret: '',
      },
      { geminiKey: TEST_GEMINI_KEY, isProduction: false }
    );
    store.seed('websites', 'web_leg_only', { ownerId: uid, trackingId: 'rp_leg1' });
    store.seed('wpConnections', 'web_leg_only', {
      ownerId: uid,
      websiteId: 'web_leg_only',
      siteUrl: 'https://legacy-read.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: legacySecretPayload,
      status: 'connected',
    });

    // Website with CORRUPT wpConnectionSecrets AND valid legacy wpConnections -> must FAIL CLOSED (no fallback!)
    store.seed('websites', 'web_corrupt_sec', { ownerId: uid, trackingId: 'rp_cor1' });
    store.seed('wpConnections', 'web_corrupt_sec', {
      ownerId: uid,
      websiteId: 'web_corrupt_sec',
      siteUrl: 'https://corrupt.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      encryptedSecrets: legacySecretPayload,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_corrupt_sec', {
      ownerId: uid,
      websiteId: 'web_corrupt_sec',
      encryptedSecrets: 'v1:tampered!iv:tampered!tag:tampered!ct',
      vaultVersion: 'v1',
    });

    // Website with metadata only and NO secret doc / NO legacy ciphertext -> must return structured error & preserve metadata
    store.seed('websites', 'web_missing_sec', { ownerId: uid, trackingId: 'rp_mis1' });
    store.seed('wpConnections', 'web_missing_sec', {
      ownerId: uid,
      websiteId: 'web_missing_sec',
      siteUrl: 'https://missing-secret.example.com',
      seoPlugin: 'yoast',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        importWordPressCatalog: async ({ secrets }) => {
          assert.equal(secrets.wpAppPassword, 'leg-password-ok');
          return { entities: [], warnings: [] };
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      // Case A: legacy-only connection succeeds read-only and does NOT auto-migrate into wpConnectionSecrets
      const legRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_leg_only' }),
      });
      assert.equal(legRes.status, 200);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_leg_only'), null);
      const updatedLegConn = store.readRaw('wpConnections', 'web_leg_only');
      assert.equal(updatedLegConn?.data.encryptedSecrets, legacySecretPayload);

      // Case B1: malformed wpConnectionSecrets fails closed (400 VAULT_MALFORMED_CIPHERTEXT) — NEVER falls back to valid legacy field
      const corRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_corrupt_sec' }),
      });
      assert.equal(corRes.status, 400);
      assert.equal(((await corRes.json()) as { code?: string }).code, 'VAULT_MALFORMED_CIPHERTEXT');

      // Case B2: valid-Base64 tampered GCM ciphertext in wpConnectionSecrets fails closed (409 VAULT_DECRYPTION_FAILED) — NEVER falls back to valid legacy field
      const tamperedGcmCipher = `v1:${Buffer.alloc(12, 1).toString('base64')}:${Buffer.alloc(16, 2).toString('base64')}:${Buffer.alloc(24, 3).toString('base64')}`;
      store.seed('websites', 'web_tampered_gcm', { ownerId: uid, trackingId: 'rp_tamper1' });
      store.seed('wpConnections', 'web_tampered_gcm', {
        ownerId: uid,
        websiteId: 'web_tampered_gcm',
        siteUrl: 'https://tamper-gcm.example.com',
        seoPlugin: 'yoast',
        encryptedSecrets: legacySecretPayload,
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
      });
      store.seed('wpConnectionSecrets', 'web_tampered_gcm', {
        ownerId: uid,
        websiteId: 'web_tampered_gcm',
        encryptedSecrets: tamperedGcmCipher,
        vaultVersion: 'v1',
      });
      const tamperRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_tampered_gcm' }),
      });
      assert.equal(tamperRes.status, 409);
      assert.equal(((await tamperRes.json()) as { code?: string }).code, 'VAULT_DECRYPTION_FAILED');

      // Case C: missing wpConnectionSecrets returns WP_CREDENTIALS_MISSING & preserves metadata
      const misRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_missing_sec' }),
      });
      assert.equal(misRes.status, 409);
      assert.equal(((await misRes.json()) as { code?: string }).code, 'WP_CREDENTIALS_MISSING');
      const preservedMeta = store.readRaw('wpConnections', 'web_missing_sec');
      assert.ok(preservedMeta && preservedMeta.data.siteUrl === 'https://missing-secret.example.com');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('11. Enforce cross-tenant ownership across connect, import, disconnect, and deleteWebsite', async () => {
    installCertOnlyFetchMock();
    const ownerUid = uniqueUid('owner');
    const attackerUid = uniqueUid('attacker');
    const attackerAuth = createTestAuthFixture(PROJECT_ID, attackerUid);
    const ownerAuth = createTestAuthFixture(PROJECT_ID, ownerUid);
    const store = new SyntheticAdminFirestoreStore();

    store.seed('websites', 'web_owned', { ownerId: ownerUid, trackingId: 'rp_own1' });
    store.seed('trackingKeys', 'rp_own1', {
      trackingId: 'rp_own1',
      websiteId: 'web_owned',
      ownerId: ownerUid,
      domain: 'owned.example.com',
    });
    const cipher = encryptSecretsV1(
      { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
      { geminiKey: TEST_GEMINI_KEY, isProduction: false }
    );
    store.seed('wpConnections', 'web_owned', {
      ownerId: ownerUid,
      websiteId: 'web_owned',
      siteUrl: 'https://owned.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_owned', {
      ownerId: ownerUid,
      websiteId: 'web_owned',
      encryptedSecrets: cipher,
    });

    // Also test a site owned by ownerUid whose wpConnectionSecrets doc has mismatched ownerId!
    store.seed('websites', 'web_mismatched_sec', { ownerId: attackerUid, trackingId: 'rp_missec1' });
    store.seed('wpConnections', 'web_mismatched_sec', {
      ownerId: attackerUid,
      websiteId: 'web_mismatched_sec',
      siteUrl: 'https://mismatched.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_mismatched_sec', {
      ownerId: ownerUid,
      websiteId: 'web_mismatched_sec',
      encryptedSecrets: cipher,
    });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      for (const [method, url, payload] of [
        ['POST', '/api/wordpress/connect', { websiteId: 'web_owned', siteUrl: 'https://owned.example.com' }],
        ['POST', '/api/wordpress/import', { websiteId: 'web_owned' }],
        ['DELETE', '/api/wordpress/disconnect?websiteId=web_owned', undefined],
        ['DELETE', '/api/websites/web_owned', undefined],
        ['POST', '/api/wordpress/import', { websiteId: 'web_mismatched_sec' }],
        ['DELETE', '/api/websites/web_mismatched_sec', undefined],
      ] as const) {
        const res = await origFetch(`${baseUrl}${url}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${attackerAuth.token}`,
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
        assert.equal(res.status, 403, `Expected 403 for ${method} ${url}`);
      }
      assert.ok(ownerAuth.uid !== attackerAuth.uid);
      assert.ok(store.readRaw('websites', 'web_owned'));
      assert.ok(store.readRaw('wpConnectionSecrets', 'web_owned'));
    } finally {
      await closeHttpServer(server);
    }
  });

  it('12. Supports authoritative apply and rollback reads while keeping wpLivePublishingEnabled=false safe by default', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('apply_rb');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    store.seed('websites', 'web_pub', { ownerId: uid, trackingId: 'rp_pub1' });
    const v2Cipher = encryptSecretsV2(
      {
        wpUsername: 'pub_user',
        wpAppPassword: 'pub-secret-password',
        wcConsumerKey: '',
        wcConsumerSecret: '',
      },
      {
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        collection: 'wpConnectionSecrets',
        documentId: 'web_pub',
        ownerId: uid,
      },
      { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true }
    );
    store.seed('wpConnections', 'web_pub', {
      ownerId: uid,
      websiteId: 'web_pub',
      siteUrl: 'https://pub.example.com',
      seoPlugin: 'rank_math',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_pub', {
      ownerId: uid,
      websiteId: 'web_pub',
      encryptedSecrets: v2Cipher,
      vaultVersion: 'v2',
    });

    const optState = {
      ownerId: uid,
      websiteId: 'web_pub',
      remoteId: 77,
      entityType: 'post' as const,
      targetUrl: 'https://pub.example.com/post-77',
      targetKeyword: 'seo guide',
      status: 'approved',
      approvalRevision: 1,
      originalSnapshot: { title: 'Old Post Title' },
      originalSnapshotSources: { title: 'wp_entity_title' as const },
      optimizedDraft: { title: 'New Optimized Post Title' },
      fieldApprovals: { title: 'approved' as const },
    };

    const deps: WpApplyDeps = {
      fsGetDoc: async (_tok, col, id) => {
        if (col === 'seoOptimizations' && id === 'opt_pub') return { ...optState } as never;
        if (col === 'websites' && id === 'web_pub') return { ownerId: uid } as never;
        return null;
      },
      fsUpdateDoc: async (_tok, _col, _id, updates) => {
        Object.assign(optState, updates);
      },
      fsWriteSyncLog: async () => {},
      fetchRemoteEntitySnapshot: async ({ secrets }) => {
        assert.equal(secrets.wpAppPassword, 'pub-secret-password');
        return {
          entityType: 'post',
          remoteId: 77,
          url: 'https://pub.example.com/post-77',
          seoPlugin: 'rank_math',
          known: {
            title: true,
            description: false,
            shortDescription: false,
            seoTitle: false,
            seoDescription: false,
            focusKeyword: false,
          },
          values: {
            title: optState.status === 'applied' ? 'New Optimized Post Title' : 'Old Post Title',
          },
        };
      },
      pushChangeToWordPress: async ({ secrets, draft }) => {
        assert.equal(secrets.wpAppPassword, 'pub-secret-password');
        return {
          updated: true,
          updatedKeys: Object.keys(draft) as Array<'title'>,
          detail: 'Pushed',
        };
      },
    };

    // First verify disabled default still returns 503 LIVE_PUBLISHING_DISABLED
    const gatedApp = createApp({
      wpCredentialStorageOptions: { storageMode: 'authoritative', adminStore: store },
      wpApplyDeps: deps,
    });
    const gatedSrv = await startServerApp(gatedApp);
    try {
      const r = await origFetch(`${gatedSrv.baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt_pub',
          expectedApprovalRevision: 1,
          expectedApprovedValues: { title: 'New Optimized Post Title' },
          recheckLive: false,
        }),
      });
      assert.equal(r.status, 503);
      assert.equal(((await r.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');
    } finally {
      await closeHttpServer(gatedSrv.server);
    }

    // Now test live publishing wired to authoritative wpConnectionSecrets
    const liveApp = createApp({
      wpLivePublishingEnabled: true,
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
      wpCredentialStorageOptions: { storageMode: 'authoritative', adminStore: store },
      wpApplyDeps: deps,
    });
    const { server, baseUrl } = await startServerApp(liveApp);
    try {
      const applyRes = await origFetch(`${baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt_pub',
          expectedApprovalRevision: 1,
          expectedApprovedValues: { title: 'New Optimized Post Title' },
          recheckLive: false,
        }),
      });
      assert.equal(applyRes.status, 200);
      assert.equal(optState.status, 'applied');

      const rbRes = await origFetch(`${baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt_pub' }),
      });
      assert.equal(rbRes.status, 200);
      assert.equal(optState.status, 'rolled_back');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('13. Atomically disconnects both wpConnectionSecrets and wpConnections and enforces nanosecond OCC', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('disc_atomic');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    store.seed('websites', 'web_disc', { ownerId: uid, trackingId: 'rp_disc1' });
    store.seed(
      'wpConnections',
      'web_disc',
      {
        ownerId: uid,
        websiteId: 'web_disc',
        siteUrl: 'https://disc.example.com',
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
      },
      { seconds: 1_765_001_000, nanoseconds: 500_000 }
    );
    store.seed(
      'wpConnectionSecrets',
      'web_disc',
      {
        ownerId: uid,
        websiteId: 'web_disc',
        encryptedSecrets: 'v1:a:b:c',
      },
      { seconds: 1_765_001_000, nanoseconds: 600_000 }
    );

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      // First trigger nanosecond concurrent modification on wpConnections during tx
      store.beforeTxReadHook = () => {
        store.beforeTxReadHook = undefined;
        store.seed(
          'wpConnections',
          'web_disc',
          {
            ownerId: uid,
            websiteId: 'web_disc',
            siteUrl: 'https://disc.example.com',
            seoPlugin: 'none',
            hasWpAppPassword: true,
            hasWcKeys: false,
            status: 'connected',
          },
          { seconds: 1_765_001_000, nanoseconds: 500_001 }
        );
      };
      const occRes = await origFetch(`${baseUrl}/api/wordpress/disconnect?websiteId=web_disc`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(occRes.status, 409);
      assert.equal(((await occRes.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
      assert.ok(store.readRaw('wpConnectionSecrets', 'web_disc'));

      // Now clean disconnect deletes BOTH docs atomically
      const okRes = await origFetch(`${baseUrl}/api/wordpress/disconnect?websiteId=web_disc`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(okRes.status, 200);
      assert.equal(store.readRaw('wpConnections', 'web_disc'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_disc'), null);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('14. Server-authoritative DELETE /api/websites/:websiteId cleans website, trackingKey (by trackingId), wpConnections, and wpConnectionSecrets atomically, and fails closed in legacy mode', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('del_site');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    // First verify legacy mode fails closed on DELETE /api/websites/:websiteId
    const legacyApp = createApp({
      wpCredentialStorageOptions: { storageMode: 'legacy' },
    });
    const legacySrv = await startServerApp(legacyApp);
    try {
      const r = await origFetch(`${legacySrv.baseUrl}/api/websites/web_del_1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(r.status, 503);
      assert.equal(((await r.json()) as { code?: string }).code, 'WP_AUTHORITATIVE_STORAGE_REQUIRED');
    } finally {
      await closeHttpServer(legacySrv.server);
    }

    // Seed full connected website with trackingKeys/{trackingId} (NOT websiteId!)
    store.seed('websites', 'web_del_1', {
      ownerId: uid,
      trackingId: 'rp_actual_tid_999',
      domain: 'del.example.com',
    });
    store.seed('trackingKeys', 'rp_actual_tid_999', {
      trackingId: 'rp_actual_tid_999',
      websiteId: 'web_del_1',
      ownerId: uid,
      domain: 'del.example.com',
    });
    // Seed an unrelated trackingKey accidentally sharing docId=web_del_1 to prove we never blindly guess websiteId!
    store.seed('trackingKeys', 'web_del_1', {
      trackingId: 'web_del_1',
      websiteId: 'other_web',
      ownerId: 'other_owner',
      domain: 'unrelated.example.com',
    });
    store.seed('wpConnections', 'web_del_1', {
      ownerId: uid,
      websiteId: 'web_del_1',
      siteUrl: 'https://del.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_del_1', {
      ownerId: uid,
      websiteId: 'web_del_1',
      encryptedSecrets: 'v1:aa:bb:cc',
    });

    // Seed another site whose trackingKeys doc belongs to another websiteId -> must abort with 409!
    store.seed('websites', 'web_tk_conflict', {
      ownerId: uid,
      trackingId: 'rp_shared_tid',
    });
    store.seed('trackingKeys', 'rp_shared_tid', {
      trackingId: 'rp_shared_tid',
      websiteId: 'different_website_id',
      ownerId: uid,
    });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const conflictRes = await origFetch(`${baseUrl}/api/websites/web_tk_conflict`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(conflictRes.status, 409);
      assert.equal(((await conflictRes.json()) as { code?: string }).code, 'TRACKING_KEY_CONFLICT');
      assert.ok(store.readRaw('websites', 'web_tk_conflict'));

      const okRes = await origFetch(`${baseUrl}/api/websites/web_del_1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as {
        ok: boolean;
        deleted: {
          website: boolean;
          trackingKey: boolean;
          wpConnection: boolean;
          wpConnectionSecret: boolean;
        };
      };
      assert.equal(body.ok, true);
      assert.deepEqual(body.deleted, {
        website: true,
        trackingKey: true,
        wpConnection: true,
        wpConnectionSecret: true,
      });
      assert.equal(store.readRaw('websites', 'web_del_1'), null);
      assert.equal(store.readRaw('trackingKeys', 'rp_actual_tid_999'), null);
      assert.equal(store.readRaw('wpConnections', 'web_del_1'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_del_1'), null);
      // Unrelated doc at trackingKeys/web_del_1 remained untouched!
      assert.ok(store.readRaw('trackingKeys', 'web_del_1'));
    } finally {
      await closeHttpServer(server);
    }
  });

  it('15. Enforces named Firestore database guard and blocks (default) database adapter in authoritative mode', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('db_guard');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const defaultDbStore = new SyntheticAdminFirestoreStore(PROJECT_ID, DEFAULT_FIRESTORE_DATABASE_ID);
    defaultDbStore.seed('websites', 'web_def', { ownerId: uid });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: defaultDbStore,
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const res = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ websiteId: 'web_def' }),
      });
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { code?: string }).code, 'ADMIN_DATABASE_MISMATCH');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('16. Preserves legacy mode WordPress connect/import/disconnect flow without touching wpConnectionSecrets', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('legacy_compat');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const legacyDocs = new Map<string, { data: Record<string, unknown>; updateTime: string }>();
    legacyDocs.set('websites/web_leg_flow', {
      data: { ownerId: uid, trackingId: 'rp_leg_flow' },
      updateTime: '2026-12-08T01:00:00.000000Z',
    });

    let adminStoreTouched = false;
    const guardStore = new SyntheticAdminFirestoreStore();
    guardStore.getDoc = async () => {
      adminStoreTouched = true;
      throw new Error('Admin store should not be called in legacy mode');
    };
    guardStore.runTransaction = async () => {
      adminStoreTouched = true;
      throw new Error('Admin tx should not be called in legacy mode');
    };

    const app = createApp({
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpCredentialStorageOptions: {
        storageMode: 'legacy',
        adminStore: guardStore,
      },
      wpApplyDeps: {
        fsGetDoc: async (_t, col, id) => (legacyDocs.get(`${col}/${id}`)?.data as never) ?? null,
        fsGetDocWithMeta: async (_t, col, id) => {
          const hit = legacyDocs.get(`${col}/${id}`);
          return hit ? { data: hit.data as never, updateTime: hit.updateTime } : null;
        },
        fsCreateDoc: async (_t, col, id, data) => {
          legacyDocs.set(`${col}/${id}`, {
            data: { ...data },
            updateTime: '2026-12-08T01:00:01.000000Z',
          });
        },
        fsUpdateDoc: async (_t, col, id, data) => {
          const cur = legacyDocs.get(`${col}/${id}`);
          assert.ok(cur);
          legacyDocs.set(`${col}/${id}`, {
            data: { ...cur.data, ...data },
            updateTime: '2026-12-08T01:00:02.000000Z',
          });
        },
        fsDeleteDoc: async (_t, col, id) => {
          legacyDocs.delete(`${col}/${id}`);
        },
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => ({
          normalizedSiteUrl: siteUrl,
          seoPlugin: 'none',
          wpVerified: true,
          wcVerified: false,
          message: 'Legacy OK',
        }),
        importWordPressCatalog: async ({ secrets }) => {
          assert.equal(secrets.wpAppPassword, 'leg-flow-secret');
          return { entities: [], warnings: [] };
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const cRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({
          websiteId: 'web_leg_flow',
          siteUrl: 'https://leg-flow.example.com',
          wpUsername: 'leg_admin',
          wpAppPassword: 'leg-flow-secret',
        }),
      });
      assert.equal(cRes.status, 200);
      assert.ok(typeof legacyDocs.get('wpConnections/web_leg_flow')?.data.encryptedSecrets === 'string');

      const iRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ websiteId: 'web_leg_flow' }),
      });
      assert.equal(iRes.status, 200);

      const dRes = await origFetch(`${baseUrl}/api/wordpress/disconnect?websiteId=web_leg_flow`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(dRes.status, 200);
      assert.equal(legacyDocs.has('wpConnections/web_leg_flow'), false);
      assert.equal(adminStoreTouched, false);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('17. Never leaks plaintext secrets or ciphertext in error responses or health payload', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('no_leak');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();
    const sentinelPlain = 'SUPER_SECRET_PASSWORD_SENTINEL_999';
    const sentinelCipher = 'v2:0123456789abcdef0123456789abcdef:AAAA:BBBB:SECRET_CIPHER_SENTINEL';

    store.seed('websites', 'web_leak', { ownerId: uid });
    store.seed('wpConnections', 'web_leak', {
      ownerId: uid,
      websiteId: 'web_leak',
      siteUrl: 'https://leak.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_leak', {
      ownerId: uid,
      websiteId: 'web_leak',
      encryptedSecrets: sentinelCipher,
      plainForTestRef: sentinelPlain,
    });

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const impText = await (
        await origFetch(`${baseUrl}/api/wordpress/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
          body: JSON.stringify({ websiteId: 'web_leak' }),
        })
      ).text();
      assert.equal(impText.includes(sentinelCipher), false);
      assert.equal(impText.includes(sentinelPlain), false);
      assert.equal(impText.includes(TEST_DEDICATED_KEY), false);

      const healthText = await (await origFetch(`${baseUrl}/api/health`)).text();
      assert.equal(healthText.includes(sentinelCipher), false);
      assert.equal(healthText.includes(TEST_DEDICATED_KEY), false);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('18. Separates all 6 authoritative readiness states and never reports authoritativeReady or vaultServerAuthoritativeReady from config flags alone', async () => {
    installCertOnlyFetchMock();
    resetFirebaseAdminConnectivityForTest();
    resetAuthoritativeRulesVerificationForTest();

    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const saJson = JSON.stringify({
      type: 'service_account',
      project_id: PROJECT_ID,
      client_email: `readiness-synth@${PROJECT_ID}.iam.gserviceaccount.com`,
      private_key: pem,
    });
    const adminOpts = {
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      serviceAccountJson: saJson,
      emulatorHost: '',
      authEmulatorHost: '',
    };

    try {
      // Stage A: Valid config + storageMode='authoritative' + valid dedicated key WITHOUT live connectivity or rules probe
      const s1 = getWpCredentialStorageStatus({
        storageMode: 'authoritative',
        adminRuntimeOptions: adminOpts,
        vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
        isProduction: true,
      });
      assert.equal(s1.authoritativeModeRequested, true);
      assert.equal(s1.adminConfigured, true);
      assert.equal(s1.adminConfigValid, true);
      assert.equal(s1.adminNamedDatabaseEnforced, true);
      assert.equal(s1.adminConnectivityVerified, false);
      assert.equal(s1.securityRulesCutoverVerified, false);
      assert.equal(s1.authoritativeReady, false);
      assert.equal(s1.statusCode, 'WP_ADMIN_CONNECTIVITY_UNVERIFIED');

      // Check HTTP /api/health & fail-closed production request while unverified
      const appUnverified = createApp({
        firebaseAdminRuntimeOptions: adminOpts,
        vaultV2WritesEnabled: true,
        vaultRuntimeOptions: { dedicatedKey: TEST_DEDICATED_KEY, isProduction: true },
        wpCredentialStorageOptions: {
          storageMode: 'authoritative',
          isProduction: true,
        },
      });
      const srv1 = await startServerApp(appUnverified);
      try {
        const h1 = (await (await origFetch(`${srv1.baseUrl}/api/health`)).json()) as {
          wpCredentialStorage: Record<string, unknown>;
          capabilities: Record<string, unknown>;
        };
        assert.equal(h1.wpCredentialStorage.authoritativeModeRequested, true);
        assert.equal(h1.wpCredentialStorage.adminConfigured, true);
        assert.equal(h1.wpCredentialStorage.adminConfigValid, true);
        assert.equal(h1.wpCredentialStorage.adminConnectivityVerified, false);
        assert.equal(h1.wpCredentialStorage.securityRulesCutoverVerified, false);
        assert.equal(h1.wpCredentialStorage.authoritativeReady, false);
        assert.equal(h1.capabilities.wpCredentialStorageReady, false);
        assert.equal(h1.capabilities.vaultServerAuthoritativeReady, false);
        assert.equal(h1.capabilities.vaultV2WritesEnabled, false);

        // Even with valid Admin config, production authoritative call fails closed cleanly if readiness is unverified!
        const uid = uniqueUid('prod_unready');
        const auth = createTestAuthFixture(PROJECT_ID, uid);
        const connFailRes = await origFetch(`${srv1.baseUrl}/api/wordpress/connect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${auth.token}`,
            'X-Authoritative-Ready': 'true',
          },
          body: JSON.stringify({
            websiteId: 'web_prod_unready',
            siteUrl: 'https://unready.example.com',
            vaultServerAuthoritativeReady: true,
          }),
        });
        assert.equal(connFailRes.status, 503);
        assert.equal(
          ((await connFailRes.json()) as { code?: string }).code,
          'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
        );
      } finally {
        await closeHttpServer(srv1.server);
      }

      // Stage B: Verify connectivity ONLY (rules cutover still unverified -> authoritativeReady MUST remain false!)
      await verifyFirebaseAdminConnectivity(adminOpts, async () => {});
      const s2 = getWpCredentialStorageStatus({
        storageMode: 'authoritative',
        adminRuntimeOptions: adminOpts,
        isProduction: true,
      });
      assert.equal(s2.adminConnectivityVerified, true);
      assert.equal(s2.securityRulesCutoverVerified, false);
      assert.equal(s2.authoritativeReady, false);
      assert.equal(s2.statusCode, 'WP_RULES_CUTOVER_UNVERIFIED');

      // Stage C: Failed rules cutover probe leaves readiness false
      await assert.rejects(
        () =>
          verifyAuthoritativeRulesCutoverPrerequisites({
            probeSecretsDenied: async () => true,
            probeConnectionsClientWriteDenied: async () => false,
          }),
        (err: unknown) =>
          err instanceof WpCredentialStoreError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );
      assert.equal(
        getWpCredentialStorageStatus({
          storageMode: 'authoritative',
          adminRuntimeOptions: adminOpts,
          isProduction: true,
        }).authoritativeReady,
        false
      );

      // Stage D: Both connectivity & rules cutover verified -> genuine readiness active (still false if mode='legacy'!)
      await verifyAuthoritativeRulesCutoverPrerequisites({
        probeSecretsDenied: async () => true,
        probeConnectionsClientWriteDenied: async () => true,
      });
      const legacyStillNotReady = getWpCredentialStorageStatus({
        storageMode: 'legacy',
        adminRuntimeOptions: adminOpts,
        isProduction: true,
      });
      assert.equal(legacyStillNotReady.authoritativeModeRequested, false);
      assert.equal(legacyStillNotReady.authoritativeReady, false);

      const genuinelyReady = getWpCredentialStorageStatus({
        storageMode: 'authoritative',
        adminRuntimeOptions: adminOpts,
        isProduction: true,
      });
      assert.equal(genuinelyReady.authoritativeReady, true);
      assert.equal(genuinelyReady.statusCode, 'ok');
    } finally {
      resetAuthoritativeRulesVerificationForTest();
      await deleteFirebaseAdminAppForTest(RANKPILOT_ADMIN_APP_NAME);
    }
  });

  it('19. Protects parent websites/{websiteId} against deletion, recreation with same ownerId, and missing updateTime during Stage 2 verification, import, and disconnect', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('parent_occ');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    // Case 1: Missing updateTime on parent websites doc fails closed with 409 CONCURRENCY_METADATA_REQUIRED
    store.seed('websites', 'web_no_ts', { ownerId: uid, trackingId: 'rp_no_ts' }, null);
    let mutateDuringVerify: (() => void) | null = null;
    let mutateDuringImport: (() => void) | null = null;

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      vaultRuntimeOptions: { geminiKey: TEST_GEMINI_KEY, isProduction: false },
      wpApplyDeps: {
        fsWriteSyncLog: async () => {},
        verifyWordPressConnection: async ({ siteUrl }) => {
          mutateDuringVerify?.();
          return {
            normalizedSiteUrl: siteUrl,
            seoPlugin: 'yoast',
            wpVerified: true,
            wcVerified: false,
            message: 'OK',
          };
        },
        importWordPressCatalog: async () => {
          mutateDuringImport?.();
          return { entities: [], warnings: [] };
        },
      },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const noTsRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({
          websiteId: 'web_no_ts',
          siteUrl: 'https://nots.example.com',
          wpUsername: 'u',
          wpAppPassword: 'p',
        }),
      });
      assert.equal(noTsRes.status, 409);
      assert.equal(((await noTsRes.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');
      assert.equal(store.readRaw('wpConnections', 'web_no_ts'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_no_ts'), null);

      // Case 2: Delete parent website during Stage 2 external WP verification -> Stage 3 aborts cleanly
      store.seed('websites', 'web_del_race', {
        ownerId: uid,
        trackingId: 'rp_del_race',
        createdAt: { seconds: 1_765_000_000, nanoseconds: 10 },
      });
      mutateDuringVerify = () => {
        mutateDuringVerify = null;
        store.beforeCommitHook = undefined;
        // Delete websites/web_del_race mid-verification
        void store.runTransaction(async (tx) => {
          tx.delete('websites', 'web_del_race');
        });
      };
      const delRaceRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({
          websiteId: 'web_del_race',
          siteUrl: 'https://delrace.example.com',
          wpUsername: 'u',
          wpAppPassword: 'pw-stale-never-commit',
        }),
      });
      assert.equal(delRaceRes.status, 409);
      assert.equal(((await delRaceRes.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
      assert.equal(store.readRaw('wpConnections', 'web_del_race'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_del_race'), null);

      // Case 3: Delete & RECREATE parent website with SAME ownerId during Stage 2 verification -> Stage 3 aborts cleanly!
      store.seed(
        'websites',
        'web_recreate_race',
        {
          ownerId: uid,
          trackingId: 'rp_rec_orig',
          createdAt: { seconds: 1_765_000_100, nanoseconds: 1 },
        },
        { seconds: 1_765_000_100, nanoseconds: 1000 }
      );
      mutateDuringVerify = () => {
        mutateDuringVerify = null;
        // Recreate with exact SAME ownerId during Stage 2 network call
        store.seed(
          'websites',
          'web_recreate_race',
          {
            ownerId: uid,
            trackingId: 'rp_rec_new',
            createdAt: { seconds: 1_765_000_200, nanoseconds: 2 },
          },
          { seconds: 1_765_000_200, nanoseconds: 2000 }
        );
      };
      const recRaceRes = await origFetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({
          websiteId: 'web_recreate_race',
          siteUrl: 'https://recreate-same-owner.example.com',
          wpUsername: 'u',
          wpAppPassword: 'pw-stale-recreate',
        }),
      });
      assert.equal(recRaceRes.status, 409);
      assert.equal(((await recRaceRes.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
      assert.equal(store.readRaw('wpConnections', 'web_recreate_race'), null);
      assert.equal(store.readRaw('wpConnectionSecrets', 'web_recreate_race'), null);

      // Case 4: Recreate parent website during /api/wordpress/import catalog fetch -> status update aborts with 409
      const okCipher = encryptSecretsV1(
        { wpUsername: 'u', wpAppPassword: 'p', wcConsumerKey: '', wcConsumerSecret: '' },
        { geminiKey: TEST_GEMINI_KEY, isProduction: false }
      );
      store.seed(
        'websites',
        'web_imp_race',
        { ownerId: uid, trackingId: 'rp_imp1', createdAt: { seconds: 1_765_000_300, nanoseconds: 1 } },
        { seconds: 1_765_000_300, nanoseconds: 1000 }
      );
      store.seed('wpConnections', 'web_imp_race', {
        ownerId: uid,
        websiteId: 'web_imp_race',
        siteUrl: 'https://imp.example.com',
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
      });
      store.seed('wpConnectionSecrets', 'web_imp_race', {
        ownerId: uid,
        websiteId: 'web_imp_race',
        encryptedSecrets: okCipher,
        vaultVersion: 'v1',
      });
      mutateDuringImport = () => {
        mutateDuringImport = null;
        store.seed(
          'websites',
          'web_imp_race',
          { ownerId: uid, trackingId: 'rp_imp2', createdAt: { seconds: 1_765_000_400, nanoseconds: 2 } },
          { seconds: 1_765_000_400, nanoseconds: 2000 }
        );
      };
      const impRaceRes = await origFetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ websiteId: 'web_imp_race' }),
      });
      assert.equal(impRaceRes.status, 409);
      assert.equal(((await impRaceRes.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('20. Enforces parent website nanosecond OCC during authoritative disconnect and deleteWebsite', async () => {
    installCertOnlyFetchMock();
    const uid = uniqueUid('disc_parent_occ');
    const auth = createTestAuthFixture(PROJECT_ID, uid);
    const store = new SyntheticAdminFirestoreStore();

    store.seed(
      'websites',
      'web_dp',
      { ownerId: uid, trackingId: 'rp_dp1', createdAt: { seconds: 1_765_000_500, nanoseconds: 1 } },
      { seconds: 1_765_000_500, nanoseconds: 1000 }
    );
    store.seed('wpConnections', 'web_dp', {
      ownerId: uid,
      websiteId: 'web_dp',
      siteUrl: 'https://dp.example.com',
      seoPlugin: 'none',
      hasWpAppPassword: true,
      hasWcKeys: false,
      status: 'connected',
    });
    store.seed('wpConnectionSecrets', 'web_dp', {
      ownerId: uid,
      websiteId: 'web_dp',
      encryptedSecrets: 'v1:a:b:c',
    });

    // Mutate parent website timestamp by +1 nanosecond right before transaction reads
    store.beforeTxReadHook = () => {
      store.beforeTxReadHook = undefined;
      store.seed(
        'websites',
        'web_dp',
        { ownerId: uid, trackingId: 'rp_dp1', createdAt: { seconds: 1_765_000_500, nanoseconds: 1 } },
        { seconds: 1_765_000_500, nanoseconds: 1001 }
      );
    };

    const app = createApp({
      wpCredentialStorageOptions: {
        storageMode: 'authoritative',
        adminStore: store,
      },
      wpApplyDeps: { fsWriteSyncLog: async () => {} },
    });
    const { server, baseUrl } = await startServerApp(app);
    try {
      const res = await origFetch(`${baseUrl}/api/wordpress/disconnect?websiteId=web_dp`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
      assert.ok(store.readRaw('wpConnections', 'web_dp'));
      assert.ok(store.readRaw('wpConnectionSecrets', 'web_dp'));

      // Missing parent updateTime on DELETE /api/websites/:websiteId fails closed cleanly
      store.seed('websites', 'web_del_nots', { ownerId: uid, trackingId: 'rp_dn1' }, null);
      const delNoTsRes = await origFetch(`${baseUrl}/api/websites/web_del_nots`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      assert.equal(delNoTsRes.status, 409);
      assert.equal(((await delNoTsRes.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');
      assert.ok(store.readRaw('websites', 'web_del_nots'));
    } finally {
      await closeHttpServer(server);
    }
  });
});

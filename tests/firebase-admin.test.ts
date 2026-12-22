// Permanent regression test suite for Phase C.2A: Firebase Admin SDK Foundation,
// Named Database Enforcement, Fail-Closed Auth Modes, Isolation, Health Status,
// and Strict Apply/Rollback Connection Ownership Verification.
// Uses ephemeral synthetic keys, synthetic JWTs, and mocked dependencies only.
// Run with: npx tsx --test tests/firebase-admin.test.ts
import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { deleteApp, getApps, initializeApp } from 'firebase-admin/app';
import { createApp, type WpApplyDeps } from '../server/app.ts';
import { getFirebaseConfig } from '../server/firebaseAuth.ts';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  RANKPILOT_ADMIN_APP_NAME,
  deleteFirebaseAdminAppForTest,
  getFirebaseAdminApp,
  getFirebaseAdminFirestore,
  getFirebaseAdminStatus,
  resetFirebaseAdminConnectivityForTest,
  validateFirebaseAdminConfig,
  verifyFirebaseAdminConnectivity,
} from '../server/firebaseAdmin.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = FIREBASE_CFG.projectId;
const DATABASE_ID = FIREBASE_CFG.firestoreDatabaseId;

function generateEphemeralRsaPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

const SYNTHETIC_PEM_1 = generateEphemeralRsaPem();
const SYNTHETIC_PEM_2 = generateEphemeralRsaPem();
const SYNTHETIC_EMAIL = `rankpilot-synth-sa@${PROJECT_ID}.iam.gserviceaccount.com`;

function makeServiceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: PROJECT_ID,
    private_key_id: 'synth-key-id-001',
    private_key: SYNTHETIC_PEM_1,
    client_email: SYNTHETIC_EMAIL,
    client_id: '100000000000000000001',
    ...overrides,
  });
}

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const kid = `admin-c2a-${crypto.randomUUID().slice(0, 8)}`;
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

afterEach(async () => {
  await deleteFirebaseAdminAppForTest(RANKPILOT_ADMIN_APP_NAME);
  for (const app of getApps()) {
    await deleteApp(app).catch(() => {});
  }
});

after(() => {
  globalThis.fetch = origFetch;
});

function walkFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function assertNoSecretsInError(err: unknown) {
  assert.ok(err instanceof FirebaseAdminError, 'Expected FirebaseAdminError instance');
  const serialized = `${err.message}\n${String(err)}\n${err.stack || ''}\n${JSON.stringify(err)}`;
  assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(serialized.includes('BEGIN RSA PRIVATE KEY'), false);
  assert.equal(serialized.includes(SYNTHETIC_PEM_1.slice(30, 80)), false);
  assert.equal(serialized.includes(SYNTHETIC_EMAIL), false);
  assert.equal(serialized.includes('synth-key-id-001'), false);
  assert.equal(serialized.includes('100000000000000000001'), false);
}

describe('Phase C.2A: Firebase Admin SDK Foundation & Strict Authorization Suite', () => {
  it('1. Enforces explicit named database selection with dedicated named Admin app', () => {
    assert.equal(PROJECT_ID, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.equal(DATABASE_ID, PRODUCTION_FIREBASE_DATABASE_ID);

    const db = getFirebaseAdminFirestore({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      serviceAccountJson: makeServiceAccountJson(),
    });
    const app = getFirebaseAdminApp({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      serviceAccountJson: makeServiceAccountJson(),
    });

    assert.equal(app.name, RANKPILOT_ADMIN_APP_NAME);
    assert.equal(app.options.projectId, PROJECT_ID);
    assert.equal(db.databaseId, PRODUCTION_FIREBASE_DATABASE_ID);
    assert.notEqual(db.databaseId, DEFAULT_FIRESTORE_DATABASE_ID);
  });

  it('2. Rejects default database selection in all forms', () => {
    for (const badDb of ['(default)', 'default', 'DEFAULT', ' (default) ']) {
      assert.throws(
        () =>
          validateFirebaseAdminConfig({
            projectId: PROJECT_ID,
            databaseId: badDb,
            authMode: 'service_account',
            serviceAccountJson: makeServiceAccountJson(),
          }),
        (err: unknown) =>
          err instanceof FirebaseAdminError &&
          (err.code === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN' || err.code === 'ADMIN_INVALID_CONFIG')
      );
    }
  });

  it('3. Rejects missing, empty, whitespace, or placeholder projectId and databaseId', () => {
    for (const badProj of ['', '   ', 'remixed-project-id', 'your-project-id', 'bad/proj']) {
      assert.throws(
        () =>
          validateFirebaseAdminConfig({
            projectId: badProj,
            databaseId: DATABASE_ID,
            authMode: 'service_account',
            serviceAccountJson: makeServiceAccountJson(),
          }),
        (err: unknown) => err instanceof FirebaseAdminError
      );
    }
    for (const badDb of ['', '   ', 'remixed-firestore-database-id', 'your-database-id', 'bad/db']) {
      assert.throws(
        () =>
          validateFirebaseAdminConfig({
            projectId: PROJECT_ID,
            databaseId: badDb,
            authMode: 'service_account',
            serviceAccountJson: makeServiceAccountJson(),
          }),
        (err: unknown) => err instanceof FirebaseAdminError
      );
    }
  });

  it('4. Rejects service-account project mismatch cleanly without leaking secrets', () => {
    let caught: unknown;
    try {
      getFirebaseAdminFirestore({
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        authMode: 'service_account',
        serviceAccountJson: makeServiceAccountJson({ project_id: 'other-attacker-project' }),
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof FirebaseAdminError);
    assert.equal(caught.code, 'ADMIN_PROJECT_MISMATCH');
    assertNoSecretsInError(caught);

    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          clientEmail: SYNTHETIC_EMAIL,
          privateKey: SYNTHETIC_PEM_1,
          credentialProjectId: 'other-attacker-project',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_PROJECT_MISMATCH'
    );
  });

  it('5. Fails closed when Admin SDK credentials are missing', () => {
    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: '',
          serviceAccountJson: '',
          clientEmail: '',
          privateKey: '',
          credentialProjectId: '',
          wifProvider: '',
          wifServiceAccountEmail: '',
          emulatorHost: '',
          authEmulatorHost: '',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_NOT_CONFIGURED'
    );

    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: '',
          clientEmail: '',
          privateKey: '',
          credentialProjectId: '',
          wifProvider: '',
          wifServiceAccountEmail: '',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_NOT_CONFIGURED'
    );
  });

  it('6. Rejects malformed service-account configuration without leaking credential bytes', () => {
    const malformedCases = [
      '{not-json',
      '["array"]',
      JSON.stringify({ type: 'external_account', project_id: PROJECT_ID, client_email: SYNTHETIC_EMAIL, private_key: SYNTHETIC_PEM_1 }),
      makeServiceAccountJson({ client_email: 'not-an-email' }),
      makeServiceAccountJson({ private_key: '-----BEGIN PRIVATE KEY-----\nINVALID\n-----END PRIVATE KEY-----' }),
      makeServiceAccountJson({ private_key: '' }),
    ];

    for (const badJson of malformedCases) {
      let caught: unknown;
      try {
        getFirebaseAdminFirestore({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: badJson,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof FirebaseAdminError);
      assert.equal(caught.code, 'ADMIN_INVALID_CREDENTIALS');
      assertNoSecretsInError(caught);
    }
  });

  it('7. Rejects conflicting authentication and credential configurations', () => {
    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: makeServiceAccountJson(),
          clientEmail: SYNTHETIC_EMAIL,
          privateKey: SYNTHETIC_PEM_1,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_CONFLICTING_CREDENTIALS'
    );

    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: makeServiceAccountJson(),
          wifProvider: 'projects/123/locations/global/workloadIdentityPools/vercel/providers/oidc',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_CONFLICTING_CREDENTIALS'
    );

    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'disabled',
          serviceAccountJson: makeServiceAccountJson(),
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_CONFLICTING_CREDENTIALS'
    );

    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: '',
          serviceAccountJson: makeServiceAccountJson(),
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_AUTH_MODE_REQUIRED'
    );
  });

  it('8. Validates explicit FIREBASE_ADMIN_AUTH_MODE selection and keeps WIF pending fail-closed', () => {
    const splitValid = validateFirebaseAdminConfig({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      clientEmail: SYNTHETIC_EMAIL,
      privateKey: SYNTHETIC_PEM_1.replace(/\n/g, '\\n'),
      credentialProjectId: PROJECT_ID,
    });
    assert.equal(splitValid.authMode, 'service_account');

    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'wif_vercel_oidc',
          wifProvider: 'projects/123/locations/global/workloadIdentityPools/vercel/providers/oidc',
          wifServiceAccountEmail: SYNTHETIC_EMAIL,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_AUTH_MODE_NOT_IMPLEMENTED'
    );

    for (const badMode of ['adc', 'application_default', 'default', 'implicit']) {
      assert.throws(
        () =>
          validateFirebaseAdminConfig({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            authMode: badMode,
          }),
        (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INVALID_AUTH_MODE'
      );
    }

    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'disabled',
          serviceAccountJson: '',
          clientEmail: '',
          privateKey: '',
          credentialProjectId: '',
          wifProvider: '',
          wifServiceAccountEmail: '',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_NOT_CONFIGURED'
    );
  });

  it('9. Performs safe singleton initialization and never reuses [DEFAULT] app', () => {
    const unrelatedDefaultApp = initializeApp({ projectId: 'unrelated-default-project' });
    assert.equal(unrelatedDefaultApp.name, '[DEFAULT]');

    const opts = {
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      serviceAccountJson: makeServiceAccountJson(),
    };
    const app1 = getFirebaseAdminApp(opts);
    const db1 = getFirebaseAdminFirestore(opts);
    const app2 = getFirebaseAdminApp(opts);
    const db2 = getFirebaseAdminFirestore(opts);

    assert.notEqual(app1, unrelatedDefaultApp);
    assert.equal(app1, app2);
    assert.equal(db1, db2);
    assert.equal(app1.name, RANKPILOT_ADMIN_APP_NAME);
    assert.equal(db1.databaseId, DATABASE_ID);
  });

  it('10. Rejects incompatible existing Admin application configuration', () => {
    initializeApp({ projectId: 'foreign-project-123' }, RANKPILOT_ADMIN_APP_NAME);
    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: makeServiceAccountJson(),
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INCOMPATIBLE_EXISTING_APP'
    );
  });

  it('10b. Rejects singleton reuse when databaseId or credential material changes on existing app', async () => {
    const baseOpts = {
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      clientEmail: SYNTHETIC_EMAIL,
      privateKey: SYNTHETIC_PEM_1,
      credentialProjectId: PROJECT_ID,
    };
    getFirebaseAdminFirestore(baseOpts);

    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          ...baseOpts,
          databaseId: 'another-named-db-123',
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INCOMPATIBLE_EXISTING_APP'
    );

    assert.throws(
      () =>
        getFirebaseAdminFirestore({
          ...baseOpts,
          privateKey: SYNTHETIC_PEM_2,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INCOMPATIBLE_EXISTING_APP'
    );

    await deleteFirebaseAdminAppForTest();
    // Unverified external app with same projectId must also be rejected
    initializeApp({ projectId: PROJECT_ID }, RANKPILOT_ADMIN_APP_NAME);
    assert.throws(
      () => getFirebaseAdminFirestore(baseOpts),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INCOMPATIBLE_EXISTING_APP'
    );
  });

  it('11 & 12. Sanitizes initialization failures and prevents secret leakage', () => {
    let caught: unknown;
    try {
      getFirebaseAdminFirestore({
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        authMode: 'service_account',
        appName: '[DEFAULT]',
        serviceAccountJson: makeServiceAccountJson(),
      });
    } catch (err) {
      caught = err;
    }
    assertNoSecretsInError(caught);
  });

  it('13. Enforces strict server-only Admin SDK isolation (zero imports in src/ or index.html)', () => {
    const repoRoot = process.cwd();
    const srcFiles = walkFiles(path.join(repoRoot, 'src')).filter((f) =>
      /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f)
    );
    const forbiddenPatterns = [
      'firebase-admin',
      'firebaseAdmin',
      'FIREBASE_SERVICE_ACCOUNT_JSON',
      'FIREBASE_ADMIN_AUTH_MODE',
      'FIREBASE_ADMIN_PRIVATE_KEY',
      'FIREBASE_ADMIN_CLIENT_EMAIL',
      'GCP_WIF_PROVIDER',
    ];
    for (const file of [...srcFiles, path.join(repoRoot, 'index.html')]) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        assert.equal(
          content.includes(pattern),
          false,
          `Frontend file ${path.relative(repoRoot, file)} must not reference ${pattern}`
        );
      }
    }
  });

  it('14, 15 & 17. Boots normally without Admin creds, exposes non-sensitive health status without Firestore queries, and keeps flags disabled', async () => {
    let firestoreQueriesMade = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('firestore.googleapis.com')) {
        firestoreQueriesMade += 1;
      }
      if (isLocalLoopbackUrl(urlStr)) {
        return realFetch(input, init);
      }
      throw new Error(`Health endpoint must not perform network calls: ${urlStr}`);
    }) as typeof fetch;

    try {
      const appDefault = createApp({
        firebaseAdminRuntimeOptions: {
          authMode: '',
          serviceAccountJson: '',
          clientEmail: '',
          privateKey: '',
          credentialProjectId: '',
          wifProvider: '',
          wifServiceAccountEmail: '',
          emulatorHost: '',
          authEmulatorHost: '',
        },
      });
      const srv1 = http.createServer(appDefault);
      await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
      const addr1 = srv1.address() as { port: number };
      try {
        const res = await fetch(`http://127.0.0.1:${addr1.port}/api/health`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          firebase: { projectId: string; firestoreDatabaseId: string } | null;
          firebaseAdmin: Record<string, unknown>;
          capabilities: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.firebase?.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
        assert.equal(body.firebase?.firestoreDatabaseId, PRODUCTION_FIREBASE_DATABASE_ID);
        assert.equal(body.firebaseAdmin.configured, false);
        assert.equal(body.firebaseAdmin.configValid, false);
        assert.equal(body.firebaseAdmin.connectivityVerified, false);
        assert.equal(body.firebaseAdmin.namedDatabaseEnforced, true);
        assert.equal(body.capabilities.vaultServerAuthoritativeReady, false);
        assert.equal(body.capabilities.vaultV2WritesEnabled, false);
        assert.equal(body.capabilities.wpLivePublishingEnabled, false);
        assert.equal(firestoreQueriesMade, 0);
      } finally {
        await closeHttpServer(srv1);
      }

      // Valid synthetic service_account config still sets connectivityVerified=false & leaks zero secrets
      const appConfigured = createApp({
        firebaseAdminRuntimeOptions: {
          authMode: 'service_account',
          serviceAccountJson: makeServiceAccountJson(),
          emulatorHost: '',
          authEmulatorHost: '',
        },
      });
      const srv2 = http.createServer(appConfigured);
      await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
      const addr2 = srv2.address() as { port: number };
      try {
        const res = await fetch(`http://127.0.0.1:${addr2.port}/api/health`);
        const text = await res.text();
        assert.equal(res.status, 200);
        assert.equal(text.includes(SYNTHETIC_EMAIL), false);
        assert.equal(text.includes('BEGIN PRIVATE KEY'), false);
        assert.equal(text.includes('synth-key-id-001'), false);
        const body = JSON.parse(text) as {
          firebaseAdmin: Record<string, unknown>;
          capabilities: Record<string, unknown>;
        };
        assert.equal(body.firebaseAdmin.configured, true);
        assert.equal(body.firebaseAdmin.configValid, true);
        assert.equal(body.firebaseAdmin.connectivityVerified, false);
        assert.equal(body.capabilities.firebaseAdminConfigured, true);
        assert.equal(body.capabilities.firebaseAdminConfigValid, true);
        assert.equal(body.capabilities.firebaseAdminConnectivityVerified, false);
        assert.equal(body.capabilities.vaultServerAuthoritativeReady, false);
        assert.equal(body.capabilities.vaultV2WritesEnabled, false);
        assert.equal(body.capabilities.wpLivePublishingEnabled, false);
        assert.equal(firestoreQueriesMade, 0);
      } finally {
        await closeHttpServer(srv2);
      }
    } finally {
      globalThis.fetch = realFetch;
    }

    // Also verify status helper reports invalid config cleanly
    const badStatus = getFirebaseAdminStatus({
      projectId: PROJECT_ID,
      databaseId: '(default)',
      authMode: 'service_account',
      serviceAccountJson: makeServiceAccountJson(),
    });
    assert.equal(badStatus.configured, true);
    assert.equal(badStatus.configValid, false);
    assert.equal(badStatus.connectivityVerified, false);
    assert.equal(badStatus.namedDatabaseEnforced, false);
    assert.equal(badStatus.statusCode, 'ADMIN_DEFAULT_DATABASE_FORBIDDEN');
  });

  it('16. Rejects unexpected production emulator config and allows explicit isolated test emulator config', () => {
    // Production + emulator always rejected, even with allowEmulatorForTest=true
    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: 'demo-rankpilot-rules-test',
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          clientEmail: 'test@demo-rankpilot-rules-test.iam.gserviceaccount.com',
          privateKey: SYNTHETIC_PEM_1,
          credentialProjectId: 'demo-rankpilot-rules-test',
          emulatorHost: '127.0.0.1:8080',
          allowEmulatorForTest: true,
          isProduction: true,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_UNEXPECTED_EMULATOR'
    );

    // Non-production without explicit opt-in rejected
    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: 'demo-rankpilot-rules-test',
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          clientEmail: 'test@demo-rankpilot-rules-test.iam.gserviceaccount.com',
          privateKey: SYNTHETIC_PEM_1,
          credentialProjectId: 'demo-rankpilot-rules-test',
          emulatorHost: '127.0.0.1:8080',
          allowEmulatorForTest: false,
          isProduction: false,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_UNEXPECTED_EMULATOR'
    );

    // Emulator targeting production project ID rejected
    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: PRODUCTION_FIREBASE_PROJECT_ID,
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          serviceAccountJson: makeServiceAccountJson(),
          emulatorHost: '127.0.0.1:8080',
          allowEmulatorForTest: true,
          isProduction: false,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_UNEXPECTED_EMULATOR'
    );

    // Non-loopback emulator host rejected
    assert.throws(
      () =>
        validateFirebaseAdminConfig({
          projectId: 'demo-rankpilot-rules-test',
          databaseId: DATABASE_ID,
          authMode: 'service_account',
          clientEmail: 'test@demo-rankpilot-rules-test.iam.gserviceaccount.com',
          privateKey: SYNTHETIC_PEM_1,
          credentialProjectId: 'demo-rankpilot-rules-test',
          emulatorHost: '169.254.169.254:8080',
          allowEmulatorForTest: true,
          isProduction: false,
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_INVALID_CONFIG'
    );

    // Valid isolated test emulator allowed and binds to explicit named database
    const emulatorDb = getFirebaseAdminFirestore({
      projectId: 'demo-rankpilot-rules-test',
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      clientEmail: 'test@demo-rankpilot-rules-test.iam.gserviceaccount.com',
      privateKey: SYNTHETIC_PEM_1,
      credentialProjectId: 'demo-rankpilot-rules-test',
      emulatorHost: '127.0.0.1:8080',
      allowEmulatorForTest: true,
      isProduction: false,
    });
    assert.equal(emulatorDb.databaseId, DATABASE_ID);
  });

  it('18. Strictly enforces unconditional connection.websiteId on apply and rollback before decryption or WP calls', async () => {
    installCertOnlyFetchMock();

    const makeOptDoc = (id: string, status: 'approved' | 'applied') => ({
      id,
      ownerId: 'owner-strict-1',
      websiteId: 'site-1',
      entityId: 'ent-1',
      remoteId: 404,
      entityType: 'product',
      targetUrl: 'https://synthetic.example.com/product/test/',
      status,
      approvalRevision: 1,
      fieldApprovals: { seoTitle: 'approved' },
      originalSnapshot: { seoTitle: 'Old Title' },
      optimizedDraft: { seoTitle: 'New Title' },
      appliedFields: ['seoTitle'],
      appliedSnapshot: { seoTitle: 'Old Title' },
    });

    const invalidWebsiteIds: Array<{ label: string; value: unknown }> = [
      { label: 'missing', value: undefined },
      { label: 'null', value: null },
      { label: 'empty', value: '' },
      { label: 'whitespace', value: '   ' },
      { label: 'leading-space', value: ' site-1' },
      { label: 'malformed-slash', value: '../site-1' },
      { label: 'mismatched', value: 'other-site-99' },
    ];

    for (let idx = 0; idx < invalidWebsiteIds.length; idx++) {
      const testCase = invalidWebsiteIds[idx];
      const uid = `owner-strict-c2a-${idx}`;
      const ownerAuth = createTestAuthFixture(PROJECT_ID, uid);

      let decryptCalls = 0;
      let fetchRemoteCalls = 0;
      let pushCalls = 0;
      let updateCalls = 0;

      const connDoc: Record<string, unknown> = {
        ownerId: uid,
        siteUrl: 'https://synthetic.example.com',
        encryptedSecrets: 'mock-cipher',
        seoPlugin: 'rank_math',
      };
      if (testCase.value !== undefined) {
        connDoc.websiteId = testCase.value;
      }

      const docs = {
        seoOptimizations: new Map<string, Record<string, unknown>>([
          ['opt-apply', { ...makeOptDoc('opt-apply', 'approved'), ownerId: uid }],
          ['opt-rb', { ...makeOptDoc('opt-rb', 'applied'), ownerId: uid }],
        ]),
        websites: new Map<string, Record<string, unknown>>([
          ['site-1', { ownerId: uid, url: 'https://synthetic.example.com' }],
        ]),
        wpEntities: new Map<string, Record<string, unknown>>([
          ['ent-1', { ownerId: uid, websiteId: 'site-1', remoteId: 404, entityType: 'product' }],
        ]),
        wpConnections: new Map<string, Record<string, unknown>>([['site-1', connDoc]]),
      };

      const deps: WpApplyDeps = {
        getFirebaseConfig: () => FIREBASE_CFG,
        fsGetDoc: async <T>(_token: string, col: string, docId: string) => {
          const map = docs[col as keyof typeof docs];
          return (map?.get(docId) as T | undefined) ?? null;
        },
        fsUpdateDoc: async () => {
          updateCalls += 1;
        },
        fsWriteSyncLog: async () => {},
        decryptSecrets: <T>() => {
          decryptCalls += 1;
          return { wpUsername: 'u', wpAppPassword: 'p' } as T;
        },
        decryptSecretsWithMeta: <T>() => {
          decryptCalls += 1;
          return {
            secrets: { wpUsername: 'u', wpAppPassword: 'p' } as T,
            version: 'v1',
            matchedSource: 'gemini_v1',
          };
        },
        fetchRemoteEntitySnapshot: async () => {
          fetchRemoteCalls += 1;
          throw new Error('Should not fetch remote WP snapshot');
        },
        pushChangeToWordPress: async () => {
          pushCalls += 1;
          throw new Error('Should not push to WordPress');
        },
        inspectPageRaw: async () => {
          throw new Error('Should not inspect live page');
        },
      };

      const app = createApp({ wpApplyDeps: deps, wpLivePublishingEnabled: true });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const applyRes = await fetch(`${baseUrl}/api/wordpress/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({
            optimizationId: 'opt-apply',
            expectedApprovalRevision: 1,
            expectedApprovedValues: { seoTitle: 'New Title' },
            recheckLive: false,
          }),
        });
        assert.equal(
          applyRes.status,
          403,
          `Expected 403 on apply when connection.websiteId is ${testCase.label}`
        );

        const rbRes = await fetch(`${baseUrl}/api/wordpress/rollback`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({ optimizationId: 'opt-rb' }),
        });
        assert.equal(
          rbRes.status,
          403,
          `Expected 403 on rollback when connection.websiteId is ${testCase.label}`
        );

        assert.equal(decryptCalls, 0, `Decrypt called for ${testCase.label}`);
        assert.equal(fetchRemoteCalls, 0, `Remote WP fetch called for ${testCase.label}`);
        assert.equal(pushCalls, 0, `WP push called for ${testCase.label}`);
        assert.equal(updateCalls, 0, `Firestore update called for ${testCase.label}`);
      } finally {
        await closeHttpServer(server);
      }
    }
  });

  it('17. Separates config/SDK init from verified live connectivity and clears verified state on probe failure or app teardown', async () => {
    resetFirebaseAdminConnectivityForTest();
    const adminOpts = {
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      authMode: 'service_account',
      serviceAccountJson: makeServiceAccountJson(),
      emulatorHost: '',
      authEmulatorHost: '',
    };

    // Valid config and even initializing Firestore instance must NOT mark connectivityVerified=true
    const db = getFirebaseAdminFirestore(adminOpts);
    assert.equal(db.databaseId, DATABASE_ID);
    assert.equal(getFirebaseAdminStatus(adminOpts).configValid, true);
    assert.equal(getFirebaseAdminStatus(adminOpts).connectivityVerified, false);

    // Failed probe throws ADMIN_CONNECTIVITY_FAILED and keeps connectivityVerified=false
    await assert.rejects(
      () =>
        verifyFirebaseAdminConnectivity(adminOpts, async () => {
          throw new Error('Synthetic IAM permission denied');
        }),
      (err: unknown) => err instanceof FirebaseAdminError && err.code === 'ADMIN_CONNECTIVITY_FAILED'
    );
    assert.equal(getFirebaseAdminStatus(adminOpts).connectivityVerified, false);

    // Succeeded probe bound to exact named database marks connectivityVerified=true
    let probedDatabaseId = '';
    const probeRes = await verifyFirebaseAdminConnectivity(adminOpts, async (binding) => {
      probedDatabaseId = binding.db.databaseId;
    });
    assert.equal(probeRes.verified, true);
    assert.equal(probeRes.databaseId, DATABASE_ID);
    assert.equal(probedDatabaseId, DATABASE_ID);
    assert.equal(getFirebaseAdminStatus(adminOpts).connectivityVerified, true);

    // Teardown clears tracked connectivity verification
    await deleteFirebaseAdminAppForTest(RANKPILOT_ADMIN_APP_NAME);
    assert.equal(getFirebaseAdminStatus(adminOpts).connectivityVerified, false);
  });
});

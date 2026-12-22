// Permanent behavioral test suite for Phase C.3B & Final C.3 Security Remediation:
// Restricted Non-Admin Client Security-Rule Verifier, Cryptographic Firebase ID Token &
// Claims Verification, Non-Empty Real Document Positive Control, Legacy-Valid Schema Payload
// & ServerTimestamp :commit Probes, Existing-Doc Update/Delete Probes,
// SystemMaintenance R/L/C/U/D Denial Verification, Controlled Canary Cleanup,
// Path/Database Guardrails, Token/Secret Redaction, and Fail-Closed Defaults.
// Run with: npx tsx --test tests/restricted-client-rule-verifier.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  AuthoritativeReadinessError,
  DEFAULT_FIRESTORE_DATABASE_ID,
  EXPECTED_PRODUCTION_DATABASE_ID,
  EXPECTED_PRODUCTION_PROJECT_ID,
  createAuthoritativeReadinessEngine,
} from '../server/authoritativeReadiness.ts';
import {
  CANARY_DOC_ID_PREFIX,
  assertValidCanaryDocId,
  buildServerCanaryDocId,
  createDefaultRestrictedClientRuleVerifier,
  createFirestoreClientRestTransport,
  createRestrictedClientRuleVerifier,
  createStaticRestrictedClientIdentityProvider,
  type FirestoreClientProbeResult,
  type FirestoreClientRestTransport,
} from '../server/restrictedClientRuleVerifier.ts';
import { getWpCredentialStorageStatus } from '../server/wpCredentialStore.ts';

const PROJECT_ID = EXPECTED_PRODUCTION_PROJECT_ID;
const DATABASE_ID = EXPECTED_PRODUCTION_DATABASE_ID;
const FIXED_NOW_MS = 1_765_200_000_000;

const TEST_RSA = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PUB_PEM = TEST_RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_KID = 'c3_verifier_test_kid_1';

function createSignedJwt(overrides?: {
  alg?: string;
  kid?: string;
  aud?: string;
  iss?: string;
  sub?: string;
  iat?: number;
  exp?: number;
  email?: string;
  email_verified?: unknown;
  extraClaims?: Record<string, unknown>;
  tamperSignature?: boolean;
}): string {
  const nowSec = Math.floor(FIXED_NOW_MS / 1000);
  const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const headerB64 = b64url({
    alg: overrides?.alg ?? 'RS256',
    kid: overrides?.kid ?? TEST_KID,
  });
  const payloadB64 = b64url({
    aud: overrides?.aud ?? PROJECT_ID,
    iss: overrides?.iss ?? `https://securetoken.google.com/${PROJECT_ID}`,
    sub: overrides?.sub ?? 'canary_verified_user_1',
    iat: overrides?.iat ?? nowSec - 30,
    auth_time: nowSec - 30,
    exp: overrides?.exp ?? nowSec + 3600,
    email: overrides?.email ?? 'canary_verified_user_1@example.com',
    email_verified: overrides && 'email_verified' in overrides ? overrides.email_verified : true,
    ...(overrides?.extraClaims || {}),
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  let sig = signer.sign(TEST_RSA.privateKey).toString('base64url');
  if (overrides?.tamperSignature) {
    sig = `${sig.slice(0, -4)}AAAA`;
  }
  return `${headerB64}.${payloadB64}.${sig}`;
}

const mockCertFetch: typeof fetch = (async () =>
  new Response(JSON.stringify({ [TEST_KID]: TEST_PUB_PEM }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
  })) as typeof fetch;

function buildVerifiedNonAdminIdentity(overrides?: Partial<{
  uid: string;
  idToken: string;
  emailVerified: boolean;
  isAdmin: boolean;
  authContextType: string;
  customClaims: Record<string, unknown>;
  expiresAtMs: number;
  isSynthetic: boolean;
  jwtOverrides: Parameters<typeof createSignedJwt>[0];
}>) {
  const uid = overrides?.uid ?? 'canary_verified_user_1';
  const idToken =
    overrides?.idToken ??
    createSignedJwt({
      sub: uid,
      ...(overrides?.jwtOverrides || {}),
    });
  return createStaticRestrictedClientIdentityProvider({
    uid,
    idToken,
    emailVerified: overrides?.emailVerified ?? true,
    isAdmin: overrides?.isAdmin ?? false,
    authContextType: overrides?.authContextType,
    customClaims: overrides?.customClaims,
    expiresAtMs: overrides?.expiresAtMs,
    isSynthetic: overrides?.isSynthetic ?? false,
  });
}

function buildCompliantTransport(
  overrides: Partial<{
    getDocument: FirestoreClientRestTransport['getDocument'];
    listDocumentsByOwner: FirestoreClientRestTransport['listDocumentsByOwner'];
    createDocument: FirestoreClientRestTransport['createDocument'];
    updateDocument: FirestoreClientRestTransport['updateDocument'];
    deleteDocument: FirestoreClientRestTransport['deleteDocument'];
    isSynthetic: boolean;
    positiveOwnerId: string;
  }> = {}
): {
  transport: FirestoreClientRestTransport;
  ops: Array<{
    op: string;
    col: string;
    docId?: string;
    data?: Record<string, unknown>;
    serverTimestampFields?: string[];
  }>;
} {
  const ops: Array<{
    op: string;
    col: string;
    docId?: string;
    data?: Record<string, unknown>;
    serverTimestampFields?: string[];
  }> = [];
  const denied: FirestoreClientProbeResult = {
    outcome: 'PERMISSION_DENIED',
    httpStatus: 403,
    firestoreStatus: 'PERMISSION_DENIED',
  };
  const positiveOwner = overrides.positiveOwnerId ?? 'canary_verified_user_1';

  const transport: FirestoreClientRestTransport = {
    isSynthetic: overrides.isSynthetic ?? false,
    async getDocument(p) {
      ops.push({ op: 'get', col: p.collection, docId: p.docId });
      if (overrides.getDocument) return overrides.getDocument(p);
      if (p.collection === 'wpConnections') {
        return {
          outcome: 'ALLOWED_OK',
          httpStatus: 200,
          documentExists: true,
          ownerId: positiveOwner,
          websiteId: p.docId,
        };
      }
      return denied;
    },
    async listDocumentsByOwner(p) {
      ops.push({ op: 'list', col: p.collection });
      if (overrides.listDocumentsByOwner) return overrides.listDocumentsByOwner(p);
      if (p.collection === 'wpConnections') {
        return {
          outcome: 'ALLOWED_OK',
          httpStatus: 200,
          documentsReturned: 1,
          matchedOwnerIds: [positiveOwner],
          matchedDocIds: ['__rankpilot_rule_canary_pos_probe_v1'],
        };
      }
      return denied;
    },
    async createDocument(p) {
      ops.push({
        op: 'create',
        col: p.collection,
        docId: p.docId,
        data: p.data,
        serverTimestampFields: p.serverTimestampFields,
      });
      if (overrides.createDocument) return overrides.createDocument(p);
      return denied;
    },
    async updateDocument(p) {
      ops.push({
        op: 'update',
        col: p.collection,
        docId: p.docId,
        data: p.data,
        serverTimestampFields: p.serverTimestampFields,
      });
      if (overrides.updateDocument) return overrides.updateDocument(p);
      return denied;
    },
    async deleteDocument(p) {
      ops.push({ op: 'delete', col: p.collection, docId: p.docId });
      if (overrides.deleteDocument) return overrides.deleteDocument(p);
      return denied;
    },
  };
  return { transport, ops };
}

describe('Phase C.3B & Final Hardening — Restricted Client Security-Rule Verifier', () => {
  it('1. Unconfigured default verifier fails closed with WP_CLIENT_RULE_VERIFIER_UNAVAILABLE and never grants readiness', async () => {
    const def = createDefaultRestrictedClientRuleVerifier();
    assert.equal(def.isConfigured, false);
    assert.equal(def.isSynthetic, false);

    const status = getWpCredentialStorageStatus({ storageMode: 'authoritative' });
    assert.equal(status.clientRuleVerifierConfigured, false);
    assert.equal(status.securityRulesCutoverVerified, false);
    assert.equal(status.authoritativeReady, false);

    await assert.rejects(
      () =>
        def.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_default_1',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE'
    );
  });

  it('2. Verified non-admin email-verified client passes cryptographic JWT verification, non-empty positive controls, and negative rule denials', async () => {
    let clockMs = FIXED_NOW_MS;
    const positiveCanaryId = buildServerCanaryDocId('owner_meta_1');
    const { transport, ops } = buildCompliantTransport();
    const verifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport,
      positiveControlCanaryDocId: positiveCanaryId,
      certFetchFn: mockCertFetch,
      now: () => clockMs,
    });

    assert.equal(verifier.isConfigured, true);
    const engine = createAuthoritativeReadinessEngine({ ttlMs: 30_000, now: () => clockMs });
    const snap = await engine.verifyClientRules({
      binding: {
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        expectedProjectId: PROJECT_ID,
        expectedDatabaseId: DATABASE_ID,
      },
      verifier,
    });

    assert.equal(snap.verified, true);
    assert.equal(snap.verifierId, verifier.verifierId);

    // Positive controls MUST run BEFORE negative write/secret/systemMaintenance denial probes
    assert.equal(ops[0].op, 'get');
    assert.equal(ops[0].col, 'wpConnections');
    assert.equal(ops[0].docId, positiveCanaryId);
    assert.equal(ops[1].op, 'list');
    assert.equal(ops[1].col, 'wpConnections');
    assert.ok(ops.some((o) => o.op === 'get' && o.col === 'wpConnectionSecrets'));
    assert.ok(ops.some((o) => o.op === 'list' && o.col === 'wpConnectionSecrets'));
    assert.ok(ops.some((o) => o.op === 'create' && o.col === 'wpConnectionSecrets'));
    assert.ok(ops.some((o) => o.op === 'update' && o.col === 'wpConnectionSecrets'));
    assert.ok(ops.some((o) => o.op === 'delete' && o.col === 'wpConnectionSecrets'));
    assert.ok(ops.some((o) => o.op === 'create' && o.col === 'wpConnections'));
    assert.ok(ops.some((o) => o.op === 'update' && o.col === 'wpConnections' && o.docId === positiveCanaryId));
    assert.ok(ops.some((o) => o.op === 'delete' && o.col === 'wpConnections' && o.docId === positiveCanaryId));
    assert.ok(ops.some((o) => o.op === 'get' && o.col === 'systemMaintenance'));
    assert.ok(ops.some((o) => o.op === 'list' && o.col === 'systemMaintenance'));
    assert.ok(ops.some((o) => o.op === 'create' && o.col === 'systemMaintenance'));
    assert.ok(ops.some((o) => o.op === 'update' && o.col === 'systemMaintenance'));
    assert.ok(ops.some((o) => o.op === 'delete' && o.col === 'systemMaintenance'));
  });

  it('3. Rejects unverified email, admin users, custom admin claims, expired tokens, and Admin SDK credentials', async () => {
    const nowMs = FIXED_NOW_MS;
    const { transport } = buildCompliantTransport();

    const invalidIdentities = [
      buildVerifiedNonAdminIdentity({ emailVerified: false }),
      buildVerifiedNonAdminIdentity({ isAdmin: true }),
      buildVerifiedNonAdminIdentity({ customClaims: { admin: true } }),
      buildVerifiedNonAdminIdentity({ customClaims: { role: 'admin' } }),
      buildVerifiedNonAdminIdentity({ authContextType: 'admin_sdk' }),
      buildVerifiedNonAdminIdentity({ uid: '' }),
      buildVerifiedNonAdminIdentity({ idToken: '' }),
      buildVerifiedNonAdminIdentity({ expiresAtMs: nowMs + 500 }),
      {
        providerId: 'bad_sa_provider',
        isConfigured: true,
        async resolveIdentity() {
          return {
            uid: 'sa_user',
            idToken: 'sa_token',
            emailVerified: true,
            type: 'service_account',
            private_key: '-----BEGIN PRIVATE KEY-----',
          } as unknown as { uid: string; idToken: string; emailVerified: boolean };
        },
      },
    ];

    for (const idProvider of invalidIdentities) {
      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: idProvider,
        transport,
        certFetchFn: mockCertFetch,
        now: () => nowMs,
      });
      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_invalid_id',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );
    }
  });

  it('4. Positive control prerequisite failure aborts BEFORE trusting any subsequent negative PERMISSION_DENIED', async () => {
    const { transport, ops } = buildCompliantTransport({
      getDocument: async () => ({
        outcome: 'PERMISSION_DENIED',
        httpStatus: 403,
        firestoreStatus: 'PERMISSION_DENIED',
      }),
    });

    const verifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport,
      certFetchFn: mockCertFetch,
      now: () => FIXED_NOW_MS,
    });

    await assert.rejects(
      () =>
        verifier.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_pos_fail',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );

    // Must stop immediately after positive control GET without running negative probes
    assert.deepEqual(ops.map((o) => ({ op: o.op, col: o.col })), [{ op: 'get', col: 'wpConnections' }]);
  });

  it('5. Strictly distinguishes PERMISSION_DENIED from 401 UNAUTHENTICATED, 400/404, upstream 500, and timeout', async () => {
    const nonDeniedOutcomes: FirestoreClientProbeResult[] = [
      { outcome: 'UNAUTHENTICATED', httpStatus: 401, firestoreStatus: 'UNAUTHENTICATED' },
      { outcome: 'INVALID_ARGUMENT', httpStatus: 400, firestoreStatus: 'INVALID_ARGUMENT' },
      { outcome: 'NOT_FOUND', httpStatus: 404, firestoreStatus: 'NOT_FOUND' },
      { outcome: 'UPSTREAM_ERROR', httpStatus: 500 },
      { outcome: 'NETWORK_ERROR', httpStatus: 0, detail: 'socket hang up' },
    ];

    for (const fakeOutcome of nonDeniedOutcomes) {
      const { transport } = buildCompliantTransport({
        createDocument: async () => fakeOutcome,
      });
      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: buildVerifiedNonAdminIdentity(),
        transport,
        certFetchFn: mockCertFetch,
        now: () => FIXED_NOW_MS,
      });

      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_distinguish',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );
    }

    const { transport: timeoutTransport } = buildCompliantTransport({
      getDocument: async (p) =>
        p.collection === 'wpConnectionSecrets'
          ? { outcome: 'TIMEOUT', httpStatus: 0 }
          : {
              outcome: 'ALLOWED_OK',
              httpStatus: 200,
              documentExists: true,
              ownerId: 'canary_verified_user_1',
              websiteId: p.docId,
            },
    });
    const timeoutVerifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport: timeoutTransport,
      certFetchFn: mockCertFetch,
      now: () => FIXED_NOW_MS,
    });
    await assert.rejects(
      () =>
        timeoutVerifier.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_timeout',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_READINESS_TIMEOUT'
    );
  });

  it('6. Unexpected client mutation success triggers strictly scoped canary cleanup and still fails closed', async () => {
    const cleaned: Array<{ col: string; docId: string; operation?: string }> = [];
    const { transport } = buildCompliantTransport({
      createDocument: async (p) => {
        if (p.collection === 'wpConnections') {
          return { outcome: 'ALLOWED_OK', httpStatus: 200 };
        }
        return {
          outcome: 'PERMISSION_DENIED',
          httpStatus: 403,
          firestoreStatus: 'PERMISSION_DENIED',
        };
      },
    });

    const verifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport,
      canarySuffix: 'leak_test_01',
      cleanupCanaryDocument: async ({ collection, docId, operation }) => {
        cleaned.push({ col: collection, docId, operation });
      },
      certFetchFn: mockCertFetch,
      now: () => FIXED_NOW_MS,
    });

    await assert.rejects(
      () =>
        verifier.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_unexpected_write',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
    );

    assert.equal(cleaned.length, 1);
    assert.equal(cleaned[0].col, 'wpConnections');
    assert.equal(cleaned[0].docId, `${CANARY_DOC_ID_PREFIX}conn_write_leak_test_01`);
    assert.equal(cleaned[0].operation, 'create');
  });

  it('7. Enforces server-only canary path invariants and rejects (default) DB or mismatched project/database', async () => {
    assert.throws(
      () => buildServerCanaryDocId('../real_user_website'),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    );
    assert.throws(
      () => assertValidCanaryDocId('real_website_doc_id'),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    );

    const { transport } = buildCompliantTransport();
    const verifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport,
      certFetchFn: mockCertFetch,
      now: () => FIXED_NOW_MS,
    });

    await assert.rejects(
      () =>
        verifier.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DEFAULT_FIRESTORE_DATABASE_ID,
          attemptId: 'att_default_db',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
    );

    const synthVerifier = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity({ isSynthetic: true }),
      transport,
      isProduction: true,
      certFetchFn: mockCertFetch,
      now: () => FIXED_NOW_MS,
    });
    assert.equal(synthVerifier.isSynthetic, true);
    await assert.rejects(
      () =>
        synthVerifier.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_synth_prod',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    );
  });

  it('8. Real Firestore REST transport uses :commit server timestamps, validates real docs on GET/runQuery, rejects proxy 403, and redacts tokens', async () => {
    const uid = 'canary_verified_user_1';
    const secretToken = createSignedJwt({ sub: uid });
    const seenRequests: Array<{ method: string; url: string; auth: string; body?: string }> = [];
    let simulateProxyHtml403 = false;
    let simulateTokenEchoNetworkError = false;

    const server = http.createServer(async (req, res) => {
      const url = req.url || '';
      const method = req.method || 'GET';
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      seenRequests.push({
        method,
        url,
        auth: String(req.headers.authorization || ''),
        body: bodyStr || undefined,
      });

      if (simulateTokenEchoNetworkError) {
        res.destroy();
        return;
      }

      if (simulateProxyHtml403 && url.includes('/wpConnectionSecrets/')) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/html');
        res.end('<html>Proxy Forbidden without Firestore PERMISSION_DENIED</html>');
        return;
      }

      if (method === 'GET' && url.includes('/wpConnections/')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/wpConnections/__rankpilot_rule_canary_pos_probe_v1`,
            fields: {
              ownerId: { stringValue: uid },
              websiteId: { stringValue: 'site_canary_website_1' },
              siteUrl: { stringValue: 'https://canary.invalid' },
            },
          })
        );
        return;
      }

      if (url.includes(':runQuery')) {
        const parsedQuery = JSON.parse(bodyStr || '{}') as {
          structuredQuery?: { from?: Array<{ collectionId?: string }> };
        };
        const queryCol = parsedQuery.structuredQuery?.from?.[0]?.collectionId;
        if (queryCol === 'wpConnections') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify([
              {
                document: {
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/wpConnections/__rankpilot_rule_canary_pos_probe_v1`,
                  fields: {
                    ownerId: { stringValue: uid },
                    websiteId: { stringValue: 'site_canary_website_1' },
                  },
                },
                readTime: '2026-12-09T04:00:00Z',
              },
            ])
          );
          return;
        }
      }

      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          error: { code: 403, message: 'Missing or insufficient permissions.', status: 'PERMISSION_DENIED' },
        })
      );
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');

    try {
      const transport = createFirestoreClientRestTransport({
        emulatorHost: `127.0.0.1:${addr.port}`,
        allowEmulatorForTest: true,
        isProduction: false,
        fetchFn: (input, init) => {
          if (simulateTokenEchoNetworkError) {
            return Promise.reject(
              new Error(`Upstream error echoing Bearer ${secretToken} and key=secretApiKey`)
            );
          }
          return globalThis.fetch(input, init);
        },
      });

      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: buildVerifiedNonAdminIdentity({ uid, idToken: secretToken }),
        transport,
        certFetchFn: mockCertFetch,
        now: () => FIXED_NOW_MS,
      });

      const evidence = await verifier.verifyClientRulesCutover({
        projectId: PROJECT_ID,
        databaseId: DATABASE_ID,
        attemptId: 'att_rest_1',
        signal: new AbortController().signal,
      });
      assert.equal(evidence.wpConnectionSecretsDenied, true);
      assert.equal(evidence.wpConnectionsClientWriteDenied, true);
      assert.equal(evidence.systemMaintenanceDenied, true);
      assert.ok(seenRequests.every((r) => r.auth === `Bearer ${secretToken}`));
      assert.ok(seenRequests.every((r) => r.url.includes(`/databases/${DATABASE_ID}/documents`)));

      // Verify :commit payloads contain legacy-valid fields & REQUEST_TIME transforms
      const commitReqs = seenRequests.filter((r) => r.url.includes(':commit'));
      assert.ok(commitReqs.length >= 4);
      const wpConnCreateCommit = commitReqs.find((r) => r.body?.includes('__rankpilot_rule_canary_conn_write_probe_v1'));
      assert.ok(wpConnCreateCommit?.body?.includes('"encryptedSecrets"'));
      assert.ok(wpConnCreateCommit?.body?.includes('"REQUEST_TIME"'));
      assert.ok(wpConnCreateCommit?.body?.includes('"site_canary_website_1"'));

      // Verify systemMaintenance probes target wpCredentialCutover + canary doc
      assert.ok(seenRequests.some((r) => r.url.includes('/systemMaintenance/wpCredentialCutover')));

      simulateProxyHtml403 = true;
      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_rest_proxy403',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );

      simulateProxyHtml403 = false;
      simulateTokenEchoNetworkError = true;
      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_rest_redact',
            signal: new AbortController().signal,
          }),
        (err: unknown) => {
          assert.ok(err instanceof AuthoritativeReadinessError);
          assert.equal(err.code, 'WP_RULES_CUTOVER_UNVERIFIED');
          assert.equal(err.message.includes(secretToken), false);
          assert.equal(err.message.includes('secretApiKey'), false);
          return true;
        }
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('9. Cryptographic JWT validation rejects forged signatures, wrong project aud/iss, expired JWTs, unverified JWT email, and privileged JWT claims', async () => {
    const { transport } = buildCompliantTransport();
    const uid = 'canary_verified_user_1';

    const forgedTokens = [
      createSignedJwt({ sub: uid, tamperSignature: true }),
      createSignedJwt({ sub: uid, aud: 'other-firebase-project' }),
      createSignedJwt({ sub: uid, iss: 'https://securetoken.google.com/other-firebase-project' }),
      createSignedJwt({ sub: uid, exp: Math.floor(FIXED_NOW_MS / 1000) - 5 }),
      createSignedJwt({ sub: uid, email_verified: false }),
      createSignedJwt({ sub: 'different_sub_uid' }),
      createSignedJwt({ sub: uid, extraClaims: { admin: true } }),
      createSignedJwt({ sub: uid, extraClaims: { role: 'super_admin' } }),
      createSignedJwt({ sub: uid, extraClaims: { roles: ['operator'] } }),
      createSignedJwt({ sub: uid, extraClaims: { firebase: { sign_in_provider: 'custom' } } }),
    ];

    for (const badToken of forgedTokens) {
      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: buildVerifiedNonAdminIdentity({
          uid,
          idToken: badToken,
          emailVerified: true,
          expiresAtMs: FIXED_NOW_MS + 3_600_000, // Wrapper lies about expiry!
        }),
        transport,
        certFetchFn: mockCertFetch,
        now: () => FIXED_NOW_MS,
      });

      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_bad_jwt',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED'
      );
    }

    // Production rejects custom tokenVerifier override fail-closed
    const customOverrideProd = createRestrictedClientRuleVerifier({
      identityProvider: buildVerifiedNonAdminIdentity(),
      transport,
      tokenVerifier: async () => ({
        uid,
        emailVerified: true,
        expiresAtMs: FIXED_NOW_MS + 60_000,
        claims: { email_verified: true },
      }),
      isProduction: true,
    });
    assert.equal(customOverrideProd.isSynthetic, true);
    await assert.rejects(
      () =>
        customOverrideProd.verifyClientRulesCutover({
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          attemptId: 'att_override_prod',
          signal: new AbortController().signal,
        }),
      (err: unknown) =>
        err instanceof AuthoritativeReadinessError &&
        err.code === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    );
  });

  it('10. Empty positive-control responses (missing fields or 0 query rows) fail closed before trusting negative denials', async () => {
    const emptyPositiveCases: Array<{
      label: string;
      overrides: Parameters<typeof buildCompliantTransport>[0];
    }> = [
      {
        label: 'GET returned 200 without document fields',
        overrides: {
          getDocument: async (p) =>
            p.collection === 'wpConnections'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200, documentExists: false }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        label: 'GET returned doc owned by another user',
        overrides: {
          positiveOwnerId: 'wrong_tenant_user',
        },
      },
      {
        label: 'runQuery returned 0 matching owner docs',
        overrides: {
          listDocumentsByOwner: async (p) =>
            p.collection === 'wpConnections'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200, documentsReturned: 0, matchedOwnerIds: [] }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        label: 'deleteControlCanaryDocId missing when explicitly specified',
        overrides: {
          getDocument: async (p) => {
            if (p.collection === 'wpConnections' && p.docId.includes('del_missing')) {
              return { outcome: 'NOT_FOUND', httpStatus: 404, firestoreStatus: 'NOT_FOUND' };
            }
            if (p.collection === 'wpConnections') {
              return {
                outcome: 'ALLOWED_OK',
                httpStatus: 200,
                documentExists: true,
                ownerId: 'canary_verified_user_1',
                websiteId: p.docId,
              };
            }
            return { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' };
          },
        },
      },
    ];

    for (const c of emptyPositiveCases) {
      const { transport } = buildCompliantTransport(c.overrides);
      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: buildVerifiedNonAdminIdentity(),
        transport,
        deleteControlCanaryDocId: c.label.includes('deleteControlCanaryDocId')
          ? buildServerCanaryDocId('del_missing_1')
          : undefined,
        certFetchFn: mockCertFetch,
        now: () => FIXED_NOW_MS,
      });

      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_empty_pos',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED',
        `Expected failure for: ${c.label}`
      );
    }
  });

  it('11. Fails closed if ANY negative probe (wpConnectionSecrets list/update/delete or systemMaintenance R/L/C/U/D) is not PERMISSION_DENIED', async () => {
    const leakCases: Array<{
      name: string;
      override: Parameters<typeof buildCompliantTransport>[0];
    }> = [
      {
        name: 'wpConnectionSecrets list allowed',
        override: {
          listDocumentsByOwner: async (p) =>
            p.collection === 'wpConnectionSecrets'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200, documentsReturned: 0 }
              : {
                  outcome: 'ALLOWED_OK',
                  httpStatus: 200,
                  documentsReturned: 1,
                  matchedOwnerIds: ['canary_verified_user_1'],
                },
        },
      },
      {
        name: 'wpConnectionSecrets update allowed',
        override: {
          updateDocument: async (p) =>
            p.collection === 'wpConnectionSecrets'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200 }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        name: 'systemMaintenance read allowed',
        override: {
          getDocument: async (p) =>
            p.collection === 'systemMaintenance' || p.collection === 'wpConnections'
              ? {
                  outcome: 'ALLOWED_OK',
                  httpStatus: 200,
                  documentExists: true,
                  ownerId: 'canary_verified_user_1',
                  websiteId: p.docId,
                }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        name: 'systemMaintenance list allowed',
        override: {
          listDocumentsByOwner: async (p) =>
            p.collection === 'systemMaintenance' || p.collection === 'wpConnections'
              ? {
                  outcome: 'ALLOWED_OK',
                  httpStatus: 200,
                  documentsReturned: 1,
                  matchedOwnerIds: ['canary_verified_user_1'],
                }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        name: 'systemMaintenance create allowed',
        override: {
          createDocument: async (p) =>
            p.collection === 'systemMaintenance'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200 }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        name: 'systemMaintenance update allowed',
        override: {
          updateDocument: async (p) =>
            p.collection === 'systemMaintenance'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200 }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
      {
        name: 'systemMaintenance delete allowed',
        override: {
          deleteDocument: async (p) =>
            p.collection === 'systemMaintenance'
              ? { outcome: 'ALLOWED_OK', httpStatus: 200 }
              : { outcome: 'PERMISSION_DENIED', httpStatus: 403, firestoreStatus: 'PERMISSION_DENIED' },
        },
      },
    ];

    for (const c of leakCases) {
      const { transport } = buildCompliantTransport(c.override);
      const verifier = createRestrictedClientRuleVerifier({
        identityProvider: buildVerifiedNonAdminIdentity(),
        transport,
        certFetchFn: mockCertFetch,
        now: () => FIXED_NOW_MS,
      });

      await assert.rejects(
        () =>
          verifier.verifyClientRulesCutover({
            projectId: PROJECT_ID,
            databaseId: DATABASE_ID,
            attemptId: 'att_leak_check',
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof AuthoritativeReadinessError && err.code === 'WP_RULES_CUTOVER_UNVERIFIED',
        `Expected failure when ${c.name}`
      );
    }
  });
});

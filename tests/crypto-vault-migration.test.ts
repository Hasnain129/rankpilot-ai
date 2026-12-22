// Permanent regression test suite for Phase B: Versioned Vault Encryption,
// Strict Key Validation, Fail-Closed Error Handling, Ownership Checks, and OCC.
// Uses synthetic keys, secrets, and mock Firestore/WordPress harnesses only.
// Run with: npx tsx --test tests/crypto-vault-migration.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  VaultError,
  decryptSecrets,
  decryptSecretsWithMeta,
  encryptSecrets,
  encryptSecretsV1,
  encryptSecretsV2,
  getCiphertextVersion,
  hasDedicatedEncryptionKey,
  isVaultConfigurationValid,
  migrateVaultCiphertextV1ToV2,
  parseStrictDedicatedKey,
  type VaultAadContext,
} from '../server/cryptoVault.ts';
import {
  FirestoreRestError,
  fsCreateDoc,
  fsDeleteDoc,
  fsGetDocWithMeta,
  fsUpdateDoc,
  getFirebaseConfig,
  isFirestoreConcurrencyMetadataError,
  isFirestoreConflictError,
  isValidFirestoreTimestamp,
} from '../server/firebaseAuth.ts';
import { createApp, type WpApplyDeps } from '../server/app.ts';
import type { WpSecrets } from '../server/wordpress.ts';

const FIREBASE_CFG = getFirebaseConfig();
const PROJECT_ID = FIREBASE_CFG.projectId;
const DATABASE_ID = FIREBASE_CFG.firestoreDatabaseId;

const testCertRegistry: Record<string, string> = {};

function createTestAuthFixture(projectId: string, uid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = `vault-kid-${crypto.randomUUID().slice(0, 8)}`;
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

function makeSyntheticBase64Key(): string {
  return crypto.randomBytes(32).toString('base64');
}

function makeLegacyV1CiphertextRaw(
  secrets: Record<string, string>,
  secretMaterial: string
): string {
  const key = crypto.scryptSync(secretMaterial, 'rankpilot-vault-salt-v1', 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(secrets), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function makeAadContext(overrides: Partial<VaultAadContext> = {}): VaultAadContext {
  return {
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    collection: 'wpConnections',
    documentId: 'site-1',
    ownerId: 'owner-1',
    ...overrides,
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
after(() => {
  globalThis.fetch = origFetch;
});

function installCertFetchMock(extraHandler?: typeof fetch) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.startsWith('https://www.googleapis.com/robot/v1/metadata/x509/')) {
      return new Response(JSON.stringify(testCertRegistry), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
      });
    }
    if (isLocalLoopbackUrl(urlStr)) {
      return origFetch(input, init);
    }
    if (extraHandler) {
      return extraHandler(input, init);
    }
    throw new Error(`Unexpected external fetch in unit test: ${urlStr}`);
  }) as typeof fetch;
}

interface StoredMockDoc {
  data: Record<string, unknown>;
  updateTime: string;
}

function createOccWpHarness(options: {
  initialWebsiteOwner?: string;
  initialConn?: {
    ownerId?: string;
    websiteId?: string;
    siteUrl?: string;
    encryptedSecrets?: string;
    seoPlugin?: 'rank_math' | 'yoast' | 'none';
    updateTime?: string;
  } | null;
  initialOptimization?: {
    id: string;
    ownerId: string;
    websiteId: string;
    status: string;
    remoteId?: number;
    entityType?: 'product' | 'page' | 'post' | 'category' | 'url';
  };
} = {}) {
  let seq = 0;
  const nextTs = () => {
    const s = seq++;
    const min = String(Math.floor(s / 60) % 60).padStart(2, '0');
    const sec = String(s % 60).padStart(2, '0');
    return `2026-12-03T12:${min}:${sec}.000000Z`;
  };

  const websites = new Map<string, StoredMockDoc>();
  const wpConnections = new Map<string, StoredMockDoc>();
  const wpEntities = new Map<string, StoredMockDoc>();
  const seoOptimizations = new Map<string, StoredMockDoc>();
  const syncLogs: Array<Record<string, unknown>> = [];

  websites.set('site-1', {
    data: {
      id: 'site-1',
      ownerId: options.initialWebsiteOwner ?? 'owner-1',
      url: 'https://synthetic-store.example.com',
    },
    updateTime: nextTs(),
  });

  if (options.initialConn !== null) {
    wpConnections.set('site-1', {
      data: {
        id: 'site-1',
        ownerId: options.initialConn?.ownerId ?? 'owner-1',
        websiteId: options.initialConn?.websiteId ?? 'site-1',
        siteUrl: options.initialConn?.siteUrl ?? 'https://synthetic-store.example.com',
        encryptedSecrets: options.initialConn?.encryptedSecrets ?? '',
        seoPlugin: options.initialConn?.seoPlugin ?? 'rank_math',
        status: 'connected',
      },
      updateTime: options.initialConn?.updateTime ?? nextTs(),
    });
  }

  if (options.initialOptimization) {
    seoOptimizations.set(options.initialOptimization.id, {
      data: {
        id: options.initialOptimization.id,
        ownerId: options.initialOptimization.ownerId,
        websiteId: options.initialOptimization.websiteId,
        remoteId: options.initialOptimization.remoteId ?? 777,
        entityType: options.initialOptimization.entityType ?? 'product',
        targetUrl: 'https://synthetic-store.example.com/product/sample/',
        status: options.initialOptimization.status,
        approvalRevision: 1,
        fieldApprovals: { seoTitle: 'approved' },
        originalSnapshot: { seoTitle: 'Old' },
        optimizedDraft: { seoTitle: 'New' },
        appliedFields: ['seoTitle'],
        appliedSnapshot: { seoTitle: 'Old' },
      },
      updateTime: nextTs(),
    });
  }

  const getStore = (col: string) => {
    switch (col) {
      case 'websites':
        return websites;
      case 'wpConnections':
        return wpConnections;
      case 'wpEntities':
        return wpEntities;
      case 'seoOptimizations':
        return seoOptimizations;
      default:
        throw new Error(`Unsupported mock collection: ${col}`);
    }
  };

  let verifyCalls = 0;
  let importCalls = 0;
  let fetchRemoteCalls = 0;
  let pushCalls = 0;
  let beforeUpdateHook: (() => void) | null = null;
  let beforeDeleteHook: (() => void) | null = null;

  const deps: WpApplyDeps = {
    getFirebaseConfig: () => FIREBASE_CFG,
    fsGetDoc: async <T>(_token: string, col: string, docId: string) => {
      const entry = getStore(col).get(docId);
      return entry ? ({ ...entry.data } as T & { id: string }) : null;
    },
    fsGetDocWithMeta: async <T>(_token: string, col: string, docId: string) => {
      const entry = getStore(col).get(docId);
      return entry
        ? {
            data: { ...entry.data } as T & { id: string },
            updateTime: entry.updateTime,
          }
        : null;
    },
    fsCreateDoc: async (_token, col, docId, fieldsObj) => {
      const store = getStore(col);
      if (store.has(docId)) {
        throw new FirestoreRestError('Document already exists', 409, 'ALREADY_EXISTS');
      }
      store.set(docId, {
        data: { id: docId, ...fieldsObj },
        updateTime: nextTs(),
      });
    },
    fsUpdateDoc: async (_token, col, docId, fieldsObj, setUpdatedAtOrOptions) => {
      if (beforeUpdateHook) {
        const fn = beforeUpdateHook;
        beforeUpdateHook = null;
        fn();
      }
      const store = getStore(col);
      const existing = store.get(docId);
      if (!existing) {
        throw new FirestoreRestError('Not found', 404, 'NOT_FOUND');
      }
      const expectedUpdateTime =
        typeof setUpdatedAtOrOptions === 'object' && setUpdatedAtOrOptions !== null
          ? setUpdatedAtOrOptions.expectedUpdateTime?.trim()
          : undefined;
      if (expectedUpdateTime && expectedUpdateTime !== existing.updateTime) {
        throw new FirestoreRestError(
          'Document updateTime precondition failed',
          400,
          'FAILED_PRECONDITION'
        );
      }
      store.set(docId, {
        data: { ...existing.data, ...fieldsObj },
        updateTime: nextTs(),
      });
    },
    fsDeleteDoc: async (_token, col, docId, options) => {
      if (beforeDeleteHook) {
        const fn = beforeDeleteHook;
        beforeDeleteHook = null;
        fn();
      }
      const store = getStore(col);
      const existing = store.get(docId);
      if (!existing) {
        if (options?.expectedUpdateTime) {
          throw new FirestoreRestError('Not found', 404, 'NOT_FOUND');
        }
        return;
      }
      if (
        options?.expectedUpdateTime &&
        options.expectedUpdateTime !== existing.updateTime
      ) {
        throw new FirestoreRestError(
          'Document delete updateTime precondition failed',
          400,
          'FAILED_PRECONDITION'
        );
      }
      store.delete(docId);
    },
    fsWriteSyncLog: async (_auth, input) => {
      syncLogs.push({ ...input });
    },
    verifyWordPressConnection: async ({ siteUrl, secrets }) => {
      verifyCalls++;
      return {
        normalizedSiteUrl: siteUrl.replace(/\/+$/, ''),
        seoPlugin: 'rank_math',
        wpVerified: Boolean(secrets.wpUsername && secrets.wpAppPassword),
        wcVerified: Boolean(secrets.wcConsumerKey && secrets.wcConsumerSecret),
        message: 'Verified WordPress REST connection (synthetic test).',
      };
    },
    importWordPressCatalog: async () => {
      importCalls++;
      return {
        entities: [
          {
            remoteId: 101,
            entityType: 'product',
            title: 'Synthetic Test Product',
            slug: 'synthetic-test-product',
            url: 'https://synthetic-store.example.com/product/synthetic-test-product/',
            status: 'publish',
            description: '<p>Synthetic product copy</p>',
            shortDescription: '<p>Short copy</p>',
            seoTitle: 'Synthetic Test Product SEO Title',
            seoDescription: 'Synthetic meta description',
            focusKeyword: 'synthetic product',
            seoPlugin: 'rank_math',
            imagesCount: 1,
            missingAltCount: 0,
          },
        ],
        warnings: [],
      };
    },
    fetchRemoteEntitySnapshot: async () => {
      fetchRemoteCalls++;
      return {
        remoteId: 777,
        entityType: 'product',
        url: 'https://synthetic-store.example.com/product/sample/',
        values: {
          title: '',
          seoTitle: 'Old',
          seoDescription: '',
          shortDescription: '',
          description: '',
          focusKeyword: '',
        },
        known: {
          title: false,
          seoTitle: true,
          seoDescription: false,
          shortDescription: false,
          description: false,
          focusKeyword: false,
        },
      };
    },
    pushChangeToWordPress: async ({ draft }) => {
      pushCalls++;
      const updatedKeys = Object.keys(draft) as Array<keyof typeof draft>;
      return {
        updated: updatedKeys.length > 0,
        detail: `Updated ${updatedKeys.join(', ')}`,
        updatedKeys,
      };
    },
  };

  return {
    deps,
    wpConnections,
    websites,
    wpEntities,
    seoOptimizations,
    syncLogs,
    getCounts: () => ({ verifyCalls, importCalls, fetchRemoteCalls, pushCalls }),
    setBeforeUpdateHook: (fn: () => void) => {
      beforeUpdateHook = fn;
    },
    setBeforeDeleteHook: (fn: () => void) => {
      beforeDeleteHook = fn;
    },
  };
}

describe('Phase B — Versioned Vault Encryption & Credential Migration', () => {
  it('1. Decrypts legacy v1 ciphertext generated with raw untrimmed GEMINI_API_KEY and static salt', () => {
    const rawGeminiKey = '  AIzaSyntheticUntrimmedKey-001 \n';
    const secrets = {
      wpUsername: 'wp_admin_synth',
      wpAppPassword: 'app-pass-synth-1234',
      wcConsumerKey: 'ck_synth_123',
      wcConsumerSecret: 'cs_synth_456',
    };
    const legacyV1 = makeLegacyV1CiphertextRaw(
      secrets,
      `${rawGeminiKey}:rankpilot-aes256:${PROJECT_ID}`
    );

    const decrypted = decryptSecretsWithMeta<WpSecrets>(legacyV1, makeAadContext(), {
      geminiKey: rawGeminiKey,
      projectId: PROJECT_ID,
      isProduction: true,
    });

    assert.equal(decrypted.version, 'v1');
    assert.equal(decrypted.matchedSource, 'gemini_v1');
    assert.deepEqual(decrypted.secrets, secrets);
  });

  it('2. Decrypts legacy v1 ciphertext after GEMINI_API_KEY rotation using LEGACY_VAULT_GEMINI_KEY', () => {
    const oldGeminiKey = 'AIzaSyntheticOldKey-Rotate \t';
    const newGeminiKey = 'AIzaSyntheticNewRotatedKey-002';
    const secrets = { wpUsername: 'u1', wpAppPassword: 'p1' };
    const legacyV1 = makeLegacyV1CiphertextRaw(
      secrets,
      `${oldGeminiKey}:rankpilot-aes256:${PROJECT_ID}`
    );

    const decrypted = decryptSecretsWithMeta<WpSecrets>(legacyV1, makeAadContext(), {
      geminiKey: newGeminiKey,
      legacyGeminiKey: oldGeminiKey,
      projectId: PROJECT_ID,
      isProduction: true,
    });

    assert.equal(decrypted.version, 'v1');
    assert.equal(decrypted.matchedSource, 'legacy_gemini_v1');
    assert.deepEqual(decrypted.secrets, secrets);
  });

  it('3. Decrypts legacy v1 ciphertext created directly with historical dedicated key and rotated LEGACY_CREDENTIALS_ENCRYPTION_KEY', () => {
    const legacyDedicated = makeSyntheticBase64Key();
    const activeDedicated = makeSyntheticBase64Key();
    const secrets = { wpUsername: 'u-ded', wpAppPassword: 'p-ded' };

    const v1WithCurrentDed = makeLegacyV1CiphertextRaw(secrets, activeDedicated);
    const v1WithOldDed = makeLegacyV1CiphertextRaw(secrets, legacyDedicated);

    const decCurrent = decryptSecretsWithMeta<WpSecrets>(v1WithCurrentDed, makeAadContext(), {
      dedicatedKey: activeDedicated,
      projectId: PROJECT_ID,
      isProduction: true,
    });
    assert.equal(decCurrent.matchedSource, 'dedicated_v1');
    assert.deepEqual(decCurrent.secrets, secrets);

    const decOld = decryptSecretsWithMeta<WpSecrets>(v1WithOldDed, makeAadContext(), {
      dedicatedKey: activeDedicated,
      legacyDedicatedKey: legacyDedicated,
      projectId: PROJECT_ID,
      isProduction: true,
    });
    assert.equal(decOld.matchedSource, 'legacy_dedicated_v1');
    assert.deepEqual(decOld.secrets, secrets);
  });

  it('4. Decrypts v2 ciphertext encrypted under LEGACY_CREDENTIALS_ENCRYPTION_KEY after key rotation', () => {
    const oldDedicated = makeSyntheticBase64Key();
    const newDedicated = makeSyntheticBase64Key();
    const ctx = makeAadContext();
    const secrets = { wpUsername: 'rot-user', wpAppPassword: 'rot-password' };

    const oldV2 = encryptSecretsV2(secrets, ctx, { dedicatedKey: oldDedicated });
    const dec = decryptSecretsWithMeta<WpSecrets>(oldV2, ctx, {
      dedicatedKey: newDedicated,
      legacyDedicatedKey: oldDedicated,
      isProduction: true,
    });

    assert.equal(dec.version, 'v2');
    assert.equal(dec.matchedSource, 'legacy_dedicated_v2');
    assert.deepEqual(dec.secrets, secrets);
  });

  it('5. Strictly rejects malformed CREDENTIALS_ENCRYPTION_KEY without falling back to GEMINI_API_KEY or dev key', () => {
    const badKeys = [
      'too-short',
      ` ${makeSyntheticBase64Key()}`,
      `${makeSyntheticBase64Key()}\n`,
      Buffer.alloc(32, 0).toString('base64'),
      'not!valid@base64#string$12345678901234567890=',
      Buffer.from('a'.repeat(31)).toString('base64'),
      '///////////////////////////////////////////+',
    ];

    for (const bad of badKeys) {
      assert.throws(
        () => parseStrictDedicatedKey(bad),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
      );
      assert.equal(hasDedicatedEncryptionKey({ dedicatedKey: bad }), false);
      assert.throws(
        () =>
          encryptSecretsV1(
            { wpUsername: 'x' },
            { dedicatedKey: bad, geminiKey: 'valid-gemini', projectId: PROJECT_ID }
          ),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
      );
      assert.throws(
        () =>
          encryptSecretsV2(
            { wpUsername: 'x' },
            makeAadContext(),
            { dedicatedKey: bad }
          ),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
      );
    }

    assert.equal(
      isVaultConfigurationValid({ dedicatedKey: 'malformed-key', geminiKey: 'g' }),
      false
    );

    // Also verify default process.env check fails closed when CREDENTIALS_ENCRYPTION_KEY is malformed
    const prevEnvKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
    try {
      process.env.CREDENTIALS_ENCRYPTION_KEY = 'malformed-env-key';
      assert.equal(hasDedicatedEncryptionKey(), false);
      assert.equal(isVaultConfigurationValid({ geminiKey: 'valid-gemini' }), false);
    } finally {
      if (prevEnvKey === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY;
      else process.env.CREDENTIALS_ENCRYPTION_KEY = prevEnvKey;
    }
  });

  it('6. Refuses hardcoded dev fallback in production runtime when no valid keys exist', () => {
    const devSecrets = { wpUsername: 'dev', wpAppPassword: 'pw' };
    const devCipher = encryptSecretsV1(devSecrets, {
      dedicatedKey: '',
      legacyDedicatedKey: '',
      legacyGeminiKey: '',
      geminiKey: '',
      projectId: PROJECT_ID,
      isProduction: false,
    });

    assert.throws(
      () =>
        encryptSecretsV1(devSecrets, {
          dedicatedKey: '',
          legacyDedicatedKey: '',
          legacyGeminiKey: '',
          geminiKey: '',
          projectId: PROJECT_ID,
          isProduction: true,
        }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
    );

    assert.throws(
      () =>
        decryptSecrets(devCipher, makeAadContext(), {
          dedicatedKey: '',
          legacyDedicatedKey: '',
          legacyGeminiKey: '',
          geminiKey: '',
          projectId: PROJECT_ID,
          isProduction: true,
        }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
    );
  });

  it('7. Produces valid v2 envelope with 12-byte nonce, 16-byte tag, >=128-bit keyId, and unique ciphertexts', () => {
    const dedicatedKey = makeSyntheticBase64Key();
    const ctx = makeAadContext();
    const secrets = { wpUsername: 'admin', wpAppPassword: 'secret-value' };

    const c1 = encryptSecretsV2(secrets, ctx, { dedicatedKey });
    const c2 = encryptSecretsV2(secrets, ctx, { dedicatedKey });
    assert.notEqual(c1, c2);

    const parts = c1.split(':');
    assert.equal(parts.length, 5);
    assert.equal(parts[0], 'v2');
    assert.match(parts[1], /^[0-9a-f]{32}$/);
    assert.equal(Buffer.from(parts[2], 'base64').length, 12);
    assert.equal(Buffer.from(parts[3], 'base64').length, 16);
    assert.ok(Buffer.from(parts[4], 'base64').length > 0);
    assert.equal(getCiphertextVersion(c1), 'v2');

    const dec = decryptSecretsWithMeta<WpSecrets>(c1, ctx, { dedicatedKey });
    assert.equal(dec.version, 'v2');
    assert.equal(dec.keyId, parts[1]);
    assert.deepEqual(dec.secrets, secrets);
  });

  it('8. Rejects cross-context v2 decryption on any AAD mismatch (projectId, databaseId, collection, documentId, ownerId)', () => {
    const dedicatedKey = makeSyntheticBase64Key();
    const originCtx = makeAadContext();
    const ciphertext = encryptSecretsV2({ wpUsername: 'a', wpAppPassword: 'b' }, originCtx, {
      dedicatedKey,
    });

    const mismatchedContexts: VaultAadContext[] = [
      makeAadContext({ projectId: 'other-project' }),
      makeAadContext({ databaseId: 'other-db' }),
      makeAadContext({ collection: 'websites' }),
      makeAadContext({ documentId: 'site-2' }),
      makeAadContext({ ownerId: 'attacker-uid' }),
    ];

    for (const wrongCtx of mismatchedContexts) {
      assert.throws(
        () => decryptSecrets(ciphertext, wrongCtx, { dedicatedKey }),
        (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPTION_FAILED'
      );
    }

    assert.throws(
      () => decryptSecrets(ciphertext, undefined, { dedicatedKey }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONTEXT'
    );
  });

  it('9. Rejects tampered v2 ciphertext, tampered auth tag, unknown keyId, malformed envelopes, and bad payloads', () => {
    const dedicatedKey = makeSyntheticBase64Key();
    const otherKey = makeSyntheticBase64Key();
    const ctx = makeAadContext();
    const valid = encryptSecretsV2({ wpUsername: 'alice' }, ctx, { dedicatedKey });
    const [v, kid, ivB64, tagB64, ctB64] = valid.split(':');

    const ctBuf = Buffer.from(ctB64, 'base64');
    ctBuf[0] ^= 0xff;
    assert.throws(
      () => decryptSecrets(`${v}:${kid}:${ivB64}:${tagB64}:${ctBuf.toString('base64')}`, ctx, { dedicatedKey }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPTION_FAILED'
    );

    const tagBuf = Buffer.from(tagB64, 'base64');
    tagBuf[tagBuf.length - 1] ^= 0x01;
    assert.throws(
      () => decryptSecrets(`${v}:${kid}:${ivB64}:${tagBuf.toString('base64')}:${ctB64}`, ctx, { dedicatedKey }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPTION_FAILED'
    );

    assert.throws(
      () => decryptSecrets(valid, ctx, { dedicatedKey: otherKey }),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_UNKNOWN_KEY_ID'
    );

    const malformedCases: Array<[string, string]> = [
      ['v3:1234:abcd:efgh:ijkl', 'VAULT_UNKNOWN_VERSION'],
      ['v2:shortkid:abcd:efgh:ijkl', 'VAULT_MALFORMED_CIPHERTEXT'],
      ['v2:aabbccddeeff00112233445566778899:badiv', 'VAULT_MALFORMED_CIPHERTEXT'],
      [`v2:${kid}:${ivB64} :${tagB64}:${ctB64}`, 'VAULT_MALFORMED_CIPHERTEXT'],
      ['v1:bad:part', 'VAULT_MALFORMED_CIPHERTEXT'],
    ];
    for (const [payload, expectedCode] of malformedCases) {
      assert.throws(
        () => decryptSecrets(payload, ctx, { dedicatedKey }),
        (err: unknown) => err instanceof VaultError && err.code === expectedCode
      );
    }

    assert.throws(
      () =>
        encryptSecretsV2(
          JSON.parse('{"__proto__":"evil"}') as Record<string, string>,
          ctx,
          { dedicatedKey }
        ),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_PAYLOAD'
    );

    // Oversized / non-string field validation
    assert.throws(
      () =>
        encryptSecrets(
          { wpUsername: 'x'.repeat(2500) },
          { mode: 'v2', context: ctx, dedicatedKey }
        ),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_PAYLOAD'
    );
  });

  it('10. migrateVaultCiphertextV1ToV2 is idempotent and upgrades v1 -> v2 under AAD context', () => {
    const dedicatedKey = makeSyntheticBase64Key();
    const geminiKey = 'AIzaSyntheticGeminiKey';
    const ctx = makeAadContext();
    const secrets = { wpUsername: 'mig-user', wpAppPassword: 'mig-password' };

    const v1 = encryptSecretsV1(secrets, { geminiKey, projectId: PROJECT_ID });
    assert.equal(getCiphertextVersion(v1), 'v1');

    const firstMig = migrateVaultCiphertextV1ToV2(v1, ctx, {
      dedicatedKey,
      geminiKey,
      projectId: PROJECT_ID,
    });
    assert.equal(firstMig.migrated, true);
    assert.equal(firstMig.previousVersion, 'v1');
    assert.equal(firstMig.version, 'v2');
    assert.equal(getCiphertextVersion(firstMig.encryptedSecrets), 'v2');

    const secondMig = migrateVaultCiphertextV1ToV2(firstMig.encryptedSecrets, ctx, {
      dedicatedKey,
      geminiKey,
      projectId: PROJECT_ID,
    });
    assert.equal(secondMig.migrated, false);
    assert.equal(secondMig.previousVersion, 'v2');
    assert.equal(secondMig.encryptedSecrets, firstMig.encryptedSecrets);

    assert.throws(
      () =>
        migrateVaultCiphertextV1ToV2(
          firstMig.encryptedSecrets,
          makeAadContext({ ownerId: 'other-user' }),
          { dedicatedKey, geminiKey, projectId: PROJECT_ID }
        ),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_DECRYPTION_FAILED'
    );
  });

  it('11. Migration gate Mode A (disabled + no dedicated key): writes v1 and reports safe health booleans', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const harness = createOccWpHarness({ initialConn: null });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: false,
      vaultServerAuthoritativeReady: false,
      vaultRuntimeOptions: {
        dedicatedKey: '',
        geminiKey: 'AIzaSyntheticModeAGemini',
        projectId: PROJECT_ID,
        isProduction: true,
      },
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      const health = (await healthRes.json()) as { capabilities: Record<string, unknown> };
      assert.equal(healthRes.status, 200);
      assert.equal(health.capabilities.dedicatedVaultKey, false);
      assert.equal(health.capabilities.vaultV2WritesEnabled, false);
      assert.equal(health.capabilities.vaultConfigurationValid, true);
      assert.equal(health.capabilities.wpLivePublishingEnabled, false);

      const connectRes = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'owner_admin',
          wpAppPassword: 'synth-wp-password',
        }),
      });
      assert.equal(connectRes.status, 200);
      const stored = harness.wpConnections.get('site-1')?.data.encryptedSecrets as string;
      assert.equal(getCiphertextVersion(stored), 'v1');
    } finally {
      await closeHttpServer(server);
    }
  });

  it('12. Migration gate Mode B (disabled + valid dedicated key): preserves v1 without auto-migration and blocks v2 -> v1 downgrade', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const dedicatedKey = makeSyntheticBase64Key();
    const geminiKey = 'AIzaSyntheticModeBGemini';
    const vaultOpts = { dedicatedKey, geminiKey, projectId: PROJECT_ID, isProduction: true };

    const existingV1 = encryptSecretsV1(
      { wpUsername: 'user-b', wpAppPassword: 'pw-b' },
      vaultOpts
    );
    const harness = createOccWpHarness({
      initialConn: { encryptedSecrets: existingV1 },
    });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: false,
      vaultServerAuthoritativeReady: false,
      vaultRuntimeOptions: vaultOpts,
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const impRes = await fetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({ websiteId: 'site-1' }),
      });
      assert.equal(impRes.status, 200);
      assert.equal(harness.wpConnections.get('site-1')?.data.encryptedSecrets, existingV1);

      const connRes = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'user-b-updated',
        }),
      });
      assert.equal(connRes.status, 200);
      const afterConnCipher = harness.wpConnections.get('site-1')?.data.encryptedSecrets as string;
      assert.equal(getCiphertextVersion(afterConnCipher), 'v1');
      // Blank wpAppPassword preserved existing secret
      assert.equal(
        decryptSecrets<WpSecrets>(afterConnCipher, makeAadContext(), vaultOpts).wpAppPassword,
        'pw-b'
      );

      const ctx = makeAadContext();
      const existingV2 = encryptSecretsV2(
        { wpUsername: 'user-v2', wpAppPassword: 'pw-v2' },
        ctx,
        vaultOpts
      );
      harness.wpConnections.set('site-1', {
        data: {
          ...harness.wpConnections.get('site-1')!.data,
          encryptedSecrets: existingV2,
        },
        updateTime: '2026-12-03T12:05:00.000000Z',
      });

      const downgradeAttempt = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'user-v2-edit',
        }),
      });
      assert.equal(downgradeAttempt.status, 503);
      const errBody = (await downgradeAttempt.json()) as { code?: string };
      assert.equal(errBody.code, 'VAULT_V2_DOWNGRADE_BLOCKED');
      assert.equal(harness.wpConnections.get('site-1')?.data.encryptedSecrets, existingV2);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('13. Migration gate Mode C rejects v2 writes when dedicated key or server-authoritative prerequisites are unavailable (zero silent v1 fallback)', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const validKey = makeSyntheticBase64Key();

    const harnessNoKey = createOccWpHarness({ initialConn: null });
    const appNoKey = createApp({
      wpApplyDeps: harnessNoKey.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: {
        dedicatedKey: '',
        geminiKey: 'AIzaSynthetic',
        projectId: PROJECT_ID,
        isProduction: true,
      },
    });
    const srv1 = appNoKey.listen(0);
    const url1 = `http://127.0.0.1:${(srv1.address() as { port: number }).port}`;
    try {
      const h1 = (await (await fetch(`${url1}/api/health`)).json()) as { capabilities: Record<string, unknown> };
      assert.equal(h1.capabilities.vaultV2WritesEnabled, false);
      assert.equal(h1.capabilities.vaultConfigurationValid, false);

      const res1 = await fetch(`${url1}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'admin',
          wpAppPassword: 'pw',
        }),
      });
      assert.equal(res1.status, 503);
      assert.equal(((await res1.json()) as { code?: string }).code, 'VAULT_INVALID_CONFIG');
      assert.equal(harnessNoKey.wpConnections.size, 0);
    } finally {
      await closeHttpServer(srv1);
    }

    const harnessNotReady = createOccWpHarness({ initialConn: null });
    const appNotReady = createApp({
      wpApplyDeps: harnessNotReady.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: false,
      vaultRuntimeOptions: {
        dedicatedKey: validKey,
        geminiKey: 'AIzaSynthetic',
        projectId: PROJECT_ID,
        isProduction: true,
      },
    });
    const srv2 = appNotReady.listen(0);
    const url2 = `http://127.0.0.1:${(srv2.address() as { port: number }).port}`;
    try {
      const h2 = (await (await fetch(`${url2}/api/health`)).json()) as { capabilities: Record<string, unknown> };
      assert.equal(h2.capabilities.dedicatedVaultKey, true);
      assert.equal(h2.capabilities.vaultV2WritesEnabled, false);
      assert.equal(h2.capabilities.vaultConfigurationValid, false);

      const res2 = await fetch(`${url2}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'admin',
          wpAppPassword: 'pw',
        }),
      });
      assert.equal(res2.status, 503);
      assert.equal(((await res2.json()) as { code?: string }).code, 'VAULT_V2_PREREQUISITES_UNAVAILABLE');
      assert.equal(harnessNotReady.wpConnections.size, 0);
    } finally {
      await closeHttpServer(srv2);
    }
  });

  it('14. Migration gate Mode C active: writes v2 bound to AAD context and decrypts cleanly on import', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };
    const harness = createOccWpHarness({ initialConn: null });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: vaultOpts,
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      const healthText = await healthRes.text();
      const health = JSON.parse(healthText) as { capabilities: Record<string, unknown> };
      assert.equal(health.capabilities.dedicatedVaultKey, true);
      assert.equal(health.capabilities.vaultV2WritesEnabled, true);
      assert.equal(health.capabilities.vaultConfigurationValid, true);
      assert.equal(healthText.includes(dedicatedKey), false);
      assert.equal(healthText.includes('keyId'), false);

      const connRes = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'v2-admin',
          wpAppPassword: 'v2-secret-password',
        }),
      });
      assert.equal(connRes.status, 200);
      const storedCipher = harness.wpConnections.get('site-1')?.data.encryptedSecrets as string;
      assert.equal(getCiphertextVersion(storedCipher), 'v2');

      const decCheck = decryptSecretsWithMeta<WpSecrets>(
        storedCipher,
        makeAadContext(),
        vaultOpts
      );
      assert.equal(decCheck.secrets.wpAppPassword, 'v2-secret-password');

      const impRes = await fetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({ websiteId: 'site-1' }),
      });
      assert.equal(impRes.status, 200);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('15. Connect fails closed on undecryptable existing encryptedSecrets without overwriting stored credentials', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const activeKey = makeSyntheticBase64Key();
    const wrongKey = makeSyntheticBase64Key();
    const unrecoverableCipher = encryptSecretsV2(
      { wpUsername: 'orig-user', wpAppPassword: 'orig-secret-password' },
      makeAadContext(),
      { dedicatedKey: wrongKey }
    );

    const harness = createOccWpHarness({
      initialConn: { encryptedSecrets: unrecoverableCipher },
    });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: { dedicatedKey: activeKey, projectId: PROJECT_ID, isProduction: true },
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const res = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'updated-user',
        }),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'VAULT_UNKNOWN_KEY_ID');
      assert.equal(harness.wpConnections.get('site-1')?.data.encryptedSecrets, unrecoverableCipher);
      assert.equal(harness.getCounts().verifyCalls, 0);
    } finally {
      await closeHttpServer(server);
    }
  });

  it('16. Enforces ownership checks across connect, import, apply, rollback, and disconnect (blocks cross-tenant access and keeps wpLivePublishingEnabled false by default)', async () => {
    installCertFetchMock();
    const attackerAuth = createTestAuthFixture(PROJECT_ID, 'attacker-uid');
    const dedicatedKey = makeSyntheticBase64Key();
    const victimCipher = encryptSecretsV2(
      { wpUsername: 'victim', wpAppPassword: 'victim-secret-password' },
      makeAadContext({ ownerId: 'owner-1' }),
      { dedicatedKey }
    );

    const harness = createOccWpHarness({
      initialWebsiteOwner: 'owner-1',
      initialConn: { ownerId: 'owner-1', websiteId: 'site-1', encryptedSecrets: victimCipher },
      initialOptimization: {
        id: 'opt-1',
        ownerId: 'owner-1',
        websiteId: 'site-1',
        status: 'applied',
      },
    });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: { dedicatedKey, projectId: PROJECT_ID, isProduction: true },
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const connectDeny = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attackerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://attacker.example.com',
          wpUsername: 'attacker',
        }),
      });
      assert.equal(connectDeny.status, 403);

      const importDeny = await fetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attackerAuth.token}`,
        },
        body: JSON.stringify({ websiteId: 'site-1' }),
      });
      assert.equal(importDeny.status, 403);

      const disconnectDeny = await fetch(`${baseUrl}/api/wordpress/disconnect?websiteId=site-1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${attackerAuth.token}` },
      });
      assert.equal(disconnectDeny.status, 403);

      const applyDisabled = await fetch(`${baseUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attackerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-1' }),
      });
      assert.equal(applyDisabled.status, 503);
      assert.equal(((await applyDisabled.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');

      const rollbackDisabled = await fetch(`${baseUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attackerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-1' }),
      });
      assert.equal(rollbackDisabled.status, 503);
      assert.equal(((await rollbackDisabled.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');

      assert.equal(harness.getCounts().verifyCalls, 0);
      assert.equal(harness.getCounts().importCalls, 0);
      assert.equal(harness.wpConnections.get('site-1')?.data.encryptedSecrets, victimCipher);

      // Even if a connection doc has a different ownerId while website belongs to requester, fail closed
      harness.websites.set('site-1', {
        data: { id: 'site-1', ownerId: 'attacker-uid', url: 'https://synthetic-store.example.com' },
        updateTime: '2026-12-03T12:10:00.000000Z',
      });
      const spoofConnRes = await fetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${attackerAuth.token}`,
        },
        body: JSON.stringify({ websiteId: 'site-1' }),
      });
      assert.equal(spoofConnRes.status, 403);
    } finally {
      await closeHttpServer(server);
    }

    // Isolated verification that when wpLivePublishingEnabled=true in test mode,
    // apply & rollback both verify website ownership AND pass server AAD context to decryptSecrets
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const liveHarness = createOccWpHarness({
      initialWebsiteOwner: 'owner-1',
      initialConn: { ownerId: 'owner-1', websiteId: 'site-1', encryptedSecrets: victimCipher },
      initialOptimization: {
        id: 'opt-apply-1',
        ownerId: 'owner-1',
        websiteId: 'site-1',
        status: 'approved',
      },
    });
    const appLiveTest = createApp({
      wpApplyDeps: liveHarness.deps,
      wpLivePublishingEnabled: true,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: { dedicatedKey, projectId: PROJECT_ID, isProduction: true },
    });
    const liveSrv = appLiveTest.listen(0);
    const liveUrl = `http://127.0.0.1:${(liveSrv.address() as { port: number }).port}`;
    try {
      const applyRes = await fetch(`${liveUrl}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-apply-1',
          expectedApprovalRevision: 1,
          expectedApprovedValues: { seoTitle: 'New' },
          recheckLive: false,
        }),
      });
      assert.equal(applyRes.status, 200);
      assert.equal(liveHarness.getCounts().pushCalls, 1);

      // Rollback rejects when website owner differs from optimization owner
      liveHarness.websites.set('site-1', {
        data: { id: 'site-1', ownerId: 'different-owner', url: 'https://synthetic-store.example.com' },
        updateTime: '2026-12-03T12:20:00.000000Z',
      });
      const rollbackMismatch = await fetch(`${liveUrl}/api/wordpress/rollback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({ optimizationId: 'opt-apply-1' }),
      });
      assert.equal(rollbackMismatch.status, 403);
    } finally {
      await closeHttpServer(liveSrv);
    }
  });

  it('17. Enforces optimistic concurrency control (409 CONCURRENT_MODIFICATION) on connect, import, and disconnect', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-1');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };
    const initialCipher = encryptSecretsV2(
      { wpUsername: 'occ-user', wpAppPassword: 'occ-password' },
      makeAadContext(),
      vaultOpts
    );

    const harness = createOccWpHarness({
      initialConn: { encryptedSecrets: initialCipher },
    });

    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: vaultOpts,
    });
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const simulateExternalConcurrentEdit = () => {
      const cur = harness.wpConnections.get('site-1')!;
      harness.wpConnections.set('site-1', {
        data: { ...cur.data, syncMessage: 'external write' },
        updateTime: '2099-01-01T00:00:00.000000Z',
      });
    };

    try {
      harness.setBeforeUpdateHook(simulateExternalConcurrentEdit);
      const resConnectRace = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'occ-user-next',
        }),
      });
      assert.equal(resConnectRace.status, 409);
      assert.equal(((await resConnectRace.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');

      harness.setBeforeUpdateHook(() => {
        const cur = harness.wpConnections.get('site-1')!;
        harness.wpConnections.set('site-1', {
          data: { ...cur.data, syncMessage: 'external write 2' },
          updateTime: '2099-01-02T00:00:00.000000Z',
        });
      });
      const resImportRace = await fetch(`${baseUrl}/api/wordpress/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({ websiteId: 'site-1' }),
      });
      assert.equal(resImportRace.status, 409);
      assert.equal(((await resImportRace.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');

      harness.setBeforeDeleteHook(() => {
        const cur = harness.wpConnections.get('site-1')!;
        harness.wpConnections.set('site-1', {
          data: { ...cur.data, syncMessage: 'external write 3' },
          updateTime: '2099-01-03T00:00:00.000000Z',
        });
      });
      const resDeleteRace = await fetch(`${baseUrl}/api/wordpress/disconnect?websiteId=site-1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerAuth.token}` },
      });
      assert.equal(resDeleteRace.status, 409);
      assert.equal(((await resDeleteRace.json()) as { code?: string }).code, 'CONCURRENT_MODIFICATION');
      assert.ok(harness.wpConnections.has('site-1'));
    } finally {
      await closeHttpServer(server);
    }
  });

  it('18. Firestore REST helpers fsGetDocWithMeta, fsCreateDoc, fsUpdateDoc, and fsDeleteDoc propagate updateTime and preconditions cleanly', async () => {
    const capturedRequests: Array<{ url: string; method: string; body?: unknown }> = [];
    installCertFetchMock(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      capturedRequests.push({ url, method, body });

      if (method === 'GET' && url.includes('/wpConnections/site-occ')) {
        return new Response(
          JSON.stringify({
            name: 'projects/p/databases/d/documents/wpConnections/site-occ',
            fields: { ownerId: { stringValue: 'owner-1' } },
            updateTime: '2026-12-03T08:00:00.123456Z',
            createTime: '2026-12-03T07:00:00.000000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.endsWith(':commit')) {
        const write = (body as { writes?: Array<{ currentDocument?: { exists?: boolean; updateTime?: string } }> })
          ?.writes?.[0];
        if (write?.currentDocument?.exists === false) {
          return new Response(
            JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS', message: 'Already exists' } }),
            { status: 409, headers: { 'content-type': 'application/json' } }
          );
        }
        if (write?.currentDocument?.updateTime === '2026-12-03T07:59:00.123456Z') {
          return new Response(
            JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Stale' } }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ writeResults: [{}] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'DELETE') {
        if (url.includes(encodeURIComponent('2026-12-03T07:59:00.123456Z'))) {
          return new Response(
            JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Stale delete' } }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }

      return new Response('{}', { status: 404 });
    });

    const meta = await fsGetDocWithMeta<{ ownerId: string }>('tok', 'wpConnections', 'site-occ');
    assert.ok(meta);
    assert.equal(meta.updateTime, '2026-12-03T08:00:00.123456Z');
    assert.equal(meta.data.ownerId, 'owner-1');

    await assert.rejects(
      () => fsCreateDoc('tok', 'wpConnections', 'site-occ', { ownerId: 'owner-1' }),
      (err: unknown) => isFirestoreConflictError(err)
    );

    await fsUpdateDoc(
      'tok',
      'wpConnections',
      'site-occ',
      { status: 'connected' },
      { expectedUpdateTime: meta.updateTime }
    );
    const commitBody = capturedRequests.find(
      (r) => r.url.endsWith(':commit') && r.body && JSON.stringify(r.body).includes(meta.updateTime)
    )?.body as { writes: Array<{ currentDocument: { updateTime: string } }> };
    assert.equal(commitBody.writes[0].currentDocument.updateTime, meta.updateTime);

    await assert.rejects(
      () =>
        fsUpdateDoc(
          'tok',
          'wpConnections',
          'site-occ',
          { status: 'connected' },
          { expectedUpdateTime: '2026-12-03T07:59:00.123456Z' }
        ),
      (err: unknown) => isFirestoreConflictError(err)
    );

    await assert.rejects(
      () =>
        fsDeleteDoc('tok', 'wpConnections', 'site-occ', {
          expectedUpdateTime: '2026-12-03T07:59:00.123456Z',
        }),
      (err: unknown) => isFirestoreConflictError(err)
    );
    await fsDeleteDoc('tok', 'wpConnections', 'site-occ', { expectedUpdateTime: meta.updateTime });
  });

  it('19. Fail-closed updateTime validation: rejects missing, empty, or malformed updateTime without downgrading to exists:true and preserves nanosecond precision', async () => {
    assert.equal(isValidFirestoreTimestamp('2026-12-03T08:00:00.123456789Z'), true);
    assert.equal(isValidFirestoreTimestamp('2026-12-03T08:00:00Z'), true);
    assert.equal(isValidFirestoreTimestamp(''), false);
    assert.equal(isValidFirestoreTimestamp('   '), false);
    assert.equal(isValidFirestoreTimestamp('not-a-timestamp'), false);
    assert.equal(isValidFirestoreTimestamp('2026-02-30T00:00:00Z'), false);
    assert.equal(isValidFirestoreTimestamp(' 2026-12-03T08:00:00Z'), false);

    let outboundRestCalls = 0;
    const seenCommitPayloads: Array<Record<string, unknown>> = [];
    installCertFetchMock(async (_input, init) => {
      outboundRestCalls++;
      if (init?.body) {
        seenCommitPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ writeResults: [{}] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // Helper-level fail-closed checks (must reject BEFORE sending network request)
    for (const badTs of [undefined, '', '   ', 'stale-time', '2026-02-30T00:00:00Z']) {
      await assert.rejects(
        () =>
          fsUpdateDoc(
            'tok',
            'wpConnections',
            'site-1',
            { status: 'connected' },
            { expectedUpdateTime: badTs, requireUpdateTime: true }
          ),
        (err: unknown) => isFirestoreConcurrencyMetadataError(err)
      );
      await assert.rejects(
        () =>
          fsDeleteDoc('tok', 'wpConnections', 'site-1', {
            expectedUpdateTime: badTs,
            requireUpdateTime: true,
          }),
        (err: unknown) => isFirestoreConcurrencyMetadataError(err)
      );
    }
    assert.equal(outboundRestCalls, 0);

    // Exact nanosecond precision string is forwarded verbatim
    const nanoTs = '2026-12-03T08:00:00.123456789Z';
    await fsUpdateDoc(
      'tok',
      'wpConnections',
      'site-1',
      { status: 'connected' },
      { expectedUpdateTime: nanoTs, requireUpdateTime: true }
    );
    const writeReq = seenCommitPayloads[0] as {
      writes: Array<{ currentDocument: { updateTime?: string } }>;
    };
    assert.equal(writeReq.writes[0].currentDocument.updateTime, nanoTs);

    // Backward-compatible unrelated callers passing boolean still work with exists:true
    await fsUpdateDoc('tok', 'wpEntities', 'ent-1', { title: 'Updated' }, true);
    const compatReq = seenCommitPayloads[1] as {
      writes: Array<{ currentDocument: { exists?: boolean } }>;
    };
    assert.equal(compatReq.writes[0].currentDocument.exists, true);

    // Route-level checks: missing, empty, or malformed updateTime fails closed on connect, import, and disconnect
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-19');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };
    const cipher = encryptSecretsV2(
      { wpUsername: 'nano-user', wpAppPassword: 'nano-password' },
      makeAadContext({ ownerId: 'owner-19' }),
      vaultOpts
    );

    for (const badUpdateTime of ['', '   ', 'invalid-update-time', '2026-02-30T12:00:00Z']) {
      const harness = createOccWpHarness({
        initialWebsiteOwner: 'owner-19',
        initialConn: { ownerId: 'owner-19', encryptedSecrets: cipher, updateTime: badUpdateTime },
      });
      const app = createApp({
        wpApplyDeps: harness.deps,
        vaultV2WritesEnabled: true,
        vaultServerAuthoritativeReady: true,
        vaultRuntimeOptions: vaultOpts,
      });
      const srv = app.listen(0);
      const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      try {
        const resConn = await fetch(`${baseUrl}/api/wordpress/connect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({
            websiteId: 'site-1',
            siteUrl: 'https://synthetic-store.example.com',
            wpUsername: 'edited-user',
          }),
        });
        assert.equal(resConn.status, 409);
        assert.equal(((await resConn.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');

        const resImp = await fetch(`${baseUrl}/api/wordpress/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({ websiteId: 'site-1' }),
        });
        assert.equal(resImp.status, 409);
        assert.equal(((await resImp.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');

        const resDel = await fetch(`${baseUrl}/api/wordpress/disconnect?websiteId=site-1`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerAuth.token}` },
        });
        assert.equal(resDel.status, 409);
        assert.equal(((await resDel.json()) as { code?: string }).code, 'CONCURRENCY_METADATA_REQUIRED');

        assert.equal(harness.getCounts().verifyCalls, 0);
        assert.equal(harness.getCounts().importCalls, 0);
        assert.equal(harness.wpConnections.get('site-1')?.data.encryptedSecrets, cipher);
      } finally {
        await closeHttpServer(srv);
      }
    }
  });

  it('20. Rejects missing/empty ownerId, missing/empty websiteId, and missing website documents across credential operations before decryption or WP requests', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-20');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };
    const validCipher = encryptSecretsV2(
      { wpUsername: 'owner', wpAppPassword: 'pw' },
      makeAadContext({ ownerId: 'owner-20' }),
      vaultOpts
    );

    const ownershipCases: Array<{
      name: string;
      mutateHarness: (h: ReturnType<typeof createOccWpHarness>) => void;
    }> = [
      {
        name: 'missing website document',
        mutateHarness: (h) => h.websites.delete('site-1'),
      },
      {
        name: 'missing connection ownerId',
        mutateHarness: (h) => {
          const cur = h.wpConnections.get('site-1')!;
          const copy = { ...cur.data };
          delete copy.ownerId;
          h.wpConnections.set('site-1', { ...cur, data: copy });
        },
      },
      {
        name: 'empty connection ownerId',
        mutateHarness: (h) => {
          const cur = h.wpConnections.get('site-1')!;
          h.wpConnections.set('site-1', { ...cur, data: { ...cur.data, ownerId: '   ' } });
        },
      },
      {
        name: 'missing connection websiteId',
        mutateHarness: (h) => {
          const cur = h.wpConnections.get('site-1')!;
          const copy = { ...cur.data };
          delete copy.websiteId;
          h.wpConnections.set('site-1', { ...cur, data: copy });
        },
      },
      {
        name: 'mismatched connection websiteId',
        mutateHarness: (h) => {
          const cur = h.wpConnections.get('site-1')!;
          h.wpConnections.set('site-1', { ...cur, data: { ...cur.data, websiteId: 'site-other' } });
        },
      },
    ];

    for (const tc of ownershipCases) {
      let decryptInvocations = 0;
      const harness = createOccWpHarness({
        initialWebsiteOwner: 'owner-20',
        initialConn: { ownerId: 'owner-20', encryptedSecrets: validCipher },
      });
      tc.mutateHarness(harness);

      const app = createApp({
        wpApplyDeps: {
          ...harness.deps,
          decryptSecretsWithMeta: ((...args: Parameters<typeof decryptSecretsWithMeta>) => {
            decryptInvocations++;
            return decryptSecretsWithMeta(...args);
          }) as typeof decryptSecretsWithMeta,
        },
        vaultV2WritesEnabled: true,
        vaultServerAuthoritativeReady: true,
        vaultRuntimeOptions: vaultOpts,
      });
      const srv = app.listen(0);
      const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      try {
        const resConn = await fetch(`${baseUrl}/api/wordpress/connect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({
            websiteId: 'site-1',
            siteUrl: 'https://synthetic-store.example.com',
            wpUsername: 'owner',
          }),
        });
        assert.equal(resConn.status, 403, `connect should reject ${tc.name}`);

        const resImp = await fetch(`${baseUrl}/api/wordpress/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({ websiteId: 'site-1' }),
        });
        assert.equal(resImp.status, 403, `import should reject ${tc.name}`);

        const resDel = await fetch(`${baseUrl}/api/wordpress/disconnect?websiteId=site-1`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerAuth.token}` },
        });
        assert.equal(resDel.status, 403, `disconnect should reject ${tc.name}`);

        assert.equal(decryptInvocations, 0, `${tc.name} must block before decryption`);
        assert.equal(harness.getCounts().verifyCalls, 0);
        assert.equal(harness.getCounts().importCalls, 0);
        assert.ok(harness.wpConnections.has('site-1'));
      } finally {
        await closeHttpServer(srv);
      }
    }

    // Apply & rollback also reject missing conn.ownerId or mismatched conn.websiteId when enabled in test
    const harnessApply = createOccWpHarness({
      initialWebsiteOwner: 'owner-20',
      initialConn: { ownerId: 'owner-20', encryptedSecrets: validCipher },
      initialOptimization: {
        id: 'opt-own-check',
        ownerId: 'owner-20',
        websiteId: 'site-1',
        status: 'approved',
      },
    });
    const curConn = harnessApply.wpConnections.get('site-1')!;
    const withoutOwner = { ...curConn.data };
    delete withoutOwner.ownerId;
    harnessApply.wpConnections.set('site-1', { ...curConn, data: withoutOwner });

    const appApply = createApp({
      wpApplyDeps: harnessApply.deps,
      wpLivePublishingEnabled: true,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: vaultOpts,
    });
    const srvApply = appApply.listen(0);
    const urlApply = `http://127.0.0.1:${(srvApply.address() as { port: number }).port}`;
    try {
      const resApply = await fetch(`${urlApply}/api/wordpress/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          optimizationId: 'opt-own-check',
          expectedApprovalRevision: 1,
          expectedApprovedValues: { seoTitle: 'New' },
          recheckLive: false,
        }),
      });
      assert.equal(resApply.status, 403);
      assert.equal(harnessApply.getCounts().pushCalls, 0);
    } finally {
      await closeHttpServer(srvApply);
    }
  });

  it('21. Existing ciphertext integrity: rejects missing, empty, whitespace, and non-string encryptedSecrets without overwriting or clearing stored connection', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-21');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };

    const badEncryptedValues: unknown[] = [undefined, '', '   \n\t', 12345, { raw: 'bad' }, ['v2:x']];

    for (const badVal of badEncryptedValues) {
      const harness = createOccWpHarness({
        initialWebsiteOwner: 'owner-21',
        initialConn: { ownerId: 'owner-21', encryptedSecrets: '' },
      });
      const cur = harness.wpConnections.get('site-1')!;
      const nextData = { ...cur.data };
      if (badVal === undefined) {
        delete nextData.encryptedSecrets;
      } else {
        nextData.encryptedSecrets = badVal;
      }
      harness.wpConnections.set('site-1', { ...cur, data: nextData });

      const app = createApp({
        wpApplyDeps: harness.deps,
        vaultV2WritesEnabled: true,
        vaultServerAuthoritativeReady: true,
        vaultRuntimeOptions: vaultOpts,
      });
      const srv = app.listen(0);
      const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      try {
        const resConn = await fetch(`${baseUrl}/api/wordpress/connect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({
            websiteId: 'site-1',
            siteUrl: 'https://synthetic-store.example.com',
            wpUsername: 'replacement-attempt',
            wpAppPassword: 'new-pw',
          }),
        });
        assert.equal(resConn.status, 409);
        assert.equal(((await resConn.json()) as { code?: string }).code, 'VAULT_MALFORMED_CIPHERTEXT');

        const resImp = await fetch(`${baseUrl}/api/wordpress/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({ websiteId: 'site-1' }),
        });
        assert.equal(resImp.status, 409);
        assert.equal(((await resImp.json()) as { code?: string }).code, 'VAULT_MALFORMED_CIPHERTEXT');

        assert.equal(harness.getCounts().verifyCalls, 0);
        assert.equal(harness.getCounts().importCalls, 0);
        // Stored record was never replaced or overwritten
        assert.deepEqual(harness.wpConnections.get('site-1')?.data.encryptedSecrets, badVal);
      } finally {
        await closeHttpServer(srv);
      }
    }
  });

  it('22. Preserves omitted WP/WC credentials on partial updates and keeps existing ciphertext intact when WP verification fails', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-22');
    const dedicatedKey = makeSyntheticBase64Key();
    const vaultOpts = { dedicatedKey, projectId: PROJECT_ID, isProduction: true };
    const ctx = makeAadContext({ ownerId: 'owner-22' });
    const originalSecrets = {
      wpUsername: 'orig-wp-user',
      wpAppPassword: 'orig-wp-password',
      wcConsumerKey: 'ck_original',
      wcConsumerSecret: 'cs_original',
    };
    const originalCipher = encryptSecretsV2(originalSecrets, ctx, vaultOpts);

    // Part A: WP verification fails -> existing ciphertext preserved intact
    const harnessFail = createOccWpHarness({
      initialWebsiteOwner: 'owner-22',
      initialConn: { ownerId: 'owner-22', encryptedSecrets: originalCipher },
    });
    const appFail = createApp({
      wpApplyDeps: {
        ...harnessFail.deps,
        verifyWordPressConnection: async () => {
          throw new Error('Synthetic WP 401 unauthorized');
        },
      },
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: vaultOpts,
    });
    const srvFail = appFail.listen(0);
    const urlFail = `http://127.0.0.1:${(srvFail.address() as { port: number }).port}`;
    try {
      const res = await fetch(`${urlFail}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'changed-wp-user',
        }),
      });
      assert.equal(res.status, 400);
      assert.equal(harnessFail.wpConnections.get('site-1')?.data.encryptedSecrets, originalCipher);
    } finally {
      await closeHttpServer(srvFail);
    }

    // Part B: Omitted wcConsumerKey, wcConsumerSecret, and wpAppPassword preserved on partial update
    const harnessOk = createOccWpHarness({
      initialWebsiteOwner: 'owner-22',
      initialConn: { ownerId: 'owner-22', encryptedSecrets: originalCipher },
    });
    const appOk = createApp({
      wpApplyDeps: harnessOk.deps,
      vaultV2WritesEnabled: true,
      vaultServerAuthoritativeReady: true,
      vaultRuntimeOptions: vaultOpts,
    });
    const srvOk = appOk.listen(0);
    const urlOk = `http://127.0.0.1:${(srvOk.address() as { port: number }).port}`;
    try {
      const resOk = await fetch(`${urlOk}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'updated-wp-user',
        }),
      });
      assert.equal(resOk.status, 200);
      const updatedCipher = harnessOk.wpConnections.get('site-1')?.data.encryptedSecrets as string;
      const decrypted = decryptSecrets<WpSecrets>(updatedCipher, ctx, vaultOpts);
      assert.equal(decrypted.wpUsername, 'updated-wp-user');
      assert.equal(decrypted.wpAppPassword, 'orig-wp-password');
      assert.equal(decrypted.wcConsumerKey, 'ck_original');
      assert.equal(decrypted.wcConsumerSecret, 'cs_original');
    } finally {
      await closeHttpServer(srvOk);
    }
  });

  it('23. Deterministic legacy key selection preserves existing v1 key source in compatibility mode and never uses LEGACY_* keys for writes', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-23');
    const dedicatedKey = makeSyntheticBase64Key();
    const geminiKey = 'AIzaSyntheticCompatGeminiKey';
    const vaultOpts = {
      dedicatedKey,
      geminiKey,
      legacyGeminiKey: 'AIzaOldGeminiMustNotWrite',
      legacyDedicatedKey: makeSyntheticBase64Key(),
      projectId: PROJECT_ID,
      isProduction: true,
    };

    // Existing record encrypted under dedicated_v1 -> compatibility update preserves dedicated_v1
    const dedicatedV1Cipher = makeLegacyV1CiphertextRaw(
      { wpUsername: 'ded-v1', wpAppPassword: 'pw1' },
      dedicatedKey
    );
    const harness = createOccWpHarness({
      initialWebsiteOwner: 'owner-23',
      initialConn: { ownerId: 'owner-23', encryptedSecrets: dedicatedV1Cipher },
    });
    const app = createApp({
      wpApplyDeps: harness.deps,
      vaultV2WritesEnabled: false,
      vaultServerAuthoritativeReady: false,
      vaultRuntimeOptions: vaultOpts,
    });
    const srv = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      const res = await fetch(`${baseUrl}/api/wordpress/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerAuth.token}`,
        },
        body: JSON.stringify({
          websiteId: 'site-1',
          siteUrl: 'https://synthetic-store.example.com',
          wpUsername: 'ded-v1-updated',
        }),
      });
      assert.equal(res.status, 200);
      const rewritten = harness.wpConnections.get('site-1')?.data.encryptedSecrets as string;
      assert.equal(getCiphertextVersion(rewritten), 'v1');
      // Must still decrypt using dedicatedKey alone (without needing geminiKey)
      const checkDedicated = decryptSecretsWithMeta<WpSecrets>(
        rewritten,
        makeAadContext({ ownerId: 'owner-23' }),
        {
          dedicatedKey,
          projectId: PROJECT_ID,
          isProduction: true,
        }
      );
      assert.equal(checkDedicated.matchedSource, 'dedicated_v1');
      assert.equal(checkDedicated.secrets.wpAppPassword, 'pw1');
    } finally {
      await closeHttpServer(srv);
    }

    // Legacy-only keys or whitespace-only GEMINI_API_KEY cannot mark production config valid for writes
    assert.equal(
      isVaultConfigurationValid({
        dedicatedKey: '',
        geminiKey: '   ',
        legacyGeminiKey: 'AIzaOldOnly',
        projectId: PROJECT_ID,
        isProduction: true,
      }),
      false
    );
    assert.throws(
      () =>
        encryptSecretsV1(
          { wpUsername: 'u' },
          {
            dedicatedKey: '',
            geminiKey: '   ',
            legacyGeminiKey: 'AIzaOldOnly',
            projectId: PROJECT_ID,
            isProduction: true,
          }
        ),
      (err: unknown) => err instanceof VaultError && err.code === 'VAULT_INVALID_CONFIG'
    );
  });

  it('24. Production migration gates ignore untrusted request flags/headers and pure migration helpers never perform I/O', async () => {
    installCertFetchMock();
    const ownerAuth = createTestAuthFixture(PROJECT_ID, 'owner-24');
    const dedicatedKey = makeSyntheticBase64Key();
    const geminiKey = 'AIzaSyntheticGateTest';

    const harness = createOccWpHarness({
      initialWebsiteOwner: 'owner-24',
      initialConn: null,
    });
    const prevEnvFlag = process.env.VAULT_V2_WRITES_ENABLED;
    try {
      delete process.env.VAULT_V2_WRITES_ENABLED;
      // Production defaults: vaultV2WritesEnabled unset -> false, vaultServerAuthoritativeReady unset -> false,
      // wpLivePublishingEnabled unset -> false (even though a valid dedicated key is staged)
      const app = createApp({
        wpApplyDeps: harness.deps,
        vaultRuntimeOptions: {
          dedicatedKey,
          geminiKey,
          projectId: PROJECT_ID,
          isProduction: true,
        },
      });
      const srv = app.listen(0);
      const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      try {
        const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
          capabilities: Record<string, unknown>;
        };
        assert.equal(health.capabilities.dedicatedVaultKey, true);
        assert.equal(health.capabilities.vaultV2WritesEnabled, false);
        assert.equal(health.capabilities.vaultConfigurationValid, true);
        assert.equal(health.capabilities.wpLivePublishingEnabled, false);

        // Attempt to spoof gate flags via untrusted request body & headers
        const spoofConnRes = await fetch(`${baseUrl}/api/wordpress/connect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
            'x-vault-v2-writes-enabled': 'true',
            'x-server-authoritative-ready': 'true',
            'x-wp-live-publishing-enabled': 'true',
          },
          body: JSON.stringify({
            websiteId: 'site-1',
            siteUrl: 'https://synthetic-store.example.com',
            wpUsername: 'gate-user',
            wpAppPassword: 'gate-password',
            vaultV2WritesEnabled: true,
            vaultServerAuthoritativeReady: true,
            wpLivePublishingEnabled: true,
            mode: 'v2',
          }),
        });
        assert.equal(spoofConnRes.status, 200);
        const storedCipher = harness.wpConnections.get('site-1')?.data.encryptedSecrets as string;
        assert.equal(getCiphertextVersion(storedCipher), 'v1');

        const applyAttempt = await fetch(`${baseUrl}/api/wordpress/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ownerAuth.token}`,
          },
          body: JSON.stringify({ optimizationId: 'opt-1', wpLivePublishingEnabled: true }),
        });
        assert.equal(applyAttempt.status, 503);
        assert.equal(((await applyAttempt.json()) as { code?: string }).code, 'LIVE_PUBLISHING_DISABLED');
      } finally {
        await closeHttpServer(srv);
      }

      // Pure migrateVaultCiphertextV1ToV2 helper runs without touching fetch or Firestore
      globalThis.fetch = (async () => {
        throw new Error('migrateVaultCiphertextV1ToV2 must never perform network I/O');
      }) as typeof fetch;
      const sampleV1 = encryptSecretsV1(
        { wpUsername: 'pure', wpAppPassword: 'pw' },
        { geminiKey, projectId: PROJECT_ID }
      );
      const migOut = migrateVaultCiphertextV1ToV2(sampleV1, makeAadContext(), {
        dedicatedKey,
        geminiKey,
        projectId: PROJECT_ID,
      });
      assert.equal(migOut.migrated, true);
      assert.equal(migOut.version, 'v2');
    } finally {
      if (prevEnvFlag === undefined) delete process.env.VAULT_V2_WRITES_ENABLED;
      else process.env.VAULT_V2_WRITES_ENABLED = prevEnvFlag;
    }
  });
});


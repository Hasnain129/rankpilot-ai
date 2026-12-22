import crypto from 'node:crypto';
import { getFirebaseConfig } from './firebaseAuth.ts';

export type VaultErrorCode =
  | 'VAULT_INVALID_CONFIG'
  | 'VAULT_INVALID_CONTEXT'
  | 'VAULT_MALFORMED_CIPHERTEXT'
  | 'VAULT_UNKNOWN_VERSION'
  | 'VAULT_UNKNOWN_KEY_ID'
  | 'VAULT_DECRYPTION_FAILED'
  | 'VAULT_INVALID_PAYLOAD'
  | 'VAULT_V2_WRITES_DISABLED'
  | 'VAULT_V2_DOWNGRADE_BLOCKED'
  | 'VAULT_V2_PREREQUISITES_UNAVAILABLE';

export class VaultError extends Error {
  readonly code: VaultErrorCode;
  readonly httpStatus: number;

  constructor(code: VaultErrorCode, message: string, httpStatus = 500) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface VaultAadContext {
  projectId: string;
  databaseId: string;
  collection: string;
  documentId: string;
  ownerId: string;
}

export interface VaultRuntimeOptions {
  /** Overrides process.env.CREDENTIALS_ENCRYPTION_KEY for isolated tests. */
  dedicatedKey?: string;
  /** Overrides process.env.LEGACY_CREDENTIALS_ENCRYPTION_KEY for isolated tests. */
  legacyDedicatedKey?: string;
  /** Overrides process.env.LEGACY_VAULT_GEMINI_KEY for isolated tests. */
  legacyGeminiKey?: string;
  /** Overrides process.env.GEMINI_API_KEY for isolated tests. */
  geminiKey?: string;
  /** Overrides Firebase projectId for isolated v1/v2 context tests. */
  projectId?: string;
  /** Overrides production environment detection for isolated tests. */
  isProduction?: boolean;
}

export type VaultMatchedKeySource =
  | 'dedicated_v2'
  | 'legacy_dedicated_v2'
  | 'dedicated_v1'
  | 'legacy_dedicated_v1'
  | 'legacy_gemini_v1'
  | 'gemini_v1'
  | 'dev_fallback_v1';

export interface DecryptedSecretsResult<T = Record<string, string>> {
  secrets: T;
  version: 'v1' | 'v2';
  keyId?: string;
  matchedSource: VaultMatchedKeySource;
}

export interface VaultMigrationResult {
  encryptedSecrets: string;
  migrated: boolean;
  previousVersion: 'v1' | 'v2';
  version: 'v2';
  keyId: string;
}

const V1_SCRYPT_SALT = 'rankpilot-vault-salt-v1';
const V2_HKDF_SALT = Buffer.from('rankpilot-vault-v2-salt', 'utf8');
const V2_HKDF_INFO = Buffer.from('rankpilot-aes-256-gcm-enc-v2', 'utf8');
const V2_KID_HMAC_INFO = 'rankpilot-vault-v2-kid';
const CANONICAL_32_BYTE_B64_RE = /^[A-Za-z0-9+/]{43}=$/;
const V2_KEY_ID_RE = /^[0-9a-f]{32}$/;

// In-memory cache of derived 32-byte keys keyed by SHA-256 of derivation parameters
const derivedKeyCache = new Map<string, Buffer>();

function readOptOrEnv(overrideVal: string | undefined, envName: string): string | undefined {
  if (overrideVal !== undefined) return overrideVal;
  return process.env[envName];
}

function isProductionRuntime(opts?: VaultRuntimeOptions): boolean {
  if (typeof opts?.isProduction === 'boolean') return opts.isProduction;
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production'
  );
}

function getEffectiveProjectId(opts?: VaultRuntimeOptions): string {
  if (opts?.projectId && opts.projectId.trim()) {
    return opts.projectId.trim();
  }
  try {
    const pid = getFirebaseConfig().projectId;
    if (typeof pid === 'string' && pid.trim()) {
      return pid.trim();
    }
  } catch {
    // handled below
  }
  if (isProductionRuntime(opts)) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'Firebase projectId could not be resolved in production for vault operation.',
      500
    );
  }
  return 'rankpilot-default';
}

function getCachedScryptKey(secretMaterial: string): Buffer {
  const cacheKey = crypto
    .createHash('sha256')
    .update(`v1:${V1_SCRYPT_SALT}:${secretMaterial}`, 'utf8')
    .digest('hex');
  const existing = derivedKeyCache.get(cacheKey);
  if (existing) return existing;
  const derived = crypto.scryptSync(secretMaterial, V1_SCRYPT_SALT, 32);
  if (derivedKeyCache.size > 64) {
    derivedKeyCache.clear();
  }
  derivedKeyCache.set(cacheKey, derived);
  return derived;
}

function deriveV2KeyMaterial(masterKey: Buffer): { key: Buffer; keyId: string } {
  const fingerprint = crypto.createHash('sha256').update(masterKey).digest('hex');
  const keyId = crypto
    .createHmac('sha256', masterKey)
    .update(V2_KID_HMAC_INFO, 'utf8')
    .digest()
    .subarray(0, 16)
    .toString('hex');

  const cacheKey = `v2:${fingerprint}`;
  const existing = derivedKeyCache.get(cacheKey);
  if (existing) {
    return { key: existing, keyId };
  }

  const derivedArrayBuf = crypto.hkdfSync('sha256', masterKey, V2_HKDF_SALT, V2_HKDF_INFO, 32);
  const derived = Buffer.from(derivedArrayBuf);
  if (derivedKeyCache.size > 64) {
    derivedKeyCache.clear();
  }
  derivedKeyCache.set(cacheKey, derived);
  return { key: derived, keyId };
}

/**
 * Strictly validates that a dedicated encryption key is canonical Base64 encoding
 * of exactly 32 cryptographically random bytes (256 bits) and non-zero.
 */
export function parseStrictDedicatedKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed !== raw || !CANONICAL_32_BYTE_B64_RE.test(trimmed)) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'CREDENTIALS_ENCRYPTION_KEY must be canonical Base64 encoding of exactly 32 bytes (44 characters with no whitespace).',
      500
    );
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== trimmed) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'CREDENTIALS_ENCRYPTION_KEY failed canonical 256-bit Base64 validation.',
      500
    );
  }
  if (decoded.every((b) => b === 0)) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'CREDENTIALS_ENCRYPTION_KEY cannot be an all-zero key.',
      500
    );
  }
  return decoded;
}

function tryResolveStrictDedicatedKey(
  raw: string | undefined,
  throwIfMalformed: boolean
): { rawTrimmed: string; masterKey: Buffer; encKey: Buffer; keyId: string } | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    // Whitespace-only non-empty string is malformed; empty string "" means unset
    if (raw.length > 0 && throwIfMalformed) {
      throw new VaultError(
        'VAULT_INVALID_CONFIG',
        'CREDENTIALS_ENCRYPTION_KEY is malformed (whitespace-only value).',
        500
      );
    }
    return null;
  }
  try {
    const masterKey = parseStrictDedicatedKey(raw);
    const { key: encKey, keyId } = deriveV2KeyMaterial(masterKey);
    return { rawTrimmed: trimmed, masterKey, encKey, keyId };
  } catch (err) {
    if (throwIfMalformed) throw err;
    return null;
  }
}

export function hasDedicatedEncryptionKey(opts?: VaultRuntimeOptions): boolean {
  const raw = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  if (!raw || !raw.trim()) return false;
  return tryResolveStrictDedicatedKey(raw, false) !== null;
}

export function isVaultV2WritesFlagEnabled(): boolean {
  return process.env.VAULT_V2_WRITES_ENABLED?.trim().toLowerCase() === 'true';
}

export function isVaultConfigurationValid(
  opts?: VaultRuntimeOptions & {
    v2WritesEnabled?: boolean;
    serverAuthoritativeReady?: boolean;
  }
): boolean {
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  if (rawDedicated !== undefined && rawDedicated.length > 0) {
    if (!tryResolveStrictDedicatedKey(rawDedicated, false)) {
      return false;
    }
  }
  const v2Requested = opts?.v2WritesEnabled ?? isVaultV2WritesFlagEnabled();
  if (v2Requested) {
    if (!hasDedicatedEncryptionKey(opts)) return false;
    if (opts?.serverAuthoritativeReady !== true) return false;
  }
  if (isProductionRuntime(opts)) {
    try {
      getEffectiveProjectId(opts);
    } catch {
      return false;
    }
    const hasDedicated = hasDedicatedEncryptionKey(opts);
    const hasActiveGemini = Boolean(readOptOrEnv(opts?.geminiKey, 'GEMINI_API_KEY')?.trim());
    if (!hasDedicated && !hasActiveGemini) {
      return false;
    }
  }
  return true;
}

export function getCiphertextVersion(payload: string): 'v1' | 'v2' | 'unknown' {
  if (typeof payload !== 'string') return 'unknown';
  if (payload.startsWith('v2:')) return 'v2';
  if (payload.startsWith('v1:')) return 'v1';
  return 'unknown';
}

function validateAadContext(context: VaultAadContext | undefined): VaultAadContext {
  if (!context || typeof context !== 'object') {
    throw new VaultError(
      'VAULT_INVALID_CONTEXT',
      'Missing vault authentication context for v2 credential operation.',
      500
    );
  }
  const fields: Array<keyof VaultAadContext> = [
    'projectId',
    'databaseId',
    'collection',
    'documentId',
    'ownerId',
  ];
  const normalized: Record<string, string> = {};
  for (const field of fields) {
    const val = context[field];
    if (typeof val !== 'string' || !val.trim() || val.trim() !== val) {
      throw new VaultError(
        'VAULT_INVALID_CONTEXT',
        `Invalid vault authentication context field: ${field}.`,
        500
      );
    }
    normalized[field] = val;
  }
  return normalized as unknown as VaultAadContext;
}

function buildCanonicalV2Aad(keyId: string, context: VaultAadContext): Buffer {
  const ctx = validateAadContext(context);
  return Buffer.from(
    JSON.stringify([
      'rankpilot-vault-aad',
      'v2',
      keyId,
      ctx.projectId,
      ctx.databaseId,
      ctx.collection,
      ctx.documentId,
      ctx.ownerId,
    ]),
    'utf8'
  );
}

function decodeCanonicalBase64(b64: string, expectedLength?: number): Buffer | null {
  if (!b64 || typeof b64 !== 'string' || /\s/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.toString('base64') !== b64) return null;
  if (expectedLength !== undefined && buf.length !== expectedLength) return null;
  return buf;
}

function validatePlaintextSecretsObject<T = Record<string, string>>(parsed: unknown): T {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultError(
      'VAULT_INVALID_PAYLOAD',
      'Decrypted credential payload has invalid structure.',
      500
    );
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > 20) {
    throw new VaultError(
      'VAULT_INVALID_PAYLOAD',
      'Decrypted credential payload exceeds maximum allowed field count.',
      500
    );
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      throw new VaultError(
        'VAULT_INVALID_PAYLOAD',
        'Decrypted credential payload contains forbidden property name.',
        500
      );
    }
    if (typeof v !== 'string' || v.length > 2000) {
      throw new VaultError(
        'VAULT_INVALID_PAYLOAD',
        'Decrypted credential payload contains invalid field type or length.',
        500
      );
    }
    clean[k] = v;
  }
  return clean as T;
}

function validateInputSecretsObject(secrets: Record<string, string>): Record<string, string> {
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
    throw new VaultError('VAULT_INVALID_PAYLOAD', 'Credential payload must be a plain object.', 400);
  }
  return validatePlaintextSecretsObject<Record<string, string>>(secrets);
}

function getLegacyV1CandidateKeys(
  opts?: VaultRuntimeOptions
): Array<{ source: VaultMatchedKeySource; key: Buffer }> {
  // Always reject malformed CREDENTIALS_ENCRYPTION_KEY immediately (never silently fall back)
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  const resolvedDedicated = tryResolveStrictDedicatedKey(rawDedicated, true);

  const candidates: Array<{ source: VaultMatchedKeySource; key: Buffer }> = [];
  const seenKeyHex = new Set<string>();
  const addCandidate = (source: VaultMatchedKeySource, secretMaterial: string) => {
    const key = getCachedScryptKey(secretMaterial);
    const hex = key.toString('hex');
    if (!seenKeyHex.has(hex)) {
      seenKeyHex.add(hex);
      candidates.push({ source, key });
    }
  };

  const projectId = getEffectiveProjectId(opts);

  // Active keys tried first in deterministic order, followed by bounded legacy rotation keys.
  if (resolvedDedicated) {
    addCandidate('dedicated_v1', resolvedDedicated.rawTrimmed);
  }

  // Historical Gemini fallback NEVER trimmed GEMINI_API_KEY and used `${base}:rankpilot-aes256:${projectId}`
  const currentGemini = readOptOrEnv(opts?.geminiKey, 'GEMINI_API_KEY');
  if (currentGemini !== undefined && currentGemini.length > 0) {
    addCandidate('gemini_v1', `${currentGemini}:rankpilot-aes256:${projectId}`);
  }

  const legacyDedicated = readOptOrEnv(opts?.legacyDedicatedKey, 'LEGACY_CREDENTIALS_ENCRYPTION_KEY');
  if (legacyDedicated && legacyDedicated.trim()) {
    addCandidate('legacy_dedicated_v1', legacyDedicated.trim());
  }

  const legacyGemini = readOptOrEnv(opts?.legacyGeminiKey, 'LEGACY_VAULT_GEMINI_KEY');
  if (legacyGemini !== undefined && legacyGemini.length > 0) {
    addCandidate('legacy_gemini_v1', `${legacyGemini}:rankpilot-aes256:${projectId}`);
  }

  if (candidates.length === 0 && !isProductionRuntime(opts)) {
    addCandidate('dev_fallback_v1', `rankpilot-dev-vault-key:rankpilot-aes256:${projectId}`);
  }

  return candidates;
}

function getV2CandidateKeys(
  opts?: VaultRuntimeOptions
): Map<string, { source: VaultMatchedKeySource; encKey: Buffer }> {
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  const resolvedDedicated = tryResolveStrictDedicatedKey(rawDedicated, true);

  const keyMap = new Map<string, { source: VaultMatchedKeySource; encKey: Buffer }>();
  if (resolvedDedicated) {
    keyMap.set(resolvedDedicated.keyId, {
      source: 'dedicated_v2',
      encKey: resolvedDedicated.encKey,
    });
  }

  const rawLegacyDedicated = readOptOrEnv(
    opts?.legacyDedicatedKey,
    'LEGACY_CREDENTIALS_ENCRYPTION_KEY'
  );
  if (rawLegacyDedicated && rawLegacyDedicated.trim()) {
    const resolvedLegacy = tryResolveStrictDedicatedKey(rawLegacyDedicated, false);
    if (resolvedLegacy && !keyMap.has(resolvedLegacy.keyId)) {
      keyMap.set(resolvedLegacy.keyId, {
        source: 'legacy_dedicated_v2',
        encKey: resolvedLegacy.encKey,
      });
    }
  }

  return keyMap;
}

/**
 * Encrypts secrets in explicit v2 AEAD format bound to Firebase project, database,
 * collection, document ID, and owner UID. Requires a valid canonical 32-byte
 * CREDENTIALS_ENCRYPTION_KEY and never silently falls back to v1.
 */
export function encryptSecretsV2(
  secrets: Record<string, string>,
  context: VaultAadContext,
  opts?: VaultRuntimeOptions
): string {
  const cleanSecrets = validateInputSecretsObject(secrets);
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  const resolved = tryResolveStrictDedicatedKey(rawDedicated, true);
  if (!resolved) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'CREDENTIALS_ENCRYPTION_KEY is required for v2 vault encryption.',
      500
    );
  }

  const aad = buildCanonicalV2Aad(resolved.keyId, context);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', resolved.encKey, iv);
  cipher.setAAD(aad);
  const plaintext = JSON.stringify(cleanSecrets);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  if (authTag.length !== 16) {
    throw new VaultError('VAULT_INVALID_CONFIG', 'Unexpected GCM authentication tag size.', 500);
  }
  return `v2:${resolved.keyId}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Legacy v1 encryption preserved strictly for disabled-migration compatibility mode
 * (`VAULT_V2_WRITES_ENABLED=false`) on existing v1 or non-v2 connections.
 * Preserves explicit v1 key source on compatibility updates and refuses dev fallback in production.
 */
export function encryptSecretsV1(
  secrets: Record<string, string>,
  opts?: VaultRuntimeOptions & { preferredKeySource?: 'gemini' | 'dedicated' }
): string {
  const cleanSecrets = validateInputSecretsObject(secrets);

  // If CREDENTIALS_ENCRYPTION_KEY is present and malformed, always fail closed immediately.
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  const resolvedDedicated = tryResolveStrictDedicatedKey(rawDedicated, true);

  const projectId = getEffectiveProjectId(opts);
  const currentGemini = readOptOrEnv(opts?.geminiKey, 'GEMINI_API_KEY');
  const hasUsableGemini = currentGemini !== undefined && currentGemini.trim().length > 0;

  let secretMaterial: string | null = null;
  if (opts?.preferredKeySource === 'dedicated') {
    if (!resolvedDedicated) {
      throw new VaultError(
        'VAULT_INVALID_CONFIG',
        'Dedicated encryption key is required to update credentials encrypted under the dedicated v1 key source.',
        500
      );
    }
    secretMaterial = resolvedDedicated.rawTrimmed;
  } else if (hasUsableGemini) {
    secretMaterial = `${currentGemini}:rankpilot-aes256:${projectId}`;
  } else if (resolvedDedicated) {
    secretMaterial = resolvedDedicated.rawTrimmed;
  } else if (!isProductionRuntime(opts)) {
    secretMaterial = `rankpilot-dev-vault-key:rankpilot-aes256:${projectId}`;
  }

  if (!secretMaterial) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'No valid encryption key is available in production to store credentials.',
      500
    );
  }

  const key = getCachedScryptKey(secretMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(cleanSecrets);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Default encryptSecrets preserves v1 compatibility unless explicit v2 mode and context
 * are requested via encryptSecretsV2 or `opts.mode === 'v2'`.
 */
export function encryptSecrets(
  secrets: Record<string, string>,
  opts?: VaultRuntimeOptions & {
    mode?: 'v1' | 'v2';
    context?: VaultAadContext;
    preferredKeySource?: 'gemini' | 'dedicated';
  }
): string {
  if (opts?.mode === 'v2') {
    if (!opts.context) {
      throw new VaultError(
        'VAULT_INVALID_CONTEXT',
        'Vault AAD context is required for v2 encryption.',
        500
      );
    }
    return encryptSecretsV2(secrets, opts.context, opts);
  }
  return encryptSecretsV1(secrets, opts);
}

export function decryptSecretsWithMeta<T = Record<string, string>>(
  payload: string,
  context?: VaultAadContext,
  opts?: VaultRuntimeOptions
): DecryptedSecretsResult<T> {
  if (typeof payload !== 'string' || !payload) {
    throw new VaultError('VAULT_MALFORMED_CIPHERTEXT', 'Encrypted credential payload is missing.', 400);
  }

  const parts = payload.split(':');
  const version = parts[0];

  if (version === 'v2') {
    if (parts.length !== 5) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Encrypted credential payload format is invalid.',
        400
      );
    }
    const [, keyId, ivB64, tagB64, ctB64] = parts;
    if (!V2_KEY_ID_RE.test(keyId)) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Encrypted credential payload key identifier is malformed.',
        400
      );
    }

    const iv = decodeCanonicalBase64(ivB64, 12);
    const authTag = decodeCanonicalBase64(tagB64, 16);
    const ciphertext = decodeCanonicalBase64(ctB64);
    if (!iv || !authTag || !ciphertext) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Encrypted credential payload contains invalid binary encoding.',
        400
      );
    }

    const aad = buildCanonicalV2Aad(keyId, context as VaultAadContext);
    const keyMap = getV2CandidateKeys(opts);
    const matched = keyMap.get(keyId);
    if (!matched) {
      throw new VaultError(
        'VAULT_UNKNOWN_KEY_ID',
        'Stored credentials use an unconfigured or unrecognized vault key identifier.',
        409
      );
    }

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', matched.encKey, iv);
      decipher.setAuthTag(authTag);
      decipher.setAAD(aad);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(decrypted) as unknown;
      const secrets = validatePlaintextSecretsObject<T>(parsed);
      return {
        secrets,
        version: 'v2',
        keyId,
        matchedSource: matched.source,
      };
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw new VaultError(
        'VAULT_DECRYPTION_FAILED',
        'Stored integration credentials could not be authenticated or decrypted with the active vault context.',
        409
      );
    }
  }

  if (version === 'v1') {
    if (parts.length !== 4) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Encrypted credential payload format is invalid.',
        400
      );
    }
    const [, ivB64, tagB64, ctB64] = parts;
    const iv = decodeCanonicalBase64(ivB64, 12);
    const authTag = decodeCanonicalBase64(tagB64, 16);
    const ciphertext = decodeCanonicalBase64(ctB64);
    if (!iv || !authTag || !ciphertext) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Encrypted credential payload contains invalid binary encoding.',
        400
      );
    }

    const candidates = getLegacyV1CandidateKeys(opts);
    if (candidates.length === 0) {
      throw new VaultError(
        'VAULT_INVALID_CONFIG',
        'No decryption key is configured in production for legacy v1 credentials.',
        500
      );
    }

    let lastPayloadError: VaultError | null = null;
    for (const candidate of candidates) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', candidate.key, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
          'utf8'
        );
        let parsed: unknown;
        try {
          parsed = JSON.parse(decrypted);
        } catch {
          throw new VaultError(
            'VAULT_INVALID_PAYLOAD',
            'Decrypted credential payload is not valid JSON.',
            500
          );
        }
        const secrets = validatePlaintextSecretsObject<T>(parsed);
        return {
          secrets,
          version: 'v1',
          matchedSource: candidate.source,
        };
      } catch (err) {
        if (err instanceof VaultError && err.code === 'VAULT_INVALID_PAYLOAD') {
          lastPayloadError = err;
          break;
        }
      }
    }

    if (lastPayloadError) {
      throw lastPayloadError;
    }

    throw new VaultError(
      'VAULT_DECRYPTION_FAILED',
      'Stored legacy integration credentials could not be decrypted with any configured key.',
      409
    );
  }

  throw new VaultError(
    'VAULT_UNKNOWN_VERSION',
    'Encrypted credential payload uses an unsupported vault version.',
    400
  );
}

export function decryptSecrets<T = Record<string, string>>(
  payload: string,
  context?: VaultAadContext,
  opts?: VaultRuntimeOptions
): T {
  return decryptSecretsWithMeta<T>(payload, context, opts).secrets;
}

/**
 * Pure, idempotent helper for migrating an authenticated v1 (or legacy-key v2)
 * ciphertext payload to v2 encrypted under the active dedicated key.
 * Does NOT execute automatically; used only by explicit controlled migration workflows and tests.
 */
export function migrateVaultCiphertextV1ToV2(
  payload: string,
  context: VaultAadContext,
  opts?: VaultRuntimeOptions
): VaultMigrationResult {
  const rawDedicated = readOptOrEnv(opts?.dedicatedKey, 'CREDENTIALS_ENCRYPTION_KEY');
  const resolvedActive = tryResolveStrictDedicatedKey(rawDedicated, true);
  if (!resolvedActive) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'A valid CREDENTIALS_ENCRYPTION_KEY is required before migrating vault credentials to v2.',
      500
    );
  }

  const verifiedContext = validateAadContext(context);
  const decrypted = decryptSecretsWithMeta<Record<string, string>>(payload, verifiedContext, opts);

  if (decrypted.version === 'v2' && decrypted.keyId === resolvedActive.keyId) {
    return {
      encryptedSecrets: payload,
      migrated: false,
      previousVersion: 'v2',
      version: 'v2',
      keyId: resolvedActive.keyId,
    };
  }

  const nextCiphertext = encryptSecretsV2(decrypted.secrets, verifiedContext, opts);
  return {
    encryptedSecrets: nextCiphertext,
    migrated: true,
    previousVersion: decrypted.version,
    version: 'v2',
    keyId: resolvedActive.keyId,
  };
}

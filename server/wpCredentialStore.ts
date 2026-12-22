import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  type FirebaseAdminErrorCode,
  type FirebaseAdminRuntimeOptions,
  getFirebaseAdminBinding,
  getFirebaseAdminStatus,
  validateFirebaseAdminConfig,
} from './firebaseAdmin.ts';
import {
  AuthoritativeReadinessError,
  DEFAULT_READINESS_TTL_MS,
  getDefaultAuthoritativeReadinessEngine,
  type AdminConnectivityProbeFn,
  type AuthoritativeReadinessConfig,
  type AuthoritativeReadinessEngine,
  type AuthoritativeReadinessRuntimeOptions,
  type AuthoritativeReadinessState,
  type BindingValidationInput,
  type ReadinessDimensionStatus,
  type RestrictedClientRuleVerifier,
} from './authoritativeReadiness.ts';
import { createDefaultRestrictedClientRuleVerifier } from './restrictedClientRuleVerifier.ts';
import {
  assertMaintenanceFencingInTransaction,
  preflightMaintenanceWriteCheck,
  type CredentialMaintenanceOptions,
} from './credentialMaintenance.ts';
import {
  VaultError,
  type VaultAadContext,
  type VaultMatchedKeySource,
  type VaultRuntimeOptions,
  decryptSecretsWithMeta,
  encryptSecrets,
  getCiphertextVersion,
  hasDedicatedEncryptionKey,
  isVaultConfigurationValid,
  isVaultV2WritesFlagEnabled,
} from './cryptoVault.ts';
import { getFirebaseConfig } from './firebaseAuth.ts';
import type { DetectedSeoPlugin, WpSecrets } from './wordpress.ts';

export type WpCredentialStorageMode = 'legacy' | 'authoritative';

export type WpCredentialStorageErrorCode =
  | 'WP_INVALID_STORAGE_MODE'
  | 'WP_STORAGE_MODE_NOT_AUTHORITATIVE'
  | 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
  | 'WP_READINESS_INVALID_CONFIG'
  | 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
  | 'WP_RULES_CUTOVER_UNVERIFIED'
  | 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE'
  | 'WP_READINESS_EXPIRED'
  | 'WP_READINESS_BACKOFF'
  | 'WP_READINESS_TIMEOUT'
  | 'WP_INVALID_WEBSITE_ID'
  | 'WP_AUTH_REQUIRED'
  | 'WP_FORBIDDEN'
  | 'WP_WEBSITE_NOT_FOUND'
  | 'WP_CONNECTION_NOT_FOUND'
  | 'WP_CREDENTIALS_MISSING'
  | 'WP_CONNECTION_OWNERSHIP_INVALID'
  | 'CONCURRENCY_METADATA_REQUIRED'
  | 'CONCURRENT_MODIFICATION'
  | 'TRACKING_KEY_CONFLICT'
  | 'WP_TRANSACTION_TOO_LARGE';

export class WpCredentialStoreError extends Error {
  readonly code: WpCredentialStorageErrorCode;
  readonly status: number;

  constructor(code: WpCredentialStorageErrorCode, message: string, status = 500) {
    super(message);
    this.name = 'WpCredentialStoreError';
    this.code = code;
    this.status = status;
  }
}

export interface ExactFirestoreTimestamp {
  seconds: number;
  nanoseconds: number;
}

export const SERVER_TIMESTAMP_SENTINEL = Symbol.for('rankpilot.firestore.serverTimestamp');
export const DELETE_FIELD_SENTINEL = Symbol.for('rankpilot.firestore.deleteField');

export interface AdminDocSnapshot<T = Record<string, unknown>> {
  exists: boolean;
  id: string;
  updateTime: ExactFirestoreTimestamp | null;
  data: T | null;
}

export interface AdminTransactionHandle {
  get<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<AdminDocSnapshot<T>>;
  set(collectionPath: string, docId: string, data: Record<string, unknown>): void;
  update(collectionPath: string, docId: string, data: Record<string, unknown>): void;
  delete(collectionPath: string, docId: string): void;
}

export interface AdminCredentialFirestoreAdapter {
  projectId: string;
  databaseId: string;
  getDoc<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<AdminDocSnapshot<T>>;
  runTransaction<R>(fn: (tx: AdminTransactionHandle) => Promise<R>): Promise<R>;
}

export interface WpCredentialStorageRuntimeOptions {
  /** Overrides process.env.WP_CREDENTIAL_STORAGE_MODE for isolated tests. */
  storageMode?: string;
  /** Overrides Firebase Admin runtime config for isolated tests. */
  adminRuntimeOptions?: FirebaseAdminRuntimeOptions;
  /** Optional synthetic Admin Firestore adapter for isolated unit/regression tests. */
  adminStore?: AdminCredentialFirestoreAdapter;
  /** Vault runtime options (isolated test overrides). */
  vaultRuntimeOptions?: VaultRuntimeOptions;
  /** Vault v2 write gate override. */
  vaultV2WritesEnabled?: boolean;
  /** Vault server-authoritative prerequisite override (non-production synthetic tests only). */
  vaultServerAuthoritativeReady?: boolean;
  /** Explicit non-production test override confirming connectivity probe succeeded against synthetic store. */
  adminConnectivityVerified?: boolean;
  /** Explicit non-production test override confirming Firestore rules cutover probe succeeded. */
  securityRulesCutoverVerified?: boolean;
  /** Optional isolated readiness engine instance (for serverless simulation tests). */
  readinessEngine?: AuthoritativeReadinessEngine;
  /** Readiness engine configuration and probe overrides. */
  readinessOptions?: AuthoritativeReadinessRuntimeOptions;
  /** Enforce full readiness engine verification even when using a non-production synthetic adminStore. */
  requireReadinessForSyntheticStore?: boolean;
  /** Durable credential maintenance & freeze options (C.3C). */
  maintenanceOptions?: CredentialMaintenanceOptions;
  /** Explicit Firebase config resolver override for tests. */
  getFirebaseConfig?: typeof getFirebaseConfig;
  /** Production mode override for isolated tests. */
  isProduction?: boolean;
}

export interface WpCredentialStorageHealthStatus {
  mode: WpCredentialStorageMode | 'invalid';
  configuredModeRaw: string;
  readinessState: AuthoritativeReadinessState;
  authoritativeModeRequested: boolean;
  adminConfigured: boolean;
  adminConfigValid: boolean;
  adminNamedDatabaseEnforced: boolean;
  adminConnectivityVerified: boolean;
  securityRulesCutoverVerified: boolean;
  clientRuleVerifierConfigured: boolean;
  clientRuleVerifierId: string | null;
  readinessFresh: boolean;
  readinessTtlMs: number;
  readinessExpiresAt: string | null;
  connectivityStatus: ReadinessDimensionStatus;
  clientRulesStatus: ReadinessDimensionStatus;
  authoritativeReady: boolean;
  statusCode:
    | 'ok'
    | 'WP_INVALID_STORAGE_MODE'
    | 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
    | 'WP_READINESS_INVALID_CONFIG'
    | 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
    | 'WP_RULES_CUTOVER_UNVERIFIED'
    | 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE'
    | 'WP_READINESS_EXPIRED'
    | 'WP_READINESS_BACKOFF'
    | 'WP_READINESS_TIMEOUT'
    | FirebaseAdminErrorCode;
}

export interface WpConnectionPublicMeta {
  ownerId: string;
  websiteId: string;
  siteUrl: string;
  wpUsername?: string;
  seoPlugin: DetectedSeoPlugin;
  hasWpAppPassword: boolean;
  hasWcKeys: boolean;
  encryptedSecrets?: unknown;
  status: string;
  lastSyncAt?: string;
  syncMessage?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WpConnectionSecretDoc {
  ownerId: string;
  websiteId: string;
  encryptedSecrets: string;
  vaultVersion?: 'v1' | 'v2';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AuthorizedWpConnectionRead {
  source: 'authoritative' | 'legacy';
  secrets: WpSecrets;
  connection: WpConnectionPublicMeta;
  websiteUpdateTime: ExactFirestoreTimestamp;
  connUpdateTime: ExactFirestoreTimestamp;
  secretUpdateTime: ExactFirestoreTimestamp | null;
  version: 'v1' | 'v2';
  matchedSource: VaultMatchedKeySource;
}

export interface AuthorizedConnectResult {
  connected: true;
  siteUrl: string;
  seoPlugin: DetectedSeoPlugin;
  wpVerified: boolean;
  wcVerified: boolean;
  message: string;
  storageSource: 'authoritative';
}

export interface AuthorizedWebsiteDeletionResult {
  ok: true;
  websiteId: string;
  deleted: {
    website: boolean;
    trackingKey: boolean;
    wpConnection: boolean;
    wpConnectionSecret: boolean;
  };
}

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const FIRESTORE_MAX_TX_WRITES = 500;

function isProductionRuntime(opts?: WpCredentialStorageRuntimeOptions): boolean {
  if (typeof opts?.isProduction === 'boolean') return opts.isProduction;
  if (typeof opts?.adminRuntimeOptions?.isProduction === 'boolean') {
    return opts.adminRuntimeOptions.isProduction;
  }
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production'
  );
}

export function assertValidDocId(id: unknown, label = 'documentId'): string {
  if (typeof id !== 'string' || !VALID_DOC_ID_RE.test(id)) {
    throw new WpCredentialStoreError(
      'WP_INVALID_WEBSITE_ID',
      `Invalid ${label} identifier.`,
      400
    );
  }
  return id;
}

export function assertValidUid(uid: unknown): string {
  if (typeof uid !== 'string' || !uid.trim() || uid.trim() !== uid || uid.length > 128) {
    throw new WpCredentialStoreError(
      'WP_AUTH_REQUIRED',
      'Authenticated Firebase user ID is required.',
      401
    );
  }
  return uid;
}

export function normalizeExactTimestamp(ts: unknown): ExactFirestoreTimestamp | null {
  if (!ts || typeof ts !== 'object') {
    return null;
  }
  const candidate = ts as { seconds?: unknown; nanoseconds?: unknown; _seconds?: unknown; _nanoseconds?: unknown };
  const rawSeconds = candidate.seconds ?? candidate._seconds;
  const rawNanos = candidate.nanoseconds ?? candidate._nanoseconds;
  if (
    typeof rawSeconds !== 'number' ||
    typeof rawNanos !== 'number' ||
    !Number.isInteger(rawSeconds) ||
    !Number.isInteger(rawNanos) ||
    rawSeconds < 0 ||
    rawNanos < 0 ||
    rawNanos >= 1_000_000_000
  ) {
    return null;
  }
  return {
    seconds: rawSeconds,
    nanoseconds: rawNanos,
  };
}

export function areExactTimestampsEqual(
  a: ExactFirestoreTimestamp | null,
  b: ExactFirestoreTimestamp | null
): boolean {
  if (!a || !b) return false;
  return a.seconds === b.seconds && a.nanoseconds === b.nanoseconds;
}

function assertExactTimestampMatch(
  expected: ExactFirestoreTimestamp,
  actualRaw: unknown,
  docLabel: string
): ExactFirestoreTimestamp {
  const actual = normalizeExactTimestamp(actualRaw);
  if (!actual) {
    throw new WpCredentialStoreError(
      'CONCURRENCY_METADATA_REQUIRED',
      `Could not verify ${docLabel} concurrency metadata (missing or invalid Firestore Timestamp). Reload and retry.`,
      409
    );
  }
  if (!areExactTimestampsEqual(expected, actual)) {
    throw new WpCredentialStoreError(
      'CONCURRENT_MODIFICATION',
      `${docLabel} was modified concurrently. Reload and try again.`,
      409
    );
  }
  return actual;
}

function areImmutableFieldValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const tsA = normalizeExactTimestamp(a);
  const tsB = normalizeExactTimestamp(b);
  if (tsA && tsB) {
    return areExactTimestampsEqual(tsA, tsB);
  }
  return false;
}

function resolveRawStorageMode(options?: WpCredentialStorageRuntimeOptions): string {
  const hasExplicit =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, 'storageMode');
  return String(
    hasExplicit ? options?.storageMode ?? '' : process.env.WP_CREDENTIAL_STORAGE_MODE ?? ''
  ).trim();
}

export function resolveWpCredentialStorageMode(
  options?: WpCredentialStorageRuntimeOptions
): WpCredentialStorageMode {
  const raw = resolveRawStorageMode(options);
  if (!raw || raw === 'legacy') {
    return 'legacy';
  }
  if (raw === 'authoritative') {
    return 'authoritative';
  }
  throw new WpCredentialStoreError(
    'WP_INVALID_STORAGE_MODE',
    `Unsupported WP_CREDENTIAL_STORAGE_MODE: "${raw}". Expected "legacy" or "authoritative".`,
    500
  );
}

function translateAdminWritePayload(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    if (v === SERVER_TIMESTAMP_SENTINEL) {
      out[k] = FieldValue.serverTimestamp();
    } else if (v === DELETE_FIELD_SENTINEL) {
      out[k] = FieldValue.delete();
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createRealAdminFirestoreAdapter(
  options?: WpCredentialStorageRuntimeOptions
): AdminCredentialFirestoreAdapter {
  const getCfg = options?.getFirebaseConfig ?? getFirebaseConfig;
  const firebaseCfg = getCfg();
  const mergedAdminOpts: FirebaseAdminRuntimeOptions = {
    projectId: firebaseCfg.projectId,
    databaseId: firebaseCfg.firestoreDatabaseId,
    ...(options?.adminRuntimeOptions || {}),
  };

  const binding = getFirebaseAdminBinding(mergedAdminOpts);
  const db: Firestore = binding.db;

  if (
    !binding.databaseId ||
    binding.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    db.databaseId !== binding.databaseId ||
    db.databaseId === DEFAULT_FIRESTORE_DATABASE_ID
  ) {
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Server-authoritative credential storage must bind to a named Firestore database.',
      500
    );
  }

  return {
    projectId: binding.projectId,
    databaseId: binding.databaseId,
    async getDoc<T = Record<string, unknown>>(
      collectionPath: string,
      docId: string
    ): Promise<AdminDocSnapshot<T>> {
      const snap = await db.collection(collectionPath).doc(docId).get();
      return {
        exists: snap.exists,
        id: snap.id,
        updateTime: snap.exists ? normalizeExactTimestamp(snap.updateTime) : null,
        data: snap.exists ? ((snap.data() as T | undefined) ?? null) : null,
      };
    },
    async runTransaction<R>(fn: (tx: AdminTransactionHandle) => Promise<R>): Promise<R> {
      return db.runTransaction(async (fsTx) => {
        const handle: AdminTransactionHandle = {
          async get<T = Record<string, unknown>>(
            collectionPath: string,
            docId: string
          ): Promise<AdminDocSnapshot<T>> {
            const ref = db.collection(collectionPath).doc(docId);
            const snap = await fsTx.get(ref);
            return {
              exists: snap.exists,
              id: snap.id,
              updateTime: snap.exists ? normalizeExactTimestamp(snap.updateTime) : null,
              data: snap.exists ? ((snap.data() as T | undefined) ?? null) : null,
            };
          },
          set(collectionPath: string, docId: string, data: Record<string, unknown>) {
            fsTx.set(db.collection(collectionPath).doc(docId), translateAdminWritePayload(data));
          },
          update(collectionPath: string, docId: string, data: Record<string, unknown>) {
            fsTx.update(db.collection(collectionPath).doc(docId), translateAdminWritePayload(data));
          },
          delete(collectionPath: string, docId: string) {
            fsTx.delete(db.collection(collectionPath).doc(docId));
          },
        };
        return fn(handle);
      });
    },
  };
}

function getReadinessEngineForStore(
  options?: WpCredentialStorageRuntimeOptions
): AuthoritativeReadinessEngine {
  return (
    options?.readinessEngine ??
    options?.adminRuntimeOptions?.readinessEngine ??
    getDefaultAuthoritativeReadinessEngine()
  );
}

function resolveReadinessRuntimeConfig(
  options?: WpCredentialStorageRuntimeOptions,
  firebaseCfg?: { projectId: string; firestoreDatabaseId: string } | null
): AuthoritativeReadinessConfig | undefined {
  const ro = options?.readinessOptions;
  const adminCfg = options?.adminRuntimeOptions?.readinessConfig;
  if (!ro && !adminCfg && !firebaseCfg) return undefined;
  return {
    ...(adminCfg || {}),
    ...(ro
      ? {
          ttlMs: ro.ttlMs,
          probeTimeoutMs: ro.probeTimeoutMs,
          backoffBaseMs: ro.backoffBaseMs,
          backoffMaxMs: ro.backoffMaxMs,
          now: ro.now,
          expectedProjectId: ro.expectedProjectId,
          expectedDatabaseId: ro.expectedDatabaseId,
        }
      : {}),
    ...(firebaseCfg && !ro?.expectedProjectId && !adminCfg?.expectedProjectId
      ? { expectedProjectId: firebaseCfg.projectId }
      : {}),
    ...(firebaseCfg && !ro?.expectedDatabaseId && !adminCfg?.expectedDatabaseId
      ? { expectedDatabaseId: firebaseCfg.firestoreDatabaseId }
      : {}),
  };
}

function detectProductionSyntheticBypass(
  options?: WpCredentialStorageRuntimeOptions
): boolean {
  if (!isProductionRuntime(options)) return false;
  return Boolean(
    options?.adminStore ||
      options?.adminConnectivityVerified === true ||
      options?.securityRulesCutoverVerified === true ||
      options?.vaultServerAuthoritativeReady === true ||
      options?.adminRuntimeOptions?.allowEmulatorForTest === true ||
      options?.readinessOptions?.connectivityProbe !== undefined ||
      options?.readinessOptions?.clientRuleVerifier?.isSynthetic === true
  );
}

function mergeAdminRuntimeOptionsForStore(
  options?: WpCredentialStorageRuntimeOptions,
  firebaseCfg?: { projectId: string; firestoreDatabaseId: string } | null
): FirebaseAdminRuntimeOptions | undefined {
  const readinessEngine = getReadinessEngineForStore(options);
  const readinessConfig = resolveReadinessRuntimeConfig(options, firebaseCfg);
  const base: FirebaseAdminRuntimeOptions = options?.adminRuntimeOptions
    ? {
        ...(firebaseCfg
          ? {
              projectId: firebaseCfg.projectId,
              databaseId: firebaseCfg.firestoreDatabaseId,
            }
          : {}),
        ...options.adminRuntimeOptions,
      }
    : firebaseCfg
      ? {
          projectId: firebaseCfg.projectId,
          databaseId: firebaseCfg.firestoreDatabaseId,
        }
      : {};
  return {
    ...base,
    ...(typeof options?.isProduction === 'boolean' &&
    base.isProduction === undefined
      ? { isProduction: options.isProduction }
      : {}),
    readinessEngine,
    ...(readinessConfig ? { readinessConfig } : {}),
  };
}

function buildBindingForReadiness(params: {
  options?: WpCredentialStorageRuntimeOptions;
  firebaseCfg: { projectId: string; firestoreDatabaseId: string } | null;
  mergedAdminOpts?: FirebaseAdminRuntimeOptions;
  isProd: boolean;
  hasSyntheticStore: boolean;
}): {
  binding: BindingValidationInput | null;
  adminConfigValid: boolean;
  adminNamedDatabaseEnforced: boolean;
  adminErrorCode: string | undefined;
} {
  const { options, firebaseCfg, mergedAdminOpts, isProd, hasSyntheticStore } = params;
  if (hasSyntheticStore && options?.adminStore) {
    return {
      binding: {
        appName: mergedAdminOpts?.appName || 'rankpilot-synthetic',
        projectId: options.adminStore.projectId,
        databaseId: options.adminStore.databaseId,
        credentialFingerprint: 'synthetic-admin-store',
        emulatorHost: null,
        expectedProjectId: firebaseCfg?.projectId,
        expectedDatabaseId: firebaseCfg?.firestoreDatabaseId,
        isProduction: isProd,
      },
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      adminErrorCode: 'ok',
    };
  }

  try {
    const validated = validateFirebaseAdminConfig(mergedAdminOpts);
    return {
      binding: {
        appName: validated.appName,
        projectId: validated.projectId,
        databaseId: validated.databaseId,
        credentialFingerprint: validated.credentialFingerprint,
        emulatorHost: validated.emulatorHost,
        expectedProjectId: isProd
          ? PRODUCTION_FIREBASE_PROJECT_ID
          : firebaseCfg?.projectId ?? validated.projectId,
        expectedDatabaseId: isProd
          ? PRODUCTION_FIREBASE_DATABASE_ID
          : firebaseCfg?.firestoreDatabaseId ?? validated.databaseId,
        isProduction: isProd,
      },
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      adminErrorCode: 'ok',
    };
  } catch (err) {
    const adminStatus = getFirebaseAdminStatus(mergedAdminOpts);
    const code =
      err instanceof FirebaseAdminError ? err.code : adminStatus.statusCode;
    return {
      binding: null,
      adminConfigValid: false,
      adminNamedDatabaseEnforced: adminStatus.namedDatabaseEnforced,
      adminErrorCode: code,
    };
  }
}

export async function verifyAuthoritativeRulesCutoverPrerequisites(params: {
  options?: WpCredentialStorageRuntimeOptions;
  probeSecretsDenied: () => Promise<boolean>;
  probeConnectionsClientWriteDenied: () => Promise<boolean>;
  verifierId?: string;
  isSynthetic?: boolean;
}): Promise<{
  verified: true;
  projectId: string;
  databaseId: string;
  verifiedAt: string;
  expiresAt: string;
}> {
  const getCfg = params.options?.getFirebaseConfig ?? getFirebaseConfig;
  const cfg = getCfg();
  const isProd = isProductionRuntime(params.options);
  if (isProd) {
    throw new WpCredentialStoreError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Legacy boolean client-rule callback verifiers are strictly forbidden in production.',
      503
    );
  }
  const engine = getReadinessEngineForStore(params.options);
  const runtimeConfig = resolveReadinessRuntimeConfig(params.options, cfg);
  const verifierId = params.verifierId ?? 'legacy_callback_client_probe';

  const verifier: RestrictedClientRuleVerifier = {
    verifierId,
    isConfigured: true,
    isSynthetic: Boolean(params.isSynthetic),
    verifyClientRulesCutover: async ({ projectId, databaseId, attemptId }) => {
      if (projectId !== cfg.projectId || databaseId !== cfg.firestoreDatabaseId) {
        throw new WpCredentialStoreError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          'Client security-rule probe project or database mismatch.',
          503
        );
      }
      const secretsDenied = await params.probeSecretsDenied().catch(() => false);
      const connectionsWriteDenied = await params
        .probeConnectionsClientWriteDenied()
        .catch(() => false);
      if (!secretsDenied || !connectionsWriteDenied) {
        throw new WpCredentialStoreError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          'Security rules cutover prerequisites could not be verified for authoritative credential storage.',
          503
        );
      }
      const nowFn = runtimeConfig?.now ?? Date.now;
      return {
        authContextType: 'verified_non_admin_client',
        projectId,
        databaseId,
        attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        verifierId,
        checkedAtMs: nowFn(),
      };
    },
  };

  try {
    const dim = await engine.verifyClientRules({
      binding: {
        projectId: cfg.projectId,
        databaseId: cfg.firestoreDatabaseId,
        expectedProjectId: cfg.projectId,
        expectedDatabaseId: cfg.firestoreDatabaseId,
        isProduction: isProd,
      },
      verifier,
      isProduction: isProd,
      runtimeConfig,
      bypassBackoffForTestProbe: Boolean(
        !isProd && !params.options?.readinessOptions && !params.options?.readinessEngine
      ),
    });
    return {
      verified: true,
      projectId: cfg.projectId,
      databaseId: cfg.firestoreDatabaseId,
      verifiedAt: dim.verifiedAt ?? new Date().toISOString(),
      expiresAt: dim.expiresAt ?? new Date(Date.now() + DEFAULT_READINESS_TTL_MS).toISOString(),
    };
  } catch (err) {
    if (err instanceof WpCredentialStoreError) {
      throw err;
    }
    if (err instanceof AuthoritativeReadinessError) {
      throw new WpCredentialStoreError(
        err.code as WpCredentialStorageErrorCode,
        err.message,
        err.status
      );
    }
    throw new WpCredentialStoreError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Security rules cutover prerequisites could not be verified for authoritative credential storage.',
      503
    );
  }
}

export function resetAuthoritativeRulesVerificationForTest(): void {
  getDefaultAuthoritativeReadinessEngine().invalidateAll('WP_RULES_CUTOVER_UNVERIFIED');
  getDefaultAuthoritativeReadinessEngine().resetForTest();
}

function mapReadinessError(err: unknown): never {
  if (err instanceof WpCredentialStoreError || err instanceof FirebaseAdminError) {
    throw err;
  }
  if (err instanceof AuthoritativeReadinessError) {
    if (err.code.startsWith('ADMIN_')) {
      throw new FirebaseAdminError(
        err.code as FirebaseAdminErrorCode,
        err.message,
        err.status
      );
    }
    throw new WpCredentialStoreError(
      err.code as WpCredentialStorageErrorCode,
      err.message,
      err.status
    );
  }
  throw new WpCredentialStoreError(
    'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
    'Server-authoritative storage readiness prerequisites could not be verified.',
    503
  );
}

function shouldEnforceReadinessEngine(options?: WpCredentialStorageRuntimeOptions): boolean {
  const isProd = isProductionRuntime(options);
  return Boolean(
    isProd ||
      options?.readinessEngine !== undefined ||
      options?.readinessOptions !== undefined ||
      options?.requireReadinessForSyntheticStore === true
  );
}

function validateAndResolveAuthoritativeAdapter(
  options?: WpCredentialStorageRuntimeOptions
): AdminCredentialFirestoreAdapter {
  const storageMode = resolveWpCredentialStorageMode(options);
  if (storageMode !== 'authoritative') {
    throw new WpCredentialStoreError(
      'WP_STORAGE_MODE_NOT_AUTHORITATIVE',
      'Authoritative credential store operation requested while WP_CREDENTIAL_STORAGE_MODE is not authoritative.',
      409
    );
  }

  const getCfg = options?.getFirebaseConfig ?? getFirebaseConfig;
  const firebaseCfg = getCfg();
  const isProd = isProductionRuntime(options);

  if (isProd && detectProductionSyntheticBypass(options)) {
    throw new WpCredentialStoreError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Synthetic test bypasses and adapters are strictly forbidden in production.',
      503
    );
  }

  if (options?.adminStore) {
    const store = options.adminStore;
    if (
      !store.databaseId ||
      store.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
      store.databaseId === 'default' ||
      store.databaseId !== firebaseCfg.firestoreDatabaseId
    ) {
      throw new FirebaseAdminError(
        'ADMIN_DATABASE_MISMATCH',
        'Credential store adapter must target the configured named Firestore database.',
        500
      );
    }
    if (!store.projectId || store.projectId !== firebaseCfg.projectId) {
      throw new FirebaseAdminError(
        'ADMIN_PROJECT_MISMATCH',
        'Credential store adapter projectId does not match configured Firebase project.',
        500
      );
    }
    return store;
  }

  return createRealAdminFirestoreAdapter(options);
}

function prepareAuthoritativeReadinessCheck(
  options: WpCredentialStorageRuntimeOptions | undefined,
  adapter: AdminCredentialFirestoreAdapter
) {
  const getCfg = options?.getFirebaseConfig ?? getFirebaseConfig;
  let firebaseCfg: { projectId: string; firestoreDatabaseId: string } | null = null;
  try {
    firebaseCfg = getCfg();
  } catch {
    firebaseCfg = null;
  }
  const isProd = isProductionRuntime(options);

  if (isProd && detectProductionSyntheticBypass(options)) {
    throw new WpCredentialStoreError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Synthetic test bypasses and adapters are strictly forbidden in production.',
      503
    );
  }

  if (
    !adapter.databaseId ||
    adapter.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    adapter.databaseId === 'default'
  ) {
    throw new FirebaseAdminError(
      'ADMIN_DEFAULT_DATABASE_FORBIDDEN',
      'Default Firestore database is forbidden for authoritative credential storage.',
      500
    );
  }
  if (firebaseCfg && adapter.projectId !== firebaseCfg.projectId) {
    throw new FirebaseAdminError(
      'ADMIN_PROJECT_MISMATCH',
      'Credential store adapter projectId mismatch.',
      500
    );
  }
  if (firebaseCfg && adapter.databaseId !== firebaseCfg.firestoreDatabaseId) {
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Credential store adapter databaseId mismatch.',
      500
    );
  }

  const mergedAdminOpts = mergeAdminRuntimeOptionsForStore(options, firebaseCfg);
  const hasSyntheticStore = Boolean(!isProd && options?.adminStore);
  const bindingInfo = buildBindingForReadiness({
    options,
    firebaseCfg,
    mergedAdminOpts,
    isProd,
    hasSyntheticStore,
  });

  const engine = getReadinessEngineForStore(options);
  const runtimeConfig = resolveReadinessRuntimeConfig(options, firebaseCfg);
  const clientRuleVerifier =
    options?.readinessOptions?.clientRuleVerifier ??
    createDefaultRestrictedClientRuleVerifier();

  let connectivityProbe: AdminConnectivityProbeFn | undefined =
    options?.readinessOptions?.connectivityProbe;
  if (!connectivityProbe && clientRuleVerifier.isConfigured && !hasSyntheticStore) {
    // Only create a live Firestore read probe when a configured client-rule verifier is also present.
    connectivityProbe = async () => {
      await adapter.getDoc('_rankpilot_health', 'connectivity_probe');
    };
  }

  return {
    engine,
    params: {
      storageMode: 'authoritative' as const,
      adminConfigValid: bindingInfo.adminConfigValid,
      adminNamedDatabaseEnforced: bindingInfo.adminNamedDatabaseEnforced,
      adminErrorCode: bindingInfo.adminErrorCode,
      binding: bindingInfo.binding,
      connectivityProbe,
      clientRuleVerifier,
      isProduction: isProd,
      syntheticBypassAttempted: detectProductionSyntheticBypass(options),
      runtimeConfig,
    },
  };
}

async function enforceAuthoritativeReadinessGate(
  options: WpCredentialStorageRuntimeOptions | undefined,
  adapter: AdminCredentialFirestoreAdapter,
  stage: 'entry' | 'pre_commit'
): Promise<void> {
  if (!shouldEnforceReadinessEngine(options)) {
    return;
  }

  const prepared = prepareAuthoritativeReadinessCheck(options, adapter);
  try {
    if (stage === 'entry') {
      await prepared.engine.ensureReady(prepared.params);
    } else {
      await prepared.engine.revalidateBeforeCommit({
        ...prepared.params,
        allowReprobeBeforeCommit: options?.readinessOptions?.allowReprobeBeforeCommit === true,
      });
    }
  } catch (err) {
    mapReadinessError(err);
  }
}

/**
 * Purely synchronous readiness freshness check executed INSIDE `adapter.runTransaction`
 * immediately before staging `tx.set` / `tx.update` / `tx.delete`. Performs ZERO network calls.
 */
function assertAuthoritativeReadinessInsideTransaction(
  options: WpCredentialStorageRuntimeOptions | undefined,
  adapter: AdminCredentialFirestoreAdapter
): void {
  if (!shouldEnforceReadinessEngine(options)) {
    return;
  }

  const prepared = prepareAuthoritativeReadinessCheck(options, adapter);
  try {
    prepared.engine.assertFreshInsideTransaction(prepared.params);
  } catch (err) {
    mapReadinessError(err);
  }
}

function resolveEffectiveMaintenanceOptions(
  options?: WpCredentialStorageRuntimeOptions
): CredentialMaintenanceOptions {
  const isProd = isProductionRuntime(options);
  let firebaseCfg: { projectId: string; firestoreDatabaseId: string } | null = null;
  try {
    firebaseCfg = (options?.getFirebaseConfig ?? getFirebaseConfig)();
  } catch {
    firebaseCfg = null;
  }
  return {
    isProduction: isProd,
    expectedProjectId: isProd ? PRODUCTION_FIREBASE_PROJECT_ID : firebaseCfg?.projectId,
    expectedDatabaseId: isProd ? PRODUCTION_FIREBASE_DATABASE_ID : firebaseCfg?.firestoreDatabaseId,
    ...(options?.maintenanceOptions || {}),
  };
}

export async function preflightAuthoritativeMaintenanceForWrite(
  options?: WpCredentialStorageRuntimeOptions
) {
  const adapter = validateAndResolveAuthoritativeAdapter(options);
  await enforceAuthoritativeReadinessGate(options, adapter, 'entry');
  return preflightMaintenanceWriteCheck({
    adapter,
    options: resolveEffectiveMaintenanceOptions(options),
  });
}

export function getWpCredentialStorageStatus(
  options?: WpCredentialStorageRuntimeOptions
): WpCredentialStorageHealthStatus {
  const configuredModeRaw = resolveRawStorageMode(options);
  let mode: WpCredentialStorageMode;
  try {
    mode = resolveWpCredentialStorageMode(options);
  } catch {
    return {
      mode: 'invalid',
      configuredModeRaw,
      readinessState: 'invalid_config',
      authoritativeModeRequested: false,
      adminConfigured: false,
      adminConfigValid: false,
      adminNamedDatabaseEnforced: false,
      adminConnectivityVerified: false,
      securityRulesCutoverVerified: false,
      clientRuleVerifierConfigured: false,
      clientRuleVerifierId: null,
      readinessFresh: false,
      readinessTtlMs: DEFAULT_READINESS_TTL_MS,
      readinessExpiresAt: null,
      connectivityStatus: 'unverified',
      clientRulesStatus: 'unverified',
      authoritativeReady: false,
      statusCode: 'WP_INVALID_STORAGE_MODE',
    };
  }

  const authoritativeModeRequested = mode === 'authoritative';
  let firebaseCfg: { projectId: string; firestoreDatabaseId: string } | null = null;
  try {
    const getCfg = options?.getFirebaseConfig ?? getFirebaseConfig;
    firebaseCfg = getCfg();
  } catch {
    firebaseCfg = null;
  }

  const mergedAdminOpts = mergeAdminRuntimeOptionsForStore(options, firebaseCfg);
  const adminStatus = getFirebaseAdminStatus(mergedAdminOpts);
  const isProd = isProductionRuntime(options);
  const syntheticBypassAttempted = detectProductionSyntheticBypass(options);

  const hasSyntheticStore =
    !isProd &&
    Boolean(
      options?.adminStore &&
        firebaseCfg &&
        options.adminStore.databaseId &&
        options.adminStore.databaseId !== DEFAULT_FIRESTORE_DATABASE_ID &&
        options.adminStore.databaseId === firebaseCfg.firestoreDatabaseId &&
        options.adminStore.projectId === firebaseCfg.projectId
    );

  const adminConfigured = adminStatus.configured || hasSyntheticStore;
  const adminConfigValid =
    !syntheticBypassAttempted && (adminStatus.configValid || hasSyntheticStore);
  const adminNamedDatabaseEnforced =
    (adminStatus.namedDatabaseEnforced && (adminStatus.configValid || !adminConfigured)) ||
    hasSyntheticStore;

  const bindingInfo = buildBindingForReadiness({
    options,
    firebaseCfg,
    mergedAdminOpts,
    isProd,
    hasSyntheticStore,
  });

  const engine = getReadinessEngineForStore(options);
  const runtimeConfig = resolveReadinessRuntimeConfig(options, firebaseCfg);
  const clientRuleVerifier =
    options?.readinessOptions?.clientRuleVerifier ??
    createDefaultRestrictedClientRuleVerifier();

  const engineSnap = engine.getSnapshot({
    storageMode: mode,
    adminConfigValid: bindingInfo.adminConfigValid,
    adminNamedDatabaseEnforced: bindingInfo.adminNamedDatabaseEnforced,
    adminErrorCode: bindingInfo.adminErrorCode ?? adminStatus.statusCode,
    binding: bindingInfo.binding,
    clientRuleVerifier,
    isProduction: isProd,
    syntheticBypassAttempted,
    runtimeConfig,
  });

  const syntheticConnOverride = Boolean(
    !isProd && hasSyntheticStore && options?.adminConnectivityVerified === true
  );
  const syntheticRulesOverride = Boolean(
    !isProd && options?.securityRulesCutoverVerified === true
  );

  const adminConnectivityVerified = Boolean(
    !syntheticBypassAttempted &&
      (engineSnap.connectivity.verified || syntheticConnOverride)
  );
  const securityRulesCutoverVerified = Boolean(
    !syntheticBypassAttempted &&
      (engineSnap.clientRules.verified || syntheticRulesOverride)
  );

  if (!authoritativeModeRequested) {
    return {
      mode: 'legacy',
      configuredModeRaw,
      readinessState: 'legacy_disabled',
      authoritativeModeRequested: false,
      adminConfigured: adminStatus.configured,
      adminConfigValid: adminStatus.configValid,
      adminNamedDatabaseEnforced: adminStatus.namedDatabaseEnforced,
      adminConnectivityVerified: engineSnap.connectivity.verified,
      securityRulesCutoverVerified: engineSnap.clientRules.verified,
      clientRuleVerifierConfigured: clientRuleVerifier.isConfigured,
      clientRuleVerifierId: clientRuleVerifier.isConfigured
        ? clientRuleVerifier.verifierId
        : null,
      readinessFresh: false,
      readinessTtlMs: engineSnap.ttlMs,
      readinessExpiresAt: null,
      connectivityStatus: engineSnap.connectivity.status,
      clientRulesStatus: engineSnap.clientRules.status,
      authoritativeReady: false,
      statusCode: 'ok',
    };
  }

  let realConfigPasses = hasSyntheticStore;
  if (!hasSyntheticStore && adminConfigured && adminConfigValid) {
    try {
      validateFirebaseAdminConfig(mergedAdminOpts);
      realConfigPasses = true;
    } catch {
      realConfigPasses = false;
    }
  }

  const authoritativeReady = Boolean(
    !syntheticBypassAttempted &&
      authoritativeModeRequested &&
      adminConfigured &&
      adminConfigValid &&
      adminNamedDatabaseEnforced &&
      realConfigPasses &&
      adminConnectivityVerified &&
      securityRulesCutoverVerified &&
      engineSnap.state !== 'invalid_config'
  );

  let statusCode: WpCredentialStorageHealthStatus['statusCode'] = 'ok';
  if (syntheticBypassAttempted) {
    statusCode = 'WP_STORAGE_PREREQUISITES_UNAVAILABLE';
  } else if (engineSnap.statusCode === 'WP_READINESS_INVALID_CONFIG') {
    statusCode = 'WP_READINESS_INVALID_CONFIG';
  } else if (!adminConfigured || !adminConfigValid || !realConfigPasses) {
    statusCode =
      adminStatus.statusCode !== 'ok'
        ? adminStatus.statusCode
        : 'WP_STORAGE_PREREQUISITES_UNAVAILABLE';
  } else if (!adminConnectivityVerified) {
    if (
      engineSnap.connectivity.status === 'expired' ||
      engineSnap.statusCode === 'WP_READINESS_EXPIRED'
    ) {
      statusCode = 'WP_READINESS_EXPIRED';
    } else if (engineSnap.statusCode === 'WP_READINESS_BACKOFF') {
      statusCode = 'WP_READINESS_BACKOFF';
    } else if (engineSnap.statusCode === 'WP_READINESS_TIMEOUT') {
      statusCode = 'WP_READINESS_TIMEOUT';
    } else {
      statusCode = 'WP_ADMIN_CONNECTIVITY_UNVERIFIED';
    }
  } else if (!securityRulesCutoverVerified) {
    if (
      engineSnap.clientRules.status === 'expired' ||
      engineSnap.statusCode === 'WP_READINESS_EXPIRED'
    ) {
      statusCode = 'WP_READINESS_EXPIRED';
    } else if (engineSnap.statusCode === 'WP_READINESS_BACKOFF') {
      statusCode = 'WP_READINESS_BACKOFF';
    } else if (engineSnap.statusCode === 'WP_READINESS_TIMEOUT') {
      statusCode = 'WP_READINESS_TIMEOUT';
    } else {
      statusCode = 'WP_RULES_CUTOVER_UNVERIFIED';
    }
  }

  const readinessState: AuthoritativeReadinessState = authoritativeReady
    ? 'ready'
    : engineSnap.state;

  return {
    mode: 'authoritative',
    configuredModeRaw,
    readinessState,
    authoritativeModeRequested: true,
    adminConfigured,
    adminConfigValid,
    adminNamedDatabaseEnforced,
    adminConnectivityVerified,
    securityRulesCutoverVerified,
    clientRuleVerifierConfigured: clientRuleVerifier.isConfigured,
    clientRuleVerifierId: engineSnap.clientRuleVerifierId,
    readinessFresh: authoritativeReady ? engineSnap.fresh || syntheticConnOverride : false,
    readinessTtlMs: engineSnap.ttlMs,
    readinessExpiresAt: authoritativeReady ? engineSnap.expiresAt : null,
    connectivityStatus: engineSnap.connectivity.status,
    clientRulesStatus: engineSnap.clientRules.status,
    authoritativeReady,
    statusCode,
  };
}

function buildCollectionVaultContext(params: {
  projectId: string;
  databaseId: string;
  collection: 'wpConnections' | 'wpConnectionSecrets';
  websiteId: string;
  ownerId: string;
}): VaultAadContext {
  return {
    projectId: params.projectId,
    databaseId: params.databaseId,
    collection: params.collection,
    documentId: params.websiteId,
    ownerId: params.ownerId,
  };
}

function resolveEffectiveVaultState(options?: WpCredentialStorageRuntimeOptions) {
  const vaultOpts = options?.vaultRuntimeOptions;
  const requested = options?.vaultV2WritesEnabled ?? isVaultV2WritesFlagEnabled();
  const isProd = isProductionRuntime(options);
  const storageStatus = getWpCredentialStorageStatus(options);
  const serverReady =
    !isProd && options?.vaultServerAuthoritativeReady !== undefined
      ? options.vaultServerAuthoritativeReady === true
      : storageStatus.authoritativeReady;
  const dedicatedValid = hasDedicatedEncryptionKey(vaultOpts);
  const configValid = isVaultConfigurationValid({
    ...vaultOpts,
    v2WritesEnabled: requested,
    serverAuthoritativeReady: serverReady,
  });
  const effectiveV2WritesEnabled = Boolean(requested && serverReady && dedicatedValid);
  return {
    vaultOpts,
    requested,
    serverReady,
    dedicatedValid,
    configValid,
    effectiveV2WritesEnabled,
  };
}

function assertDocOwnership(
  data: { ownerId?: unknown; websiteId?: unknown } | null,
  uid: string,
  websiteId: string,
  errorMessage: string
): void {
  if (
    !data ||
    typeof data.ownerId !== 'string' ||
    !data.ownerId.trim() ||
    data.ownerId !== uid ||
    typeof data.websiteId !== 'string' ||
    !data.websiteId.trim() ||
    data.websiteId !== websiteId
  ) {
    throw new WpCredentialStoreError('WP_CONNECTION_OWNERSHIP_INVALID', errorMessage, 403);
  }
}

interface ParentWebsiteSnapshotCheck {
  snap: AdminDocSnapshot<{ ownerId?: unknown; trackingId?: unknown; createdAt?: unknown }>;
  updateTime: ExactFirestoreTimestamp;
  trackingId: string | undefined;
  createdAt: unknown;
}

async function assertWebsiteOwnershipWithMeta(
  adapter: AdminCredentialFirestoreAdapter,
  uid: string,
  websiteId: string,
  forbiddenMessage: string
): Promise<ParentWebsiteSnapshotCheck> {
  const websiteSnap = await adapter.getDoc<{
    ownerId?: unknown;
    trackingId?: unknown;
    createdAt?: unknown;
  }>('websites', websiteId);
  if (
    !websiteSnap.exists ||
    !websiteSnap.data ||
    typeof websiteSnap.data.ownerId !== 'string' ||
    !websiteSnap.data.ownerId.trim() ||
    websiteSnap.data.ownerId !== uid
  ) {
    throw new WpCredentialStoreError('WP_FORBIDDEN', forbiddenMessage, 403);
  }
  const updateTime = normalizeExactTimestamp(websiteSnap.updateTime);
  if (!updateTime) {
    throw new WpCredentialStoreError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Could not verify parent website concurrency metadata (missing or invalid updateTime). Reload and retry.',
      409
    );
  }
  return {
    snap: websiteSnap,
    updateTime,
    trackingId:
      typeof websiteSnap.data.trackingId === 'string' ? websiteSnap.data.trackingId : undefined,
    createdAt: websiteSnap.data.createdAt,
  };
}

async function assertTxWebsiteUnchanged(
  tx: AdminTransactionHandle,
  params: {
    uid: string;
    websiteId: string;
    expectedUpdateTime: ExactFirestoreTimestamp;
    expectedTrackingId?: string;
    expectedCreatedAt?: unknown;
    forbiddenMessage: string;
  }
): Promise<void> {
  const txWebsite = await tx.get<{
    ownerId?: unknown;
    trackingId?: unknown;
    createdAt?: unknown;
  }>('websites', params.websiteId);

  if (!txWebsite.exists || !txWebsite.data) {
    throw new WpCredentialStoreError(
      'CONCURRENT_MODIFICATION',
      'Parent website was deleted concurrently during operation. Reload and retry.',
      409
    );
  }
  if (
    typeof txWebsite.data.ownerId !== 'string' ||
    !txWebsite.data.ownerId.trim() ||
    txWebsite.data.ownerId !== params.uid
  ) {
    throw new WpCredentialStoreError('WP_FORBIDDEN', params.forbiddenMessage, 403);
  }
  assertExactTimestampMatch(params.expectedUpdateTime, txWebsite.updateTime, 'websites');
  if (
    params.expectedTrackingId !== undefined &&
    txWebsite.data.trackingId !== params.expectedTrackingId
  ) {
    throw new WpCredentialStoreError(
      'CONCURRENT_MODIFICATION',
      'Parent website tracking identity changed concurrently. Reload and retry.',
      409
    );
  }
  if (
    params.expectedCreatedAt !== undefined &&
    !areImmutableFieldValuesEqual(params.expectedCreatedAt, txWebsite.data.createdAt)
  ) {
    throw new WpCredentialStoreError(
      'CONCURRENT_MODIFICATION',
      'Parent website creation metadata changed concurrently (recreated website detected). Reload and retry.',
      409
    );
  }
}

/**
 * Fail-closed dual-read transition lookup for server-authoritative mode:
 * 1. If `wpConnectionSecrets/{websiteId}` exists, ONLY reads & decrypts it
 *    (bound to `'wpConnectionSecrets'` AAD). Never falls back to legacy on error.
 * 2. If `wpConnectionSecrets/{websiteId}` does NOT exist, allows authorized
 *    read-only compatibility from legacy `wpConnections/{websiteId}.encryptedSecrets`
 *    (bound to `'wpConnections'` AAD) WITHOUT auto-migrating or writing.
 * 3. If metadata exists without a secret document or legacy ciphertext, throws a
 *    structured `WP_CREDENTIALS_MISSING` error while preserving metadata.
 */
export async function readAuthorizedConnection(params: {
  uid: string;
  websiteId: string;
  options?: WpCredentialStorageRuntimeOptions;
}): Promise<AuthorizedWpConnectionRead> {
  const uid = assertValidUid(params.uid);
  const websiteId = assertValidDocId(params.websiteId, 'websiteId');
  const adapter = validateAndResolveAuthoritativeAdapter(params.options);
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'entry');

  const websiteCheck = await assertWebsiteOwnershipWithMeta(
    adapter,
    uid,
    websiteId,
    'You do not have permission to access WordPress credentials for this website.'
  );

  const connSnap = await adapter.getDoc<WpConnectionPublicMeta>('wpConnections', websiteId);
  if (!connSnap.exists || !connSnap.data) {
    throw new WpCredentialStoreError(
      'WP_CONNECTION_NOT_FOUND',
      'WordPress/WooCommerce connection not configured for this website.',
      404
    );
  }
  assertDocOwnership(
    connSnap.data,
    uid,
    websiteId,
    'Connection ownership verification failed for this website.'
  );
  const connUpdateTime = normalizeExactTimestamp(connSnap.updateTime);
  if (!connUpdateTime) {
    throw new WpCredentialStoreError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
      409
    );
  }

  const secretSnap = await adapter.getDoc<WpConnectionSecretDoc>(
    'wpConnectionSecrets',
    websiteId
  );
  const vaultState = resolveEffectiveVaultState(params.options);

  if (secretSnap.exists) {
    assertDocOwnership(
      secretSnap.data,
      uid,
      websiteId,
      'Private WordPress credential ownership verification failed for this website.'
    );
    const secretUpdateTime = normalizeExactTimestamp(secretSnap.updateTime);
    if (!secretUpdateTime) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify private credential concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }
    const rawSecretCipher = secretSnap.data?.encryptedSecrets;
    if (typeof rawSecretCipher !== 'string' || !rawSecretCipher.trim()) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Stored private WordPress credentials are missing or corrupted.',
        409
      );
    }
    const decrypted = decryptSecretsWithMeta<WpSecrets>(
      rawSecretCipher,
      buildCollectionVaultContext({
        projectId: adapter.projectId,
        databaseId: adapter.databaseId,
        collection: 'wpConnectionSecrets',
        websiteId,
        ownerId: uid,
      }),
      vaultState.vaultOpts
    );
    return {
      source: 'authoritative',
      secrets: decrypted.secrets,
      connection: connSnap.data,
      websiteUpdateTime: websiteCheck.updateTime,
      connUpdateTime,
      secretUpdateTime,
      version: decrypted.version,
      matchedSource: decrypted.matchedSource,
    };
  }

  // Legacy read-only fallback strictly when private secret document does NOT exist
  const rawLegacyCipher = connSnap.data.encryptedSecrets;
  if (typeof rawLegacyCipher === 'string' && rawLegacyCipher.trim()) {
    const decrypted = decryptSecretsWithMeta<WpSecrets>(
      rawLegacyCipher,
      buildCollectionVaultContext({
        projectId: adapter.projectId,
        databaseId: adapter.databaseId,
        collection: 'wpConnections',
        websiteId,
        ownerId: uid,
      }),
      vaultState.vaultOpts
    );
    return {
      source: 'legacy',
      secrets: decrypted.secrets,
      connection: connSnap.data,
      websiteUpdateTime: websiteCheck.updateTime,
      connUpdateTime,
      secretUpdateTime: null,
      version: decrypted.version,
      matchedSource: decrypted.matchedSource,
    };
  }

  throw new WpCredentialStoreError(
    'WP_CREDENTIALS_MISSING',
    'Stored WordPress credentials are missing and must be re-connected.',
    409
  );
}

/**
 * Three-stage atomic credential save/update for `POST /api/wordpress/connect`:
 * Stage 1: Snapshot read & ownership/concurrency/decryption checks outside transaction.
 * Stage 2: External WordPress REST verification & ciphertext generation outside transaction.
 * Stage 3: `runTransaction` re-reading all 3 docs, asserting exact `seconds`/`nanoseconds`
 *          Timestamp equality, and atomically writing `wpConnections` (NO `encryptedSecrets`)
 *          plus `wpConnectionSecrets`.
 */
export async function saveAuthorizedConnection(params: {
  uid: string;
  websiteId: string;
  siteUrl: string;
  wpUsername?: string;
  wpAppPassword?: string;
  wcConsumerKey?: string;
  wcConsumerSecret?: string;
  verifyWordPressConnection: (input: {
    siteUrl: string;
    secrets: WpSecrets;
  }) => Promise<{
    normalizedSiteUrl: string;
    seoPlugin: DetectedSeoPlugin;
    wpVerified: boolean;
    wcVerified: boolean;
    message: string;
  }>;
  options?: WpCredentialStorageRuntimeOptions;
}): Promise<AuthorizedConnectResult> {
  const uid = assertValidUid(params.uid);
  const websiteId = assertValidDocId(params.websiteId, 'websiteId');
  const adapter = validateAndResolveAuthoritativeAdapter(params.options);
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'entry');
  const maintOpts = resolveEffectiveMaintenanceOptions(params.options);
  const maintenanceLease = await preflightMaintenanceWriteCheck({
    adapter,
    options: maintOpts,
  });

  // Stage 1: Snapshot reads & fail-closed preflight
  const stage1Website = await assertWebsiteOwnershipWithMeta(
    adapter,
    uid,
    websiteId,
    'You do not have permission to manage WordPress credentials for this website.'
  );

  const stage1Conn = await adapter.getDoc<WpConnectionPublicMeta>('wpConnections', websiteId);
  let stage1ConnTime: ExactFirestoreTimestamp | null = null;
  if (stage1Conn.exists) {
    assertDocOwnership(
      stage1Conn.data,
      uid,
      websiteId,
      'Connection ownership verification failed for this website.'
    );
    stage1ConnTime = normalizeExactTimestamp(stage1Conn.updateTime);
    if (!stage1ConnTime) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }
  }

  const stage1Secret = await adapter.getDoc<WpConnectionSecretDoc>(
    'wpConnectionSecrets',
    websiteId
  );
  let stage1SecretTime: ExactFirestoreTimestamp | null = null;
  if (stage1Secret.exists) {
    assertDocOwnership(
      stage1Secret.data,
      uid,
      websiteId,
      'Private credential ownership verification failed for this website.'
    );
    stage1SecretTime = normalizeExactTimestamp(stage1Secret.updateTime);
    if (!stage1SecretTime) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify private credential concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }
  }

  const vaultState = resolveEffectiveVaultState(params.options);
  let prevSecrets: WpSecrets = {
    wpUsername: '',
    wpAppPassword: '',
    wcConsumerKey: '',
    wcConsumerSecret: '',
  };
  let existingVersion: 'v1' | 'v2' | 'unknown' | null = null;
  let preferredV1KeySource: 'gemini' | 'dedicated' = 'gemini';

  if (stage1Secret.exists) {
    const rawSecretCipher = stage1Secret.data?.encryptedSecrets;
    if (typeof rawSecretCipher !== 'string' || !rawSecretCipher.trim()) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Existing private WordPress credentials are missing or corrupted and cannot be overwritten.',
        409
      );
    }
    existingVersion = getCiphertextVersion(rawSecretCipher);
    const decryptedMeta = decryptSecretsWithMeta<WpSecrets>(
      rawSecretCipher,
      buildCollectionVaultContext({
        projectId: adapter.projectId,
        databaseId: adapter.databaseId,
        collection: 'wpConnectionSecrets',
        websiteId,
        ownerId: uid,
      }),
      vaultState.vaultOpts
    );
    prevSecrets = decryptedMeta.secrets;
    if (
      decryptedMeta.matchedSource === 'dedicated_v1' ||
      decryptedMeta.matchedSource === 'legacy_dedicated_v1'
    ) {
      preferredV1KeySource = 'dedicated';
    }
  } else if (stage1Conn.exists) {
    const rawLegacyCipher = stage1Conn.data?.encryptedSecrets;
    if (typeof rawLegacyCipher === 'string' && rawLegacyCipher.trim()) {
      existingVersion = getCiphertextVersion(rawLegacyCipher);
      const decryptedMeta = decryptSecretsWithMeta<WpSecrets>(
        rawLegacyCipher,
        buildCollectionVaultContext({
          projectId: adapter.projectId,
          databaseId: adapter.databaseId,
          collection: 'wpConnections',
          websiteId,
          ownerId: uid,
        }),
        vaultState.vaultOpts
      );
      prevSecrets = decryptedMeta.secrets;
      if (
        decryptedMeta.matchedSource === 'dedicated_v1' ||
        decryptedMeta.matchedSource === 'legacy_dedicated_v1'
      ) {
        preferredV1KeySource = 'dedicated';
      }
    } else if (rawLegacyCipher !== undefined) {
      throw new VaultError(
        'VAULT_MALFORMED_CIPHERTEXT',
        'Existing WordPress connection has malformed encrypted credentials and cannot be overwritten.',
        409
      );
    } else {
      throw new WpCredentialStoreError(
        'WP_CREDENTIALS_MISSING',
        'Existing WordPress connection is missing its private credential record. Disconnect cleanly before re-connecting.',
        409
      );
    }
  }

  if (vaultState.requested && !vaultState.effectiveV2WritesEnabled) {
    throw new VaultError(
      !vaultState.dedicatedValid
        ? 'VAULT_INVALID_CONFIG'
        : 'VAULT_V2_PREREQUISITES_UNAVAILABLE',
      'v2 credential encryption cannot be activated until a valid canonical 256-bit CREDENTIALS_ENCRYPTION_KEY and server-authoritative storage prerequisites are ready.',
      503
    );
  }

  if (existingVersion === 'v2' && !vaultState.effectiveV2WritesEnabled) {
    throw new VaultError(
      'VAULT_V2_DOWNGRADE_BLOCKED',
      'Existing v2 encrypted credentials cannot be downgraded to v1 while v2 vault writes are disabled.',
      503
    );
  }

  if (!vaultState.configValid) {
    throw new VaultError(
      'VAULT_INVALID_CONFIG',
      'Vault encryption key configuration is invalid or unavailable for credential storage.',
      500
    );
  }

  // Stage 2: External verification & encryption OUTSIDE transaction
  const mergedSecrets: WpSecrets = {
    wpUsername: (params.wpUsername || prevSecrets.wpUsername || '').trim(),
    wpAppPassword: (params.wpAppPassword || prevSecrets.wpAppPassword || '').trim(),
    wcConsumerKey: (params.wcConsumerKey || prevSecrets.wcConsumerKey || '').trim(),
    wcConsumerSecret: (params.wcConsumerSecret || prevSecrets.wcConsumerSecret || '').trim(),
  };

  const check = await params.verifyWordPressConnection({
    siteUrl: params.siteUrl,
    secrets: mergedSecrets,
  });

  const secretContext = buildCollectionVaultContext({
    projectId: adapter.projectId,
    databaseId: adapter.databaseId,
    collection: 'wpConnectionSecrets',
    websiteId,
    ownerId: uid,
  });

  const encrypted = vaultState.effectiveV2WritesEnabled
    ? encryptSecrets(mergedSecrets as unknown as Record<string, string>, {
        ...vaultState.vaultOpts,
        mode: 'v2',
        context: secretContext,
      })
    : encryptSecrets(mergedSecrets as unknown as Record<string, string>, {
        ...vaultState.vaultOpts,
        mode: 'v1',
        preferredKeySource: preferredV1KeySource,
      });

  const nowIso = new Date().toISOString().slice(0, 64);
  const normalizedSiteUrl = check.normalizedSiteUrl.slice(0, 500);

  // Revalidate authoritative readiness after Stage 2 external WordPress verification before committing.
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'pre_commit');

  // Stage 3: Atomic commit inside Firestore Admin transaction with nanosecond OCC
  await adapter.runTransaction(async (tx) => {
    await assertTxWebsiteUnchanged(tx, {
      uid,
      websiteId,
      expectedUpdateTime: stage1Website.updateTime,
      expectedTrackingId: stage1Website.trackingId,
      expectedCreatedAt: stage1Website.createdAt,
      forbiddenMessage: 'You do not have permission to manage WordPress credentials for this website.',
    });

    const txConn = await tx.get<WpConnectionPublicMeta>('wpConnections', websiteId);
    if (!stage1Conn.exists) {
      if (txConn.exists) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'WordPress connection was created concurrently. Reload and retry.',
          409
        );
      }
    } else {
      if (!txConn.exists || !txConn.data) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'WordPress connection was removed concurrently. Reload and retry.',
          409
        );
      }
      assertDocOwnership(
        txConn.data,
        uid,
        websiteId,
        'Connection ownership verification failed during transaction.'
      );
      assertExactTimestampMatch(stage1ConnTime!, txConn.updateTime, 'wpConnections');
    }

    const txSecret = await tx.get<WpConnectionSecretDoc>('wpConnectionSecrets', websiteId);
    if (!stage1Secret.exists) {
      if (txSecret.exists) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Private WordPress credential record was created concurrently. Reload and retry.',
          409
        );
      }
    } else {
      if (!txSecret.exists || !txSecret.data) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Private WordPress credential record was modified concurrently. Reload and retry.',
          409
        );
      }
      assertDocOwnership(
        txSecret.data,
        uid,
        websiteId,
        'Private credential ownership verification failed during transaction.'
      );
      assertExactTimestampMatch(
        stage1SecretTime!,
        txSecret.updateTime,
        'wpConnectionSecrets'
      );
    }

    // Re-check maintenance fencing & readiness freshness inside transaction before staging writes.
    await assertMaintenanceFencingInTransaction(tx, maintenanceLease, maintOpts);
    assertAuthoritativeReadinessInsideTransaction(params.options, adapter);

    // Write public metadata WITHOUT encryptedSecrets (also cleans any legacy field)
    tx.set('wpConnections', websiteId, {
      ownerId: uid,
      websiteId,
      siteUrl: normalizedSiteUrl,
      wpUsername: mergedSecrets.wpUsername.slice(0, 120),
      seoPlugin: check.seoPlugin,
      hasWpAppPassword: Boolean(mergedSecrets.wpUsername && mergedSecrets.wpAppPassword),
      hasWcKeys: Boolean(mergedSecrets.wcConsumerKey && mergedSecrets.wcConsumerSecret),
      status: 'connected',
      lastSyncAt: nowIso,
      syncMessage: check.message.slice(0, 500),
      createdAt:
        txConn.exists && txConn.data?.createdAt !== undefined
          ? txConn.data.createdAt
          : SERVER_TIMESTAMP_SENTINEL,
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
    });

    // Write private ciphertext separately in wpConnectionSecrets
    tx.set('wpConnectionSecrets', websiteId, {
      ownerId: uid,
      websiteId,
      encryptedSecrets: encrypted,
      vaultVersion: vaultState.effectiveV2WritesEnabled ? 'v2' : 'v1',
      createdAt:
        txSecret.exists && txSecret.data?.createdAt !== undefined
          ? txSecret.data.createdAt
          : SERVER_TIMESTAMP_SENTINEL,
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
    });
  });

  return {
    connected: true,
    siteUrl: normalizedSiteUrl,
    seoPlugin: check.seoPlugin,
    wpVerified: check.wpVerified,
    wcVerified: check.wcVerified,
    message: check.message,
    storageSource: 'authoritative',
  };
}

/**
 * Status-only metadata update after `POST /api/wordpress/import`.
 * Enforces exact nanosecond OCC on `wpConnections/{websiteId}` and NEVER
 * touches or auto-migrates `wpConnectionSecrets` or legacy `encryptedSecrets`.
 */
export async function updateConnectionStatusAfterImport(params: {
  uid: string;
  websiteId: string;
  expectedWebsiteUpdateTime?: ExactFirestoreTimestamp;
  expectedConnUpdateTime: ExactFirestoreTimestamp;
  lastSyncAt: string;
  seoPlugin: DetectedSeoPlugin;
  syncMessage: string;
  options?: WpCredentialStorageRuntimeOptions;
}): Promise<void> {
  const uid = assertValidUid(params.uid);
  const websiteId = assertValidDocId(params.websiteId, 'websiteId');
  const adapter = validateAndResolveAuthoritativeAdapter(params.options);
  const maintOpts = resolveEffectiveMaintenanceOptions(params.options);
  const maintenanceLease = await preflightMaintenanceWriteCheck({
    adapter,
    options: maintOpts,
  });
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'pre_commit');

  await adapter.runTransaction(async (tx) => {
    if (params.expectedWebsiteUpdateTime) {
      await assertTxWebsiteUnchanged(tx, {
        uid,
        websiteId,
        expectedUpdateTime: params.expectedWebsiteUpdateTime,
        forbiddenMessage: 'You do not have permission to update WordPress connection status.',
      });
    } else {
      const txWebsite = await tx.get<{ ownerId?: unknown }>('websites', websiteId);
      if (
        !txWebsite.exists ||
        !txWebsite.data ||
        typeof txWebsite.data.ownerId !== 'string' ||
        !txWebsite.data.ownerId.trim() ||
        txWebsite.data.ownerId !== uid
      ) {
        throw new WpCredentialStoreError(
          'WP_FORBIDDEN',
          'You do not have permission to update WordPress connection status.',
          403
        );
      }
    }

    const txConn = await tx.get<WpConnectionPublicMeta>('wpConnections', websiteId);
    if (!txConn.exists || !txConn.data) {
      throw new WpCredentialStoreError(
        'CONCURRENT_MODIFICATION',
        'WordPress connection no longer exists. Reload and retry.',
        409
      );
    }
    assertDocOwnership(
      txConn.data,
      uid,
      websiteId,
      'Connection ownership verification failed during import status update.'
    );
    assertExactTimestampMatch(
      params.expectedConnUpdateTime,
      txConn.updateTime,
      'wpConnections'
    );

    await assertMaintenanceFencingInTransaction(tx, maintenanceLease, maintOpts);
    assertAuthoritativeReadinessInsideTransaction(params.options, adapter);

    tx.update('wpConnections', websiteId, {
      status: 'connected',
      lastSyncAt: params.lastSyncAt.slice(0, 64),
      seoPlugin: params.seoPlugin,
      syncMessage: params.syncMessage.slice(0, 500),
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
    });
  });
}

/**
 * Atomic disconnect for `DELETE /api/wordpress/disconnect`:
 * Verifies ownership & exact Firestore Timestamp OCC on parent `websites`,
 * `wpConnections`, and `wpConnectionSecrets`, and atomically deletes both in a single transaction.
 */
export async function disconnectAuthorizedConnection(params: {
  uid: string;
  websiteId: string;
  options?: WpCredentialStorageRuntimeOptions;
}): Promise<{ ok: true; deleted: boolean }> {
  const uid = assertValidUid(params.uid);
  const websiteId = assertValidDocId(params.websiteId, 'websiteId');
  const adapter = validateAndResolveAuthoritativeAdapter(params.options);
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'entry');
  const maintOpts = resolveEffectiveMaintenanceOptions(params.options);
  const maintenanceLease = await preflightMaintenanceWriteCheck({
    adapter,
    options: maintOpts,
  });

  const stage1Website = await assertWebsiteOwnershipWithMeta(
    adapter,
    uid,
    websiteId,
    'You do not have permission to disconnect this website.'
  );

  const stage1Conn = await adapter.getDoc<WpConnectionPublicMeta>('wpConnections', websiteId);
  const stage1Secret = await adapter.getDoc<WpConnectionSecretDoc>(
    'wpConnectionSecrets',
    websiteId
  );

  if (!stage1Conn.exists && !stage1Secret.exists) {
    return { ok: true, deleted: false };
  }

  let stage1ConnTime: ExactFirestoreTimestamp | null = null;
  if (stage1Conn.exists) {
    assertDocOwnership(
      stage1Conn.data,
      uid,
      websiteId,
      'Connection ownership verification failed for disconnect.'
    );
    stage1ConnTime = normalizeExactTimestamp(stage1Conn.updateTime);
    if (!stage1ConnTime) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }
  }

  let stage1SecretTime: ExactFirestoreTimestamp | null = null;
  if (stage1Secret.exists) {
    assertDocOwnership(
      stage1Secret.data,
      uid,
      websiteId,
      'Private credential ownership verification failed for disconnect.'
    );
    stage1SecretTime = normalizeExactTimestamp(stage1Secret.updateTime);
    if (!stage1SecretTime) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify private credential concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }
  }

  await enforceAuthoritativeReadinessGate(params.options, adapter, 'pre_commit');

  await adapter.runTransaction(async (tx) => {
    await assertTxWebsiteUnchanged(tx, {
      uid,
      websiteId,
      expectedUpdateTime: stage1Website.updateTime,
      expectedTrackingId: stage1Website.trackingId,
      expectedCreatedAt: stage1Website.createdAt,
      forbiddenMessage: 'You do not have permission to disconnect this website.',
    });

    const txConn = await tx.get<WpConnectionPublicMeta>('wpConnections', websiteId);
    if (!stage1Conn.exists) {
      if (txConn.exists) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Connection changed concurrently during disconnect. Reload and retry.',
          409
        );
      }
    } else {
      if (!txConn.exists || !txConn.data) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Connection changed concurrently during disconnect. Reload and retry.',
          409
        );
      }
      assertDocOwnership(
        txConn.data,
        uid,
        websiteId,
        'Connection ownership verification failed during disconnect.'
      );
      assertExactTimestampMatch(stage1ConnTime!, txConn.updateTime, 'wpConnections');
    }

    const txSecret = await tx.get<WpConnectionSecretDoc>('wpConnectionSecrets', websiteId);
    if (!stage1Secret.exists) {
      if (txSecret.exists) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Private credentials changed concurrently during disconnect. Reload and retry.',
          409
        );
      }
    } else {
      if (!txSecret.exists || !txSecret.data) {
        throw new WpCredentialStoreError(
          'CONCURRENT_MODIFICATION',
          'Private credentials changed concurrently during disconnect. Reload and retry.',
          409
        );
      }
      assertDocOwnership(
        txSecret.data,
        uid,
        websiteId,
        'Private credential ownership verification failed during disconnect.'
      );
      assertExactTimestampMatch(
        stage1SecretTime!,
        txSecret.updateTime,
        'wpConnectionSecrets'
      );
    }

    if (txSecret.exists || txConn.exists) {
      await assertMaintenanceFencingInTransaction(tx, maintenanceLease, maintOpts);
      assertAuthoritativeReadinessInsideTransaction(params.options, adapter);
    }

    if (txSecret.exists) {
      tx.delete('wpConnectionSecrets', websiteId);
    }
    if (txConn.exists) {
      tx.delete('wpConnections', websiteId);
    }
  });

  return { ok: true, deleted: true };
}

/**
 * Atomic server-authoritative website deletion:
 * Deletes `websites/{websiteId}`, verified `trackingKeys/{website.trackingId}`,
 * verified `wpConnections/{websiteId}`, and verified `wpConnectionSecrets/{websiteId}`
 * in one bounded Firestore transaction so credentials are never orphaned and
 * delete-and-recreate ownership attacks cannot occur.
 */
export async function deleteWebsiteServerAuthoritative(params: {
  uid: string;
  websiteId: string;
  options?: WpCredentialStorageRuntimeOptions;
}): Promise<AuthorizedWebsiteDeletionResult> {
  const uid = assertValidUid(params.uid);
  const websiteId = assertValidDocId(params.websiteId, 'websiteId');
  const adapter = validateAndResolveAuthoritativeAdapter(params.options);
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'entry');
  const maintOpts = resolveEffectiveMaintenanceOptions(params.options);
  const maintenanceLease = await preflightMaintenanceWriteCheck({
    adapter,
    options: maintOpts,
  });
  await enforceAuthoritativeReadinessGate(params.options, adapter, 'pre_commit');

  return adapter.runTransaction(async (tx) => {
    const websiteSnap = await tx.get<{ ownerId?: unknown; trackingId?: unknown }>(
      'websites',
      websiteId
    );
    if (!websiteSnap.exists || !websiteSnap.data) {
      throw new WpCredentialStoreError('WP_WEBSITE_NOT_FOUND', 'Website not found.', 404);
    }
    if (
      typeof websiteSnap.data.ownerId !== 'string' ||
      !websiteSnap.data.ownerId.trim() ||
      websiteSnap.data.ownerId !== uid
    ) {
      throw new WpCredentialStoreError(
        'WP_FORBIDDEN',
        'You do not have permission to delete this website.',
        403
      );
    }
    if (!normalizeExactTimestamp(websiteSnap.updateTime)) {
      throw new WpCredentialStoreError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Could not verify parent website concurrency metadata (missing or invalid updateTime). Reload and retry.',
        409
      );
    }

    const deleteOps: Array<{ collection: string; docId: string }> = [
      { collection: 'websites', docId: websiteId },
    ];

    let trackingKeyDeleted = false;
    const rawTrackingId = websiteSnap.data.trackingId;
    if (typeof rawTrackingId === 'string' && rawTrackingId.trim()) {
      if (!VALID_DOC_ID_RE.test(rawTrackingId)) {
        throw new WpCredentialStoreError(
          'TRACKING_KEY_CONFLICT',
          'Website trackingId is malformed and cannot be safely verified for deletion.',
          409
        );
      }
      const trackingSnap = await tx.get<{
        ownerId?: unknown;
        websiteId?: unknown;
        trackingId?: unknown;
      }>('trackingKeys', rawTrackingId);
      if (trackingSnap.exists && trackingSnap.data) {
        if (
          trackingSnap.data.ownerId !== uid ||
          trackingSnap.data.websiteId !== websiteId
        ) {
          throw new WpCredentialStoreError(
            'TRACKING_KEY_CONFLICT',
            'Tracking key ownership or website association does not match this website.',
            409
          );
        }
        deleteOps.push({ collection: 'trackingKeys', docId: rawTrackingId });
        trackingKeyDeleted = true;
      }
    }

    const connSnap = await tx.get<WpConnectionPublicMeta>('wpConnections', websiteId);
    let connDeleted = false;
    if (connSnap.exists && connSnap.data) {
      assertDocOwnership(
        connSnap.data,
        uid,
        websiteId,
        'Linked WordPress connection ownership verification failed during website deletion.'
      );
      deleteOps.push({ collection: 'wpConnections', docId: websiteId });
      connDeleted = true;
    }

    const secretSnap = await tx.get<WpConnectionSecretDoc>(
      'wpConnectionSecrets',
      websiteId
    );
    let secretDeleted = false;
    if (secretSnap.exists && secretSnap.data) {
      assertDocOwnership(
        secretSnap.data,
        uid,
        websiteId,
        'Linked private credential ownership verification failed during website deletion.'
      );
      deleteOps.push({ collection: 'wpConnectionSecrets', docId: websiteId });
      secretDeleted = true;
    }

    if (deleteOps.length > FIRESTORE_MAX_TX_WRITES) {
      throw new WpCredentialStoreError(
        'WP_TRANSACTION_TOO_LARGE',
        'Deletion exceeded Firestore transaction operation bounds.',
        500
      );
    }

    await assertMaintenanceFencingInTransaction(tx, maintenanceLease, maintOpts);
    assertAuthoritativeReadinessInsideTransaction(params.options, adapter);

    for (const op of deleteOps) {
      tx.delete(op.collection, op.docId);
    }

    return {
      ok: true,
      websiteId,
      deleted: {
        website: true,
        trackingKey: trackingKeyDeleted,
        wpConnection: connDeleted,
        wpConnectionSecret: secretDeleted,
      },
    };
  });
}

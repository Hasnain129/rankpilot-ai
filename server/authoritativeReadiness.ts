export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';
export const EXPECTED_PRODUCTION_PROJECT_ID = 'gen-lang-client-0459883385';
export const EXPECTED_PRODUCTION_DATABASE_ID =
  'ai-studio-2b954cbc-9b3e-4ce8-a9f5-4602e7604441';

export const DEFAULT_READINESS_TTL_MS = 60_000;
export const MIN_READINESS_TTL_MS = 5_000;
export const MAX_READINESS_TTL_MS = 300_000;

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const MIN_PROBE_TIMEOUT_MS = 250;
export const MAX_PROBE_TIMEOUT_MS = 15_000;

export const DEFAULT_BACKOFF_BASE_MS = 2_000;
export const MIN_BACKOFF_BASE_MS = 250;
export const MAX_BACKOFF_BASE_MS = 30_000;

export const DEFAULT_BACKOFF_MAX_MS = 60_000;
export const MIN_BACKOFF_MAX_MS = 1_000;
export const MAX_BACKOFF_MAX_MS = 300_000;

export type AuthoritativeReadinessState =
  | 'legacy_disabled'
  | 'invalid_config'
  | 'unverified'
  | 'verifying'
  | 'expired'
  | 'degraded_backoff'
  | 'ready';

export type ReadinessDimensionStatus =
  | 'unverified'
  | 'verifying'
  | 'verified'
  | 'expired'
  | 'failed';

export type AuthoritativeReadinessErrorCode =
  | 'WP_INVALID_STORAGE_MODE'
  | 'WP_STORAGE_MODE_NOT_AUTHORITATIVE'
  | 'WP_READINESS_INVALID_CONFIG'
  | 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
  | 'WP_ADMIN_CONNECTIVITY_UNVERIFIED'
  | 'WP_RULES_CUTOVER_UNVERIFIED'
  | 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE'
  | 'WP_READINESS_EXPIRED'
  | 'WP_READINESS_BACKOFF'
  | 'WP_READINESS_TIMEOUT'
  | 'ADMIN_CONNECTIVITY_FAILED'
  | 'ADMIN_PROJECT_MISMATCH'
  | 'ADMIN_DATABASE_MISMATCH'
  | 'ADMIN_DEFAULT_DATABASE_FORBIDDEN';

export class AuthoritativeReadinessError extends Error {
  readonly code: AuthoritativeReadinessErrorCode;
  readonly status: number;

  constructor(
    code: AuthoritativeReadinessErrorCode,
    message: string,
    status = 503
  ) {
    super(message);
    this.name = 'AuthoritativeReadinessError';
    this.code = code;
    this.status = status;
  }
}

export interface BoundReadinessContext {
  appName: string;
  projectId: string;
  databaseId: string;
  credentialFingerprint: string;
  emulatorHost: string | null;
  verifierId: string;
}

export interface AdminConnectivityProbeContext {
  projectId: string;
  databaseId: string;
  attemptId: string;
  signal: AbortSignal;
}

export type AdminConnectivityProbeFn = (
  ctx: AdminConnectivityProbeContext
) => Promise<void>;

export interface RestrictedClientRuleProbeContext {
  projectId: string;
  databaseId: string;
  attemptId: string;
  signal: AbortSignal;
}

export interface RestrictedClientRuleProbeEvidence {
  /** Must strictly confirm an authenticated, email-verified non-admin client context. */
  authContextType: 'verified_non_admin_client';
  /** Target Firebase project ID bound to the verification context. */
  projectId: string;
  /** Target named Firestore database ID bound to the verification context. */
  databaseId: string;
  /** Single-use verification attempt identifier matching the engine-issued attemptId. */
  attemptId: string;
  /** Direct read/write to wpConnectionSecrets denied (403 PERMISSION_DENIED). */
  wpConnectionSecretsDenied: boolean;
  /** Direct create/update/delete on wpConnections denied (403 PERMISSION_DENIED). */
  wpConnectionsClientWriteDenied: boolean;
  /** Direct read/list/write/delete on systemMaintenance denied (403 PERMISSION_DENIED). */
  systemMaintenanceDenied?: boolean;
  /** Stable verifier identifier matching the registered RestrictedClientRuleVerifier. */
  verifierId: string;
  /** Wall/synthetic timestamp (ms) when the probe completed. */
  checkedAtMs: number;
}

export interface RestrictedClientRuleVerifier {
  readonly verifierId: string;
  readonly isConfigured: boolean;
  /** Synthetic test verifiers must be explicitly marked so production rejects them fail-closed. */
  readonly isSynthetic?: boolean;
  verifyClientRulesCutover(
    ctx: RestrictedClientRuleProbeContext
  ): Promise<RestrictedClientRuleProbeEvidence>;
}

export interface AuthoritativeReadinessConfig {
  ttlMs?: number;
  probeTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
}

export interface ReadinessDimensionSnapshot {
  status: ReadinessDimensionStatus;
  verified: boolean;
  verifiedAtMs: number | null;
  verifiedAt: string | null;
  expiresAtMs: number | null;
  expiresAt: string | null;
  lastAttemptAtMs: number | null;
  lastFailureAtMs: number | null;
  consecutiveFailures: number;
  nextRetryAtMs: number | null;
  lastErrorCode: string | null;
}

export interface ClientRuleDimensionSnapshot extends ReadinessDimensionSnapshot {
  verifierConfigured: boolean;
  verifierId: string | null;
  systemMaintenanceDenied: boolean;
}

export interface AuthoritativeReadinessSnapshot {
  state: AuthoritativeReadinessState;
  storageMode: 'legacy' | 'authoritative' | 'invalid';
  authoritativeReady: boolean;
  fresh: boolean;
  statusCode: string;
  ttlMs: number;
  expiresAtMs: number | null;
  expiresAt: string | null;
  remainingTtlMs: number;
  projectId: string | null;
  databaseId: string | null;
  adminConfigValid: boolean;
  adminNamedDatabaseEnforced: boolean;
  clientRuleVerifierConfigured: boolean;
  clientRuleVerifierId: string | null;
  connectivity: ReadinessDimensionSnapshot;
  clientRules: ClientRuleDimensionSnapshot;
}

export interface AuthoritativeReadinessRuntimeOptions {
  ttlMs?: number;
  probeTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  connectivityProbe?: AdminConnectivityProbeFn;
  clientRuleVerifier?: RestrictedClientRuleVerifier;
  allowReprobeBeforeCommit?: boolean;
}

interface DimensionRecord {
  verified: boolean;
  verifiedAtMs: number | null;
  expiresAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastFailureAtMs: number | null;
  consecutiveFailures: number;
  nextRetryAtMs: number | null;
  lastErrorCode: string | null;
  inFlightCount: number;
  verifierId: string | null;
  systemMaintenanceDeniedVerified: boolean;
  lastAcceptedCheckedAtMs: number | null;
  usedAttemptIds: Set<string>;
  epoch: number;
}

function createEmptyDimension(): DimensionRecord {
  return {
    verified: false,
    verifiedAtMs: null,
    expiresAtMs: null,
    lastAttemptAtMs: null,
    lastFailureAtMs: null,
    consecutiveFailures: 0,
    nextRetryAtMs: null,
    lastErrorCode: null,
    inFlightCount: 0,
    verifierId: null,
    systemMaintenanceDeniedVerified: false,
    lastAcceptedCheckedAtMs: null,
    usedAttemptIds: new Set<string>(),
    epoch: 0,
  };
}

export function validateReadinessTtlMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_READINESS_TTL_MS;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_READINESS_TTL_MS ||
    raw > MAX_READINESS_TTL_MS
  ) {
    throw new AuthoritativeReadinessError(
      'WP_READINESS_INVALID_CONFIG',
      `Readiness TTL must be an integer between ${MIN_READINESS_TTL_MS}ms and ${MAX_READINESS_TTL_MS}ms.`,
      500
    );
  }
  return raw;
}

export function validateProbeTimeoutMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_PROBE_TIMEOUT_MS;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_PROBE_TIMEOUT_MS ||
    raw > MAX_PROBE_TIMEOUT_MS
  ) {
    throw new AuthoritativeReadinessError(
      'WP_READINESS_INVALID_CONFIG',
      `Probe timeout must be an integer between ${MIN_PROBE_TIMEOUT_MS}ms and ${MAX_PROBE_TIMEOUT_MS}ms.`,
      500
    );
  }
  return raw;
}

export function validateBackoffBounds(
  rawBase: unknown,
  rawMax: unknown
): { backoffBaseMs: number; backoffMaxMs: number } {
  const backoffBaseMs =
    rawBase === undefined ? DEFAULT_BACKOFF_BASE_MS : Number(rawBase);
  const backoffMaxMs =
    rawMax === undefined ? DEFAULT_BACKOFF_MAX_MS : Number(rawMax);

  if (
    !Number.isFinite(backoffBaseMs) ||
    !Number.isInteger(backoffBaseMs) ||
    backoffBaseMs < MIN_BACKOFF_BASE_MS ||
    backoffBaseMs > MAX_BACKOFF_BASE_MS
  ) {
    throw new AuthoritativeReadinessError(
      'WP_READINESS_INVALID_CONFIG',
      `Backoff base duration must be an integer between ${MIN_BACKOFF_BASE_MS}ms and ${MAX_BACKOFF_BASE_MS}ms.`,
      500
    );
  }

  if (
    !Number.isFinite(backoffMaxMs) ||
    !Number.isInteger(backoffMaxMs) ||
    backoffMaxMs < MIN_BACKOFF_MAX_MS ||
    backoffMaxMs > MAX_BACKOFF_MAX_MS ||
    backoffMaxMs < backoffBaseMs
  ) {
    throw new AuthoritativeReadinessError(
      'WP_READINESS_INVALID_CONFIG',
      `Backoff max duration must be an integer between ${backoffBaseMs}ms and ${MAX_BACKOFF_MAX_MS}ms.`,
      500
    );
  }

  return { backoffBaseMs, backoffMaxMs };
}

export function createDefaultUnavailableClientRuleVerifier(): RestrictedClientRuleVerifier {
  return {
    verifierId: 'unconfigured_phase_c3b_pending',
    isConfigured: false,
    verifyClientRulesCutover: async () => {
      throw new AuthoritativeReadinessError(
        'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE',
        'Restricted client security-rule verifier is not configured yet (pending Phase C.3B).',
        503
      );
    },
  };
}

export interface ClientRuleProbeEvidenceExpectation {
  expectedVerifierId: string;
  projectId: string;
  databaseId: string;
  attemptId: string;
  attemptStartedAtMs?: number;
  completedAtMs?: number;
  lastAcceptedCheckedAtMs?: number | null;
  usedAttemptIds?: ReadonlySet<string>;
  requireSystemMaintenanceDenied?: boolean;
}

const MAX_CLIENT_PROBE_CLOCK_SKEW_BEFORE_MS = 1_000;
const MAX_CLIENT_PROBE_CLOCK_SKEW_FUTURE_MS = 5_000;

export function validateClientRuleProbeEvidence(
  evidence: unknown,
  expectation: string | ClientRuleProbeEvidenceExpectation
): RestrictedClientRuleProbeEvidence {
  const expected: ClientRuleProbeEvidenceExpectation =
    typeof expectation === 'string'
      ? {
          expectedVerifierId: expectation,
          projectId: '',
          databaseId: '',
          attemptId: '',
        }
      : expectation;

  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client security-rule probe returned malformed evidence.',
      503
    );
  }
  const candidate = evidence as Partial<RestrictedClientRuleProbeEvidence>;
  if (candidate.authContextType !== 'verified_non_admin_client') {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification requires a verified non-admin user client authorization context.',
      503
    );
  }
  if (
    typeof candidate.verifierId !== 'string' ||
    !candidate.verifierId.trim() ||
    candidate.verifierId !== expected.expectedVerifierId
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence verifierId mismatch.',
      503
    );
  }

  const projectId = typeof candidate.projectId === 'string' ? candidate.projectId.trim() : '';
  const databaseId = typeof candidate.databaseId === 'string' ? candidate.databaseId.trim() : '';
  const attemptId = typeof candidate.attemptId === 'string' ? candidate.attemptId.trim() : '';

  if (
    !projectId ||
    projectId !== candidate.projectId ||
    (expected.projectId && projectId !== expected.projectId)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence projectId mismatch or missing.',
      503
    );
  }
  if (
    !databaseId ||
    databaseId !== candidate.databaseId ||
    databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    databaseId.toLowerCase() === 'default' ||
    (expected.databaseId && databaseId !== expected.databaseId)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence databaseId mismatch or invalid.',
      503
    );
  }
  if (
    !attemptId ||
    attemptId !== candidate.attemptId ||
    (expected.attemptId && attemptId !== expected.attemptId)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence attemptId mismatch or missing.',
      503
    );
  }
  if (expected.usedAttemptIds && expected.usedAttemptIds.has(attemptId)) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Replayed client security-rule verification attemptId detected.',
      503
    );
  }

  if (
    candidate.wpConnectionSecretsDenied !== true ||
    candidate.wpConnectionsClientWriteDenied !== true ||
    candidate.systemMaintenanceDenied === false ||
    (expected.requireSystemMaintenanceDenied === true &&
      candidate.systemMaintenanceDenied !== true)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Firestore client security rules did not enforce authoritative credential and maintenance denial.',
      503
    );
  }
  if (
    typeof candidate.checkedAtMs !== 'number' ||
    !Number.isFinite(candidate.checkedAtMs) ||
    !Number.isInteger(candidate.checkedAtMs) ||
    candidate.checkedAtMs <= 0
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence timestamp is invalid.',
      503
    );
  }
  if (
    expected.attemptStartedAtMs !== undefined &&
    candidate.checkedAtMs < expected.attemptStartedAtMs - MAX_CLIENT_PROBE_CLOCK_SKEW_BEFORE_MS
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence timestamp is stale relative to attempt start.',
      503
    );
  }
  if (
    expected.completedAtMs !== undefined &&
    candidate.checkedAtMs > expected.completedAtMs + MAX_CLIENT_PROBE_CLOCK_SKEW_FUTURE_MS
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence timestamp is future-dated beyond tolerance.',
      503
    );
  }
  if (
    expected.lastAcceptedCheckedAtMs !== undefined &&
    expected.lastAcceptedCheckedAtMs !== null &&
    candidate.checkedAtMs < expected.lastAcceptedCheckedAtMs
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client security-rule verification evidence timestamp moved backward (stale evidence rejected).',
      503
    );
  }

  return {
    authContextType: 'verified_non_admin_client',
    projectId,
    databaseId,
    attemptId,
    wpConnectionSecretsDenied: true,
    wpConnectionsClientWriteDenied: true,
    ...(candidate.systemMaintenanceDenied === true ? { systemMaintenanceDenied: true } : {}),
    verifierId: candidate.verifierId,
    checkedAtMs: candidate.checkedAtMs,
  };
}

function buildContextKey(ctx: {
  appName: string;
  projectId: string;
  databaseId: string;
  credentialFingerprint: string;
  emulatorHost: string | null;
}): string {
  return [
    ctx.appName,
    ctx.projectId,
    ctx.databaseId,
    ctx.credentialFingerprint,
    ctx.emulatorHost ?? '',
  ].join('\0');
}

function buildRulesKey(ctx: {
  projectId: string;
  databaseId: string;
  emulatorHost?: string | null;
}): string {
  return [ctx.projectId, ctx.databaseId, ctx.emulatorHost ?? ''].join('\0');
}

function toIsoOrNull(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function isDimensionFresh(dim: DimensionRecord, nowMs: number): boolean {
  return Boolean(
    dim.verified &&
      dim.verifiedAtMs !== null &&
      dim.expiresAtMs !== null &&
      nowMs >= dim.verifiedAtMs &&
      nowMs < dim.expiresAtMs
  );
}

function isDimensionExpired(dim: DimensionRecord, nowMs: number): boolean {
  return Boolean(
    dim.verified &&
      dim.verifiedAtMs !== null &&
      dim.expiresAtMs !== null &&
      nowMs >= dim.expiresAtMs
  );
}

function snapshotDimension(
  dim: DimensionRecord,
  nowMs: number
): ReadinessDimensionSnapshot {
  const fresh = isDimensionFresh(dim, nowMs);
  const expired = isDimensionExpired(dim, nowMs);
  let status: ReadinessDimensionStatus = 'unverified';
  if (dim.inFlightCount > 0) {
    status = 'verifying';
  } else if (fresh) {
    status = 'verified';
  } else if (expired) {
    status = 'expired';
  } else if (dim.lastFailureAtMs !== null) {
    status = 'failed';
  }
  return {
    status,
    verified: fresh,
    verifiedAtMs: fresh || expired ? dim.verifiedAtMs : null,
    verifiedAt: fresh || expired ? toIsoOrNull(dim.verifiedAtMs) : null,
    expiresAtMs: fresh || expired ? dim.expiresAtMs : null,
    expiresAt: fresh || expired ? toIsoOrNull(dim.expiresAtMs) : null,
    lastAttemptAtMs: dim.lastAttemptAtMs,
    lastFailureAtMs: dim.lastFailureAtMs,
    consecutiveFailures: dim.consecutiveFailures,
    nextRetryAtMs: dim.nextRetryAtMs,
    lastErrorCode: fresh ? null : expired ? 'WP_READINESS_EXPIRED' : dim.lastErrorCode,
  };
}

function computeNextBackoffMs(
  consecutiveFailures: number,
  backoffBaseMs: number,
  backoffMaxMs: number
): number {
  const exponent = Math.min(Math.max(0, consecutiveFailures - 1), 5);
  return Math.min(backoffMaxMs, backoffBaseMs * 2 ** exponent);
}

async function runWithBoundedTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutCode: AuthoritativeReadinessErrorCode,
  timeoutMessage: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new AuthoritativeReadinessError(timeoutCode, timeoutMessage, 503));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface BindingValidationInput {
  appName?: string;
  projectId: string;
  databaseId: string;
  credentialFingerprint: string;
  emulatorHost?: string | null;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  isProduction?: boolean;
}

export function validateReadinessBindingContext(
  input: BindingValidationInput,
  defaultExpected?: { projectId?: string; databaseId?: string }
): {
  appName: string;
  projectId: string;
  databaseId: string;
  credentialFingerprint: string;
  emulatorHost: string | null;
} {
  const appName = (input.appName || '').trim() || 'rankpilot-admin';
  const projectId = (input.projectId || '').trim();
  const databaseId = (input.databaseId || '').trim();
  const credentialFingerprint = (input.credentialFingerprint || '').trim();
  const emulatorHost = input.emulatorHost ? String(input.emulatorHost).trim() : null;

  if (!projectId) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Firebase projectId is required for authoritative readiness binding.',
      500
    );
  }
  if (!databaseId) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Named Firestore databaseId is required for authoritative readiness binding.',
      500
    );
  }
  if (
    databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    databaseId.toLowerCase() === 'default'
  ) {
    throw new AuthoritativeReadinessError(
      'ADMIN_DEFAULT_DATABASE_FORBIDDEN',
      'Default Firestore database selection is forbidden for authoritative readiness.',
      500
    );
  }
  if (!credentialFingerprint) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Firebase Admin credential fingerprint is required for authoritative readiness binding.',
      500
    );
  }

  const expectedProjectId =
    input.expectedProjectId ??
    defaultExpected?.projectId ??
    (input.isProduction ? EXPECTED_PRODUCTION_PROJECT_ID : undefined);
  const expectedDatabaseId =
    input.expectedDatabaseId ??
    defaultExpected?.databaseId ??
    (input.isProduction ? EXPECTED_PRODUCTION_DATABASE_ID : undefined);

  if (expectedProjectId && projectId !== expectedProjectId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_PROJECT_MISMATCH',
      'Bound Firebase projectId does not match the configured project.',
      500
    );
  }
  if (expectedDatabaseId && databaseId !== expectedDatabaseId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_DATABASE_MISMATCH',
      'Bound Firestore databaseId does not match the configured named database.',
      500
    );
  }

  return {
    appName,
    projectId,
    databaseId,
    credentialFingerprint,
    emulatorHost,
  };
}

export interface ReadinessInspectParams {
  storageMode: 'legacy' | 'authoritative' | 'invalid';
  adminConfigValid: boolean;
  adminNamedDatabaseEnforced: boolean;
  adminErrorCode?: string;
  binding?: BindingValidationInput | null;
  clientRuleVerifier?: RestrictedClientRuleVerifier | null;
  isProduction?: boolean;
  syntheticBypassAttempted?: boolean;
  runtimeConfig?: AuthoritativeReadinessConfig;
}

export interface VerifyConnectivityParams {
  binding: BindingValidationInput;
  probe: AdminConnectivityProbeFn;
  runtimeConfig?: AuthoritativeReadinessConfig;
  /** Non-production test-only escape for sequential manual probe swaps without waiting for backoff. */
  bypassBackoffForTestProbe?: boolean;
}

export interface VerifyClientRulesParams {
  binding: {
    projectId: string;
    databaseId: string;
    emulatorHost?: string | null;
    expectedProjectId?: string;
    expectedDatabaseId?: string;
    isProduction?: boolean;
  };
  verifier: RestrictedClientRuleVerifier;
  isProduction?: boolean;
  requireSystemMaintenanceDenied?: boolean;
  runtimeConfig?: AuthoritativeReadinessConfig;
  /** Non-production test-only escape for sequential manual probe swaps without waiting for backoff. */
  bypassBackoffForTestProbe?: boolean;
}

export interface EnsureReadyParams {
  storageMode: 'legacy' | 'authoritative' | 'invalid';
  adminConfigValid: boolean;
  adminNamedDatabaseEnforced: boolean;
  adminErrorCode?: string;
  binding?: BindingValidationInput | null;
  connectivityProbe?: AdminConnectivityProbeFn;
  clientRuleVerifier?: RestrictedClientRuleVerifier | null;
  isProduction?: boolean;
  requireSystemMaintenanceDenied?: boolean;
  syntheticBypassAttempted?: boolean;
  runtimeConfig?: AuthoritativeReadinessConfig;
}

export interface AuthoritativeReadinessEngine {
  readonly instanceId: string;
  getSnapshot(params: ReadinessInspectParams): AuthoritativeReadinessSnapshot;
  verifyConnectivity(params: VerifyConnectivityParams): Promise<ReadinessDimensionSnapshot>;
  verifyClientRules(params: VerifyClientRulesParams): Promise<ClientRuleDimensionSnapshot>;
  ensureReady(params: EnsureReadyParams): Promise<AuthoritativeReadinessSnapshot>;
  revalidateBeforeCommit(
    params: EnsureReadyParams & { allowReprobeBeforeCommit?: boolean }
  ): Promise<AuthoritativeReadinessSnapshot>;
  assertFreshInsideTransaction(params: EnsureReadyParams): AuthoritativeReadinessSnapshot;
  invalidate(binding: BindingValidationInput, reasonCode?: AuthoritativeReadinessErrorCode): void;
  invalidateAll(reasonCode?: AuthoritativeReadinessErrorCode): void;
  resetForTest(): void;
}

function sanitizeErrorCode(
  err: unknown,
  fallback: AuthoritativeReadinessErrorCode
): AuthoritativeReadinessErrorCode {
  if (err instanceof AuthoritativeReadinessError) {
    return err.code;
  }
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    const raw = (err as { code: string }).code;
    if (
      raw === 'WP_INVALID_STORAGE_MODE' ||
      raw === 'WP_STORAGE_MODE_NOT_AUTHORITATIVE' ||
      raw === 'WP_READINESS_INVALID_CONFIG' ||
      raw === 'WP_STORAGE_PREREQUISITES_UNAVAILABLE' ||
      raw === 'WP_ADMIN_CONNECTIVITY_UNVERIFIED' ||
      raw === 'WP_RULES_CUTOVER_UNVERIFIED' ||
      raw === 'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE' ||
      raw === 'WP_READINESS_EXPIRED' ||
      raw === 'WP_READINESS_BACKOFF' ||
      raw === 'WP_READINESS_TIMEOUT' ||
      raw === 'ADMIN_CONNECTIVITY_FAILED' ||
      raw === 'ADMIN_PROJECT_MISMATCH' ||
      raw === 'ADMIN_DATABASE_MISMATCH' ||
      raw === 'ADMIN_DEFAULT_DATABASE_FORBIDDEN'
    ) {
      return raw;
    }
  }
  return fallback;
}

export function createAuthoritativeReadinessEngine(
  baseConfig: AuthoritativeReadinessConfig = {}
): AuthoritativeReadinessEngine {
  // Validate upfront if caller provided static config values.
  const baseTtl = validateReadinessTtlMs(baseConfig.ttlMs);
  const baseTimeout = validateProbeTimeoutMs(baseConfig.probeTimeoutMs);
  const baseBackoff = validateBackoffBounds(
    baseConfig.backoffBaseMs,
    baseConfig.backoffMaxMs
  );

  const instanceId = `readiness_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const connectivityRecords = new Map<string, DimensionRecord>();
  const clientRuleRecords = new Map<string, DimensionRecord>();
  const connectivityInFlight = new Map<string, Promise<ReadinessDimensionSnapshot>>();
  const clientRulesInFlight = new Map<string, Promise<ClientRuleDimensionSnapshot>>();
  const ensureInFlight = new Map<string, Promise<AuthoritativeReadinessSnapshot>>();
  let globalAttemptSeq = 0;

  function resolveSettings(override?: AuthoritativeReadinessConfig) {
    const ttlMs =
      override?.ttlMs !== undefined ? validateReadinessTtlMs(override.ttlMs) : baseTtl;
    const probeTimeoutMs =
      override?.probeTimeoutMs !== undefined
        ? validateProbeTimeoutMs(override.probeTimeoutMs)
        : baseTimeout;
    const backoff =
      override?.backoffBaseMs !== undefined || override?.backoffMaxMs !== undefined
        ? validateBackoffBounds(
            override?.backoffBaseMs ?? baseBackoff.backoffBaseMs,
            override?.backoffMaxMs ?? baseBackoff.backoffMaxMs
          )
        : baseBackoff;
    const nowFn = override?.now ?? baseConfig.now ?? Date.now;
    const expectedProjectId = override?.expectedProjectId ?? baseConfig.expectedProjectId;
    const expectedDatabaseId = override?.expectedDatabaseId ?? baseConfig.expectedDatabaseId;
    return {
      ttlMs,
      probeTimeoutMs,
      backoffBaseMs: backoff.backoffBaseMs,
      backoffMaxMs: backoff.backoffMaxMs,
      nowFn,
      expectedProjectId,
      expectedDatabaseId,
    };
  }

  function getOrCreateConnectivityRecord(key: string): DimensionRecord {
    let rec = connectivityRecords.get(key);
    if (!rec) {
      rec = createEmptyDimension();
      connectivityRecords.set(key, rec);
    }
    return rec;
  }

  function getOrCreateClientRuleRecord(key: string): DimensionRecord {
    let rec = clientRuleRecords.get(key);
    if (!rec) {
      rec = createEmptyDimension();
      clientRuleRecords.set(key, rec);
    }
    return rec;
  }

  function validateContextWithCfg(
    binding: BindingValidationInput,
    settings: ReturnType<typeof resolveSettings>
  ) {
    return validateReadinessBindingContext(binding, {
      projectId: settings.expectedProjectId,
      databaseId: settings.expectedDatabaseId,
    });
  }

  function buildSnapshotFromRecord(params: {
    params: ReadinessInspectParams;
    connDim: DimensionRecord | null;
    ruleDim: DimensionRecord | null;
    ttlMs: number;
    nowMs: number;
    projectId: string | null;
    databaseId: string | null;
    verifier: RestrictedClientRuleVerifier;
    configErrorCode?: string | null;
  }): AuthoritativeReadinessSnapshot {
    const {
      params: inp,
      connDim: rawConnDim,
      ruleDim: rawRuleDim,
      ttlMs,
      nowMs,
      projectId,
      databaseId,
      verifier,
      configErrorCode,
    } = params;

    const connDim = rawConnDim ?? createEmptyDimension();
    const ruleDim = rawRuleDim ?? createEmptyDimension();
    const connSnap = snapshotDimension(connDim, nowMs);
    const baseRuleSnap = snapshotDimension(ruleDim, nowMs);
    const clientRulesSnap: ClientRuleDimensionSnapshot = {
      ...baseRuleSnap,
      verifierConfigured: verifier.isConfigured,
      verifierId:
        ruleDim.verifierId ?? (verifier.isConfigured ? verifier.verifierId : null),
      systemMaintenanceDenied: baseRuleSnap.verified && ruleDim.systemMaintenanceDeniedVerified,
    };

    if (inp.storageMode === 'invalid') {
      return {
        state: 'invalid_config',
        storageMode: 'invalid',
        authoritativeReady: false,
        fresh: false,
        statusCode: 'WP_INVALID_STORAGE_MODE',
        ttlMs,
        expiresAtMs: null,
        expiresAt: null,
        remainingTtlMs: 0,
        projectId,
        databaseId,
        adminConfigValid: false,
        adminNamedDatabaseEnforced: false,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    if (inp.storageMode === 'legacy') {
      return {
        state: 'legacy_disabled',
        storageMode: 'legacy',
        authoritativeReady: false,
        fresh: false,
        statusCode: 'ok',
        ttlMs,
        expiresAtMs: null,
        expiresAt: null,
        remainingTtlMs: 0,
        projectId,
        databaseId,
        adminConfigValid: inp.adminConfigValid,
        adminNamedDatabaseEnforced: inp.adminNamedDatabaseEnforced,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    if (inp.isProduction && inp.syntheticBypassAttempted) {
      return {
        state: 'invalid_config',
        storageMode: 'authoritative',
        authoritativeReady: false,
        fresh: false,
        statusCode: 'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        ttlMs,
        expiresAtMs: null,
        expiresAt: null,
        remainingTtlMs: 0,
        projectId,
        databaseId,
        adminConfigValid: false,
        adminNamedDatabaseEnforced: inp.adminNamedDatabaseEnforced,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    if (configErrorCode) {
      return {
        state: 'invalid_config',
        storageMode: 'authoritative',
        authoritativeReady: false,
        fresh: false,
        statusCode: configErrorCode,
        ttlMs,
        expiresAtMs: null,
        expiresAt: null,
        remainingTtlMs: 0,
        projectId,
        databaseId,
        adminConfigValid: false,
        adminNamedDatabaseEnforced: inp.adminNamedDatabaseEnforced,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    if (!inp.adminConfigValid || !inp.adminNamedDatabaseEnforced) {
      return {
        state: 'invalid_config',
        storageMode: 'authoritative',
        authoritativeReady: false,
        fresh: false,
        statusCode:
          inp.adminErrorCode && inp.adminErrorCode !== 'ok'
            ? inp.adminErrorCode
            : 'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        ttlMs,
        expiresAtMs: null,
        expiresAt: null,
        remainingTtlMs: 0,
        projectId,
        databaseId,
        adminConfigValid: inp.adminConfigValid,
        adminNamedDatabaseEnforced: inp.adminNamedDatabaseEnforced,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    // Check if verifier changed compared to cached client-rule record (stale verifier mismatch)
    const verifierMismatch =
      ruleDim.verified &&
      verifier.isConfigured &&
      ruleDim.verifierId &&
      ruleDim.verifierId !== verifier.verifierId;

    const effectiveConnVerified = connSnap.verified;
    const effectiveRulesVerified = clientRulesSnap.verified && !verifierMismatch;

    const effectiveExpiresAtMs =
      effectiveConnVerified &&
      effectiveRulesVerified &&
      connSnap.expiresAtMs !== null &&
      clientRulesSnap.expiresAtMs !== null
        ? Math.min(connSnap.expiresAtMs, clientRulesSnap.expiresAtMs)
        : null;

    if (effectiveConnVerified && effectiveRulesVerified && effectiveExpiresAtMs !== null) {
      return {
        state: 'ready',
        storageMode: 'authoritative',
        authoritativeReady: true,
        fresh: true,
        statusCode: 'ok',
        ttlMs,
        expiresAtMs: effectiveExpiresAtMs,
        expiresAt: toIsoOrNull(effectiveExpiresAtMs),
        remainingTtlMs: Math.max(0, effectiveExpiresAtMs - nowMs),
        projectId,
        databaseId,
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        clientRuleVerifierConfigured: verifier.isConfigured,
        clientRuleVerifierId: clientRulesSnap.verifierId,
        connectivity: connSnap,
        clientRules: clientRulesSnap,
      };
    }

    // Determine aggregate non-ready state cleanly
    const inBackoff =
      (connDim.nextRetryAtMs !== null && nowMs < connDim.nextRetryAtMs) ||
      (ruleDim.nextRetryAtMs !== null && nowMs < ruleDim.nextRetryAtMs);

    let state: AuthoritativeReadinessState = 'unverified';
    if (connDim.inFlightCount > 0 || ruleDim.inFlightCount > 0) {
      state = 'verifying';
    } else if (inBackoff) {
      state = 'degraded_backoff';
    } else if (
      (connSnap.status === 'expired' &&
        (effectiveRulesVerified || clientRulesSnap.status === 'expired')) ||
      (clientRulesSnap.status === 'expired' &&
        (effectiveConnVerified || connSnap.status === 'expired')) ||
      connSnap.status === 'expired' ||
      clientRulesSnap.status === 'expired'
    ) {
      state = 'expired';
    }

    let statusCode = 'WP_ADMIN_CONNECTIVITY_UNVERIFIED';
    if (!effectiveConnVerified) {
      if (connDim.nextRetryAtMs !== null && nowMs < connDim.nextRetryAtMs) {
        statusCode = 'WP_READINESS_BACKOFF';
      } else if (connSnap.status === 'expired') {
        statusCode = 'WP_READINESS_EXPIRED';
      } else if (connSnap.status === 'failed' && connSnap.lastErrorCode) {
        statusCode = connSnap.lastErrorCode;
      } else {
        statusCode = 'WP_ADMIN_CONNECTIVITY_UNVERIFIED';
      }
    } else {
      // Connectivity verified, client rules not verified
      if (ruleDim.nextRetryAtMs !== null && nowMs < ruleDim.nextRetryAtMs) {
        statusCode = 'WP_READINESS_BACKOFF';
      } else if (clientRulesSnap.status === 'expired') {
        statusCode = 'WP_READINESS_EXPIRED';
      } else if (clientRulesSnap.status === 'failed' && clientRulesSnap.lastErrorCode) {
        statusCode = clientRulesSnap.lastErrorCode;
      } else {
        statusCode = 'WP_RULES_CUTOVER_UNVERIFIED';
      }
    }

    return {
      state,
      storageMode: 'authoritative',
      authoritativeReady: false,
      fresh: false,
      statusCode,
      ttlMs,
      expiresAtMs: null,
      expiresAt: null,
      remainingTtlMs: 0,
      projectId,
      databaseId,
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      clientRuleVerifierConfigured: verifier.isConfigured,
      clientRuleVerifierId: verifier.isConfigured ? verifier.verifierId : null,
      connectivity: connSnap,
      clientRules: clientRulesSnap,
    };
  }

  function getSnapshot(inp: ReadinessInspectParams): AuthoritativeReadinessSnapshot {
    const verifier =
      inp.clientRuleVerifier ?? createDefaultUnavailableClientRuleVerifier();

    let settings: ReturnType<typeof resolveSettings>;
    try {
      settings = resolveSettings(inp.runtimeConfig);
    } catch (err) {
      const code = sanitizeErrorCode(err, 'WP_READINESS_INVALID_CONFIG');
      return buildSnapshotFromRecord({
        params: inp,
        connDim: null,
        ruleDim: null,
        ttlMs: DEFAULT_READINESS_TTL_MS,
        nowMs: Date.now(),
        projectId: inp.binding?.projectId ?? null,
        databaseId: inp.binding?.databaseId ?? null,
        verifier,
        configErrorCode: code,
      });
    }

    const nowMs = settings.nowFn();
    if (!inp.binding) {
      return buildSnapshotFromRecord({
        params: inp,
        connDim: null,
        ruleDim: null,
        ttlMs: settings.ttlMs,
        nowMs,
        projectId: null,
        databaseId: null,
        verifier,
      });
    }

    let boundCtx: ReturnType<typeof validateContextWithCfg>;
    try {
      boundCtx = validateContextWithCfg(inp.binding, settings);
    } catch (err) {
      const code = sanitizeErrorCode(err, 'WP_STORAGE_PREREQUISITES_UNAVAILABLE');
      return buildSnapshotFromRecord({
        params: inp,
        connDim: null,
        ruleDim: null,
        ttlMs: settings.ttlMs,
        nowMs,
        projectId: inp.binding.projectId || null,
        databaseId: inp.binding.databaseId || null,
        verifier,
        configErrorCode: code,
      });
    }

    const connKey = buildContextKey(boundCtx);
    const rulesKey = buildRulesKey(boundCtx);
    return buildSnapshotFromRecord({
      params: inp,
      connDim: connectivityRecords.get(connKey) ?? null,
      ruleDim: clientRuleRecords.get(rulesKey) ?? null,
      ttlMs: settings.ttlMs,
      nowMs,
      projectId: boundCtx.projectId,
      databaseId: boundCtx.databaseId,
      verifier,
    });
  }

  async function verifyConnectivity(
    params: VerifyConnectivityParams
  ): Promise<ReadinessDimensionSnapshot> {
    const settings = resolveSettings(params.runtimeConfig);
    const boundCtx = validateContextWithCfg(params.binding, settings);
    const key = buildContextKey(boundCtx);
    const connDim = getOrCreateConnectivityRecord(key);

    const existing = connectivityInFlight.get(key);
    if (existing) {
      return existing;
    }

    if (params.bypassBackoffForTestProbe === true && params.binding.isProduction) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Test backoff bypass is strictly forbidden in production.',
        503
      );
    }

    const nowStart = settings.nowFn();
    const allowBackoffBypass =
      !params.binding.isProduction && params.bypassBackoffForTestProbe === true;
    if (
      !allowBackoffBypass &&
      connDim.nextRetryAtMs !== null &&
      nowStart < connDim.nextRetryAtMs
    ) {
      throw new AuthoritativeReadinessError(
        'WP_READINESS_BACKOFF',
        'Firebase Admin connectivity verification is in failure cooldown backoff. Retry shortly.',
        503
      );
    }

    const capturedEpoch = ++connDim.epoch;
    const attemptId = `conn_${++globalAttemptSeq}`;
    connDim.inFlightCount++;
    connDim.lastAttemptAtMs = nowStart;

    let promise!: Promise<ReadinessDimensionSnapshot>;
    promise = (async (): Promise<ReadinessDimensionSnapshot> => {
      try {
        await runWithBoundedTimeout(
          (signal) =>
            params.probe({
              projectId: boundCtx.projectId,
              databaseId: boundCtx.databaseId,
              attemptId,
              signal,
            }),
          settings.probeTimeoutMs,
          'WP_READINESS_TIMEOUT',
          'Firebase Admin connectivity verification timed out.'
        );

        const completedAt = settings.nowFn();
        // Stale async completion guard: if epoch changed during await, reject & do not restore readiness
        if (connDim.epoch !== capturedEpoch) {
          throw new AuthoritativeReadinessError(
            'WP_ADMIN_CONNECTIVITY_UNVERIFIED',
            'Connectivity probe result discarded because readiness state was invalidated concurrently.',
            503
          );
        }

        connDim.verified = true;
        connDim.verifiedAtMs = completedAt;
        connDim.expiresAtMs = completedAt + settings.ttlMs;
        connDim.consecutiveFailures = 0;
        connDim.nextRetryAtMs = null;
        connDim.lastErrorCode = null;
        return snapshotDimension(connDim, completedAt);
      } catch (err) {
        const failedAt = settings.nowFn();
        const errCode = sanitizeErrorCode(err, 'ADMIN_CONNECTIVITY_FAILED');
        // Always invalidate prior verified status on failure/timeout
        connDim.verified = false;
        connDim.verifiedAtMs = null;
        connDim.expiresAtMs = null;
        connDim.lastFailureAtMs = failedAt;
        connDim.consecutiveFailures += 1;
        connDim.nextRetryAtMs =
          failedAt +
          computeNextBackoffMs(
            connDim.consecutiveFailures,
            settings.backoffBaseMs,
            settings.backoffMaxMs
          );
        connDim.lastErrorCode = errCode;
        // Bump epoch so any superseded sibling completion cannot restore state
        connDim.epoch += 1;

        if (err instanceof AuthoritativeReadinessError) {
          throw err;
        }
        throw new AuthoritativeReadinessError(
          errCode,
          'Firebase Admin connectivity verification failed.',
          503
        );
      } finally {
        connDim.inFlightCount = Math.max(0, connDim.inFlightCount - 1);
        if (connectivityInFlight.get(key) === promise) {
          connectivityInFlight.delete(key);
        }
      }
    })();

    connectivityInFlight.set(key, promise);
    return promise;
  }

  async function verifyClientRules(
    params: VerifyClientRulesParams
  ): Promise<ClientRuleDimensionSnapshot> {
    const settings = resolveSettings(params.runtimeConfig);
    const boundCtx = validateContextWithCfg(
      {
        ...params.binding,
        credentialFingerprint: 'rules-scope',
        isProduction: params.isProduction ?? params.binding.isProduction,
      },
      settings
    );
    const verifier = params.verifier;

    if (params.isProduction && verifier.isSynthetic) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Synthetic client-rule verifiers are forbidden in production.',
        503
      );
    }

    if (!verifier.isConfigured) {
      throw new AuthoritativeReadinessError(
        'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE',
        'Restricted client security-rule verifier is not configured yet (pending Phase C.3B).',
        503
      );
    }

    const key = buildRulesKey(boundCtx);
    const ruleDim = getOrCreateClientRuleRecord(key);

    const existing = clientRulesInFlight.get(key);
    if (existing) {
      return existing.then((snap) => {
        if (params.requireSystemMaintenanceDenied === true && !snap.systemMaintenanceDenied) {
          throw new AuthoritativeReadinessError(
            'WP_RULES_CUTOVER_UNVERIFIED',
            'Client security-rule verification did not confirm mandatory systemMaintenance denial.',
            503
          );
        }
        return snap;
      });
    }

    if (
      params.bypassBackoffForTestProbe === true &&
      (params.isProduction || params.binding.isProduction)
    ) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Test backoff bypass is strictly forbidden in production.',
        503
      );
    }

    const nowStart = settings.nowFn();
    const allowBackoffBypass =
      !params.isProduction &&
      !params.binding.isProduction &&
      params.bypassBackoffForTestProbe === true;
    if (
      !allowBackoffBypass &&
      ruleDim.nextRetryAtMs !== null &&
      nowStart < ruleDim.nextRetryAtMs
    ) {
      throw new AuthoritativeReadinessError(
        'WP_READINESS_BACKOFF',
        'Client security-rule verification is in failure cooldown backoff. Retry shortly.',
        503
      );
    }

    const capturedEpoch = ++ruleDim.epoch;
    const attemptId = `rules_${++globalAttemptSeq}`;
    ruleDim.inFlightCount++;
    ruleDim.lastAttemptAtMs = nowStart;
    ruleDim.verifierId = verifier.verifierId;

    let promise!: Promise<ClientRuleDimensionSnapshot>;
    promise = (async (): Promise<ClientRuleDimensionSnapshot> => {
      try {
        const rawEvidence = await runWithBoundedTimeout(
          (signal) =>
            verifier.verifyClientRulesCutover({
              projectId: boundCtx.projectId,
              databaseId: boundCtx.databaseId,
              attemptId,
              signal,
            }),
          settings.probeTimeoutMs,
          'WP_READINESS_TIMEOUT',
          'Client security-rule verification timed out.'
        );

        const completedAt = settings.nowFn();
        const validated = validateClientRuleProbeEvidence(rawEvidence, {
          expectedVerifierId: verifier.verifierId,
          projectId: boundCtx.projectId,
          databaseId: boundCtx.databaseId,
          attemptId,
          attemptStartedAtMs: nowStart,
          completedAtMs: completedAt,
          lastAcceptedCheckedAtMs: ruleDim.lastAcceptedCheckedAtMs,
          usedAttemptIds: ruleDim.usedAttemptIds,
          requireSystemMaintenanceDenied: params.requireSystemMaintenanceDenied === true,
        });

        if (ruleDim.epoch !== capturedEpoch) {
          throw new AuthoritativeReadinessError(
            'WP_RULES_CUTOVER_UNVERIFIED',
            'Client security-rule probe result discarded because readiness state was invalidated concurrently.',
            503
          );
        }

        ruleDim.usedAttemptIds.add(validated.attemptId);
        if (ruleDim.usedAttemptIds.size > 512) {
          const oldest = ruleDim.usedAttemptIds.values().next().value;
          if (typeof oldest === 'string') {
            ruleDim.usedAttemptIds.delete(oldest);
          }
        }
        ruleDim.lastAcceptedCheckedAtMs = validated.checkedAtMs;
        ruleDim.verified = true;
        ruleDim.verifiedAtMs = completedAt;
        ruleDim.expiresAtMs = completedAt + settings.ttlMs;
        ruleDim.consecutiveFailures = 0;
        ruleDim.nextRetryAtMs = null;
        ruleDim.lastErrorCode = null;
        ruleDim.verifierId = validated.verifierId;
        ruleDim.systemMaintenanceDeniedVerified = validated.systemMaintenanceDenied === true;

        return {
          ...snapshotDimension(ruleDim, completedAt),
          verifierConfigured: verifier.isConfigured,
          verifierId: validated.verifierId,
          systemMaintenanceDenied: ruleDim.systemMaintenanceDeniedVerified,
        };
      } catch (err) {
        const failedAt = settings.nowFn();
        const errCode = sanitizeErrorCode(err, 'WP_RULES_CUTOVER_UNVERIFIED');
        ruleDim.verified = false;
        ruleDim.verifiedAtMs = null;
        ruleDim.expiresAtMs = null;
        ruleDim.systemMaintenanceDeniedVerified = false;
        ruleDim.lastFailureAtMs = failedAt;
        ruleDim.consecutiveFailures += 1;
        ruleDim.nextRetryAtMs =
          failedAt +
          computeNextBackoffMs(
            ruleDim.consecutiveFailures,
            settings.backoffBaseMs,
            settings.backoffMaxMs
          );
        ruleDim.lastErrorCode = errCode;
        ruleDim.epoch += 1;

        if (err instanceof AuthoritativeReadinessError) {
          throw err;
        }
        throw new AuthoritativeReadinessError(
          errCode,
          'Firestore client security-rule verification failed.',
          503
        );
      } finally {
        ruleDim.inFlightCount = Math.max(0, ruleDim.inFlightCount - 1);
        if (clientRulesInFlight.get(key) === promise) {
          clientRulesInFlight.delete(key);
        }
      }
    })();

    clientRulesInFlight.set(key, promise);
    return promise;
  }

  async function ensureReady(
    params: EnsureReadyParams
  ): Promise<AuthoritativeReadinessSnapshot> {
    if (params.storageMode === 'invalid') {
      throw new AuthoritativeReadinessError(
        'WP_INVALID_STORAGE_MODE',
        'Configured WP_CREDENTIAL_STORAGE_MODE is invalid.',
        500
      );
    }
    if (params.storageMode !== 'authoritative') {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_MODE_NOT_AUTHORITATIVE',
        'Authoritative readiness check requires WP_CREDENTIAL_STORAGE_MODE=authoritative.',
        409
      );
    }
    if (params.isProduction && params.syntheticBypassAttempted) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Synthetic readiness or storage bypasses are strictly forbidden in production.',
        503
      );
    }

    const settings = resolveSettings(params.runtimeConfig);

    if (!params.adminConfigValid || !params.adminNamedDatabaseEnforced || !params.binding) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Firebase Admin SDK prerequisites are not valid for authoritative credential storage.',
        503
      );
    }

    const boundCtx = validateContextWithCfg(params.binding, settings);
    const verifier =
      params.clientRuleVerifier ?? createDefaultUnavailableClientRuleVerifier();

    if (params.isProduction && verifier.isSynthetic) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Synthetic client-rule verifiers are forbidden in production.',
        503
      );
    }

    const key = buildContextKey(boundCtx);
    const current = getSnapshot(params);
    if (
      current.authoritativeReady &&
      current.fresh &&
      (params.requireSystemMaintenanceDenied !== true ||
        current.clientRules.systemMaintenanceDenied)
    ) {
      return current;
    }

    if (current.state === 'degraded_backoff') {
      throw new AuthoritativeReadinessError(
        'WP_READINESS_BACKOFF',
        'Authoritative storage readiness verification is in failure backoff cooldown.',
        503
      );
    }

    // Check if probes are actually runnable in this runtime.
    // Default Phase C.3A has no Phase C.3B client rule verifier configured: fail closed immediately
    // with the exact unsatisfied dimension error without attempting futile network calls.
    const canRunConnProbe = Boolean(params.connectivityProbe);
    const canRunClientProbe = Boolean(verifier.isConfigured);

    if (!current.connectivity.verified && (!canRunConnProbe || !canRunClientProbe)) {
      if (current.connectivity.status === 'expired') {
        throw new AuthoritativeReadinessError(
          'WP_READINESS_EXPIRED',
          'Cached Firebase Admin connectivity readiness expired and must be re-verified.',
          503
        );
      }
      if (canRunConnProbe && !canRunClientProbe) {
        // Connectivity probe was supplied, run it ONLY? No — readiness still cannot become true
        // without client rule verifier, wait: if caller explicitly runs connectivity probe they call
        // verifyConnectivity directly. During protected operations, both dimensions must succeed.
        // Preserve WP_ADMIN_CONNECTIVITY_UNVERIFIED when connectivity isn't verified yet and client verifier unavailable.
      }
      throw new AuthoritativeReadinessError(
        'WP_ADMIN_CONNECTIVITY_UNVERIFIED',
        'Firebase Admin connectivity for authoritative storage has not been verified.',
        503
      );
    }

    if (
      (!current.clientRules.verified ||
        (params.requireSystemMaintenanceDenied === true &&
          !current.clientRules.systemMaintenanceDenied)) &&
      !canRunClientProbe
    ) {
      if (current.clientRules.status === 'expired') {
        throw new AuthoritativeReadinessError(
          'WP_READINESS_EXPIRED',
          'Cached client security-rule cutover readiness expired and must be re-verified.',
          503
        );
      }
      throw new AuthoritativeReadinessError(
        'WP_RULES_CUTOVER_UNVERIFIED',
        'Firestore security-rule cutover for authoritative storage is not verified (restricted client verifier unavailable).',
        503
      );
    }

    const existingEnsure = ensureInFlight.get(key);
    if (existingEnsure) {
      return existingEnsure;
    }

    let ensurePromise!: Promise<AuthoritativeReadinessSnapshot>;
    ensurePromise = (async (): Promise<AuthoritativeReadinessSnapshot> => {
      try {
        const snapBefore = getSnapshot(params);
        if (!snapBefore.connectivity.verified) {
          if (!params.connectivityProbe) {
            throw new AuthoritativeReadinessError(
              snapBefore.connectivity.status === 'expired'
                ? 'WP_READINESS_EXPIRED'
                : 'WP_ADMIN_CONNECTIVITY_UNVERIFIED',
              'Firebase Admin connectivity is unverified or expired.',
              503
            );
          }
          await verifyConnectivity({
            binding: params.binding!,
            probe: params.connectivityProbe,
            runtimeConfig: params.runtimeConfig,
          });
        }

        const snapAfterConn = getSnapshot(params);
        if (
          !snapAfterConn.clientRules.verified ||
          (params.requireSystemMaintenanceDenied === true &&
            !snapAfterConn.clientRules.systemMaintenanceDenied)
        ) {
          await verifyClientRules({
            binding: params.binding!,
            verifier,
            isProduction: params.isProduction,
            requireSystemMaintenanceDenied: params.requireSystemMaintenanceDenied,
            runtimeConfig: params.runtimeConfig,
          });
        }

        const snapFinal = getSnapshot(params);
        if (
          !snapFinal.authoritativeReady ||
          !snapFinal.fresh ||
          (params.requireSystemMaintenanceDenied === true &&
            !snapFinal.clientRules.systemMaintenanceDenied)
        ) {
          throw new AuthoritativeReadinessError(
            sanitizeErrorCode(
              { code: snapFinal.statusCode },
              'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
            ),
            'Authoritative readiness prerequisites could not be satisfied.',
            503
          );
        }
        return snapFinal;
      } finally {
        if (ensureInFlight.get(key) === ensurePromise) {
          ensureInFlight.delete(key);
        }
      }
    })();

    ensureInFlight.set(key, ensurePromise);
    return ensurePromise;
  }

  async function revalidateBeforeCommit(
    params: EnsureReadyParams & { allowReprobeBeforeCommit?: boolean }
  ): Promise<AuthoritativeReadinessSnapshot> {
    if (params.storageMode !== 'authoritative') {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_MODE_NOT_AUTHORITATIVE',
        'Authoritative commit aborted because WP_CREDENTIAL_STORAGE_MODE is not authoritative.',
        409
      );
    }
    const snap = getSnapshot(params);
    if (
      snap.authoritativeReady &&
      snap.fresh &&
      (params.requireSystemMaintenanceDenied !== true ||
        snap.clientRules.systemMaintenanceDenied)
    ) {
      return snap;
    }

    if (params.allowReprobeBeforeCommit === true) {
      return ensureReady(params);
    }

    const code: AuthoritativeReadinessErrorCode =
      snap.state === 'expired'
        ? 'WP_READINESS_EXPIRED'
        : sanitizeErrorCode(
            { code: snap.statusCode },
            'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
          );
    throw new AuthoritativeReadinessError(
      code,
      'Authoritative readiness expired or became invalid before transaction commit. Reload and retry.',
      503
    );
  }

  function assertFreshInsideTransaction(
    params: EnsureReadyParams
  ): AuthoritativeReadinessSnapshot {
    if (params.storageMode === 'invalid') {
      throw new AuthoritativeReadinessError(
        'WP_INVALID_STORAGE_MODE',
        'Configured WP_CREDENTIAL_STORAGE_MODE is invalid.',
        500
      );
    }
    if (params.storageMode !== 'authoritative') {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_MODE_NOT_AUTHORITATIVE',
        'Authoritative transaction aborted because WP_CREDENTIAL_STORAGE_MODE is not authoritative.',
        409
      );
    }
    if (params.isProduction && params.syntheticBypassAttempted) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Synthetic readiness or storage bypasses are strictly forbidden in production.',
        503
      );
    }
    if (!params.adminConfigValid || !params.adminNamedDatabaseEnforced || !params.binding) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Firebase Admin SDK prerequisites are not valid for authoritative credential transaction.',
        503
      );
    }
    const verifier =
      params.clientRuleVerifier ?? createDefaultUnavailableClientRuleVerifier();
    if (params.isProduction && verifier.isSynthetic) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Synthetic client-rule verifiers are forbidden in production.',
        503
      );
    }

    const snap = getSnapshot(params);
    if (
      snap.authoritativeReady &&
      snap.fresh &&
      (params.requireSystemMaintenanceDenied !== true ||
        snap.clientRules.systemMaintenanceDenied)
    ) {
      return snap;
    }

    const code: AuthoritativeReadinessErrorCode =
      snap.state === 'expired'
        ? 'WP_READINESS_EXPIRED'
        : sanitizeErrorCode(
            { code: snap.statusCode },
            'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
          );
    throw new AuthoritativeReadinessError(
      code,
      'Authoritative readiness expired or became invalid inside transaction before staging writes. Reload and retry.',
      503
    );
  }

  function invalidate(
    binding: BindingValidationInput,
    reasonCode: AuthoritativeReadinessErrorCode = 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
  ): void {
    const settings = resolveSettings();
    const boundCtx = validateContextWithCfg(binding, settings);
    const connKey = buildContextKey(boundCtx);
    const rulesKey = buildRulesKey(boundCtx);
    const connDim = connectivityRecords.get(connKey);
    if (connDim) {
      connDim.verified = false;
      connDim.verifiedAtMs = null;
      connDim.expiresAtMs = null;
      connDim.lastErrorCode = reasonCode;
      connDim.epoch += 1;
    }
    const ruleDim = clientRuleRecords.get(rulesKey);
    if (ruleDim) {
      ruleDim.verified = false;
      ruleDim.verifiedAtMs = null;
      ruleDim.expiresAtMs = null;
      ruleDim.systemMaintenanceDeniedVerified = false;
      ruleDim.lastErrorCode = reasonCode;
      ruleDim.epoch += 1;
    }
  }

  function invalidateAll(
    reasonCode: AuthoritativeReadinessErrorCode = 'WP_STORAGE_PREREQUISITES_UNAVAILABLE'
  ): void {
    const nowFn = baseConfig.now ?? Date.now;
    const nowMs = nowFn();
    for (const connDim of connectivityRecords.values()) {
      connDim.verified = false;
      connDim.verifiedAtMs = null;
      connDim.expiresAtMs = null;
      connDim.lastFailureAtMs = nowMs;
      connDim.lastErrorCode = reasonCode;
      connDim.epoch += 1;
    }
    for (const ruleDim of clientRuleRecords.values()) {
      ruleDim.verified = false;
      ruleDim.verifiedAtMs = null;
      ruleDim.expiresAtMs = null;
      ruleDim.systemMaintenanceDeniedVerified = false;
      ruleDim.lastFailureAtMs = nowMs;
      ruleDim.lastErrorCode = reasonCode;
      ruleDim.epoch += 1;
    }
  }

  function resetForTest(): void {
    for (const connDim of connectivityRecords.values()) {
      connDim.epoch += 1;
    }
    for (const ruleDim of clientRuleRecords.values()) {
      ruleDim.epoch += 1;
    }
    connectivityRecords.clear();
    clientRuleRecords.clear();
    connectivityInFlight.clear();
    clientRulesInFlight.clear();
    ensureInFlight.clear();
  }

  return {
    instanceId,
    getSnapshot,
    verifyConnectivity,
    verifyClientRules,
    ensureReady,
    revalidateBeforeCommit,
    assertFreshInsideTransaction,
    invalidate,
    invalidateAll,
    resetForTest,
  };
}

const DEFAULT_ENGINE_SYMBOL = Symbol.for(
  'rankpilot.authoritativeReadiness.defaultInstance'
);
const gReadiness = globalThis as typeof globalThis & {
  [DEFAULT_ENGINE_SYMBOL]?: AuthoritativeReadinessEngine;
};

/**
 * Process-local readiness engine for the current Node.js / Vercel Serverless isolate.
 * Cache state in this engine is NEVER shared across independent serverless instances
 * and initializes unverified on every cold start.
 */
export function getDefaultAuthoritativeReadinessEngine(): AuthoritativeReadinessEngine {
  if (!gReadiness[DEFAULT_ENGINE_SYMBOL]) {
    gReadiness[DEFAULT_ENGINE_SYMBOL] = createAuthoritativeReadinessEngine();
  }
  return gReadiness[DEFAULT_ENGINE_SYMBOL];
}

export function resetDefaultAuthoritativeReadinessForTest(): void {
  if (gReadiness[DEFAULT_ENGINE_SYMBOL]) {
    gReadiness[DEFAULT_ENGINE_SYMBOL].resetForTest();
  }
}

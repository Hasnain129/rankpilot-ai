import crypto from 'node:crypto';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
} from './firebaseAdmin.ts';

export const SYSTEM_MAINTENANCE_COLLECTION = 'systemMaintenance';
export const WP_CREDENTIAL_CUTOVER_DOC_ID = 'wpCredentialCutover';
export const WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID = 'wpCredentialRelocationProgress';
export const WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID = 'wpCredentialRelocationCompletion';

export type CredentialMaintenanceState =
  | 'active'
  | 'maintenance_read_only'
  | 'cutover_frozen';

export type CredentialMaintenanceErrorCode =
  | 'MAINTENANCE_WRITE_FROZEN'
  | 'MAINTENANCE_STATE_UNAVAILABLE'
  | 'MAINTENANCE_INVALID_STATE'
  | 'MAINTENANCE_INVALID_TRANSITION'
  | 'MAINTENANCE_FENCING_MISMATCH'
  | 'MAINTENANCE_UNAUTHORIZED'
  | 'MAINTENANCE_RELOCATION_INCOMPLETE'
  | 'MAINTENANCE_WORKER_ACTIVE'
  | 'MAINTENANCE_ABORT_CONFIRMATION_REQUIRED'
  | 'CONCURRENCY_METADATA_REQUIRED'
  | 'CONCURRENT_MODIFICATION';

export class CredentialMaintenanceError extends Error {
  readonly code: CredentialMaintenanceErrorCode;
  readonly status: number;
  readonly maintenanceState?: CredentialMaintenanceState;
  readonly generation?: number;

  constructor(
    code: CredentialMaintenanceErrorCode,
    message: string,
    status = 503,
    details?: { maintenanceState?: CredentialMaintenanceState; generation?: number }
  ) {
    super(message);
    this.name = 'CredentialMaintenanceError';
    this.code = code;
    this.status = status;
    this.maintenanceState = details?.maintenanceState;
    this.generation = details?.generation;
  }
}

export interface MaintenanceTimestamp {
  seconds: number;
  nanoseconds: number;
}

export const MAINTENANCE_SERVER_TIMESTAMP_SENTINEL = Symbol.for(
  'rankpilot.firestore.serverTimestamp'
);

export interface MaintenanceDocSnapshot<T = Record<string, unknown>> {
  exists: boolean;
  id: string;
  updateTime: MaintenanceTimestamp | null;
  data: T | null;
}

export interface MaintenanceTransactionHandle {
  get<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<MaintenanceDocSnapshot<T>>;
  set(collectionPath: string, docId: string, data: Record<string, unknown>): void;
  update(collectionPath: string, docId: string, data: Record<string, unknown>): void;
}

export interface MaintenanceFirestoreAdapter {
  projectId: string;
  databaseId: string;
  getDoc<T = Record<string, unknown>>(
    collectionPath: string,
    docId: string
  ): Promise<MaintenanceDocSnapshot<T>>;
  runTransaction<R>(fn: (tx: MaintenanceTransactionHandle) => Promise<R>): Promise<R>;
}

export interface DurableMaintenanceDoc {
  state: CredentialMaintenanceState;
  generation: number;
  freezeToken: string | null;
  reason: string;
  updatedBy: string;
  updatedAt?: unknown;
}

export interface DurableRelocationCompletionDoc {
  verified: boolean;
  maintenanceGeneration: number;
  freezeToken: string;
  migrationId: string;
  totalScanned: number;
  verifiedAlreadyRelocatedCount: number;
  pendingRelocationCount: number;
  relocatedWithLegacyResidueCount: number;
  conflictingCount: number;
  malformedCount: number;
  orphanedCount: number;
  legacyCiphertextRemainingCount: number;
  verifiedBy: string;
  verifiedAtMs: number;
  progressDocUpdateTime: MaintenanceTimestamp | null;
  updatedAt?: unknown;
}

export interface CredentialMaintenanceOptions {
  /** Overrides WP_CREDENTIAL_MAINTENANCE_MODE ('active' | 'maintenance_read_only' | 'cutover_frozen'). */
  configuredMode?: string;
  /** When true (or in production), missing systemMaintenance/wpCredentialCutover fails closed. */
  requireDurableDoc?: boolean;
  /** Optional last observed/seeded non-network snapshot override for status reporting. */
  observedState?: SanitizedMaintenanceStatus;
  /** Optional deterministic clock for lease/completion checks. */
  now?: () => number;
  isProduction?: boolean;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
}

export interface SanitizedMaintenanceStatus {
  state: CredentialMaintenanceState | 'invalid' | 'unavailable';
  generation: number | null;
  writeFrozen: boolean;
  durableStateVerified: boolean;
  configuredMode: CredentialMaintenanceState | 'invalid';
  statusCode: 'ok' | CredentialMaintenanceErrorCode;
}

export interface MaintenancePreflightLease {
  expectedGeneration: number;
  expectedState: 'active';
  docExisted: boolean;
  updateTime: MaintenanceTimestamp | null;
  requireDurableDoc: boolean;
}

const VALID_STATES = new Set<CredentialMaintenanceState>([
  'active',
  'maintenance_read_only',
  'cutover_frozen',
]);

function normalizeTs(ts: unknown): MaintenanceTimestamp | null {
  if (!ts || typeof ts !== 'object') return null;
  const c = ts as {
    seconds?: unknown;
    nanoseconds?: unknown;
    _seconds?: unknown;
    _nanoseconds?: unknown;
  };
  const seconds = c.seconds ?? c._seconds;
  const nanoseconds = c.nanoseconds ?? c._nanoseconds;
  if (
    typeof seconds !== 'number' ||
    typeof nanoseconds !== 'number' ||
    !Number.isInteger(seconds) ||
    !Number.isInteger(nanoseconds) ||
    seconds < 0 ||
    nanoseconds < 0 ||
    nanoseconds >= 1_000_000_000
  ) {
    return null;
  }
  return { seconds, nanoseconds };
}

function areTsEqual(a: MaintenanceTimestamp | null, b: MaintenanceTimestamp | null): boolean {
  if (!a || !b) return false;
  return a.seconds === b.seconds && a.nanoseconds === b.nanoseconds;
}

function isProdRuntime(opts?: CredentialMaintenanceOptions): boolean {
  if (typeof opts?.isProduction === 'boolean') return opts.isProduction;
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production'
  );
}

export function resolveConfiguredMaintenanceMode(
  opts?: CredentialMaintenanceOptions
): CredentialMaintenanceState | 'invalid' {
  const hasExplicit =
    opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'configuredMode');
  const raw = String(
    hasExplicit ? opts?.configuredMode ?? '' : process.env.WP_CREDENTIAL_MAINTENANCE_MODE ?? ''
  ).trim();
  if (!raw) return 'active';
  if (raw === 'active' || raw === 'maintenance_read_only' || raw === 'cutover_frozen') {
    return raw;
  }
  return 'invalid';
}

export function isWriteFrozenState(state: CredentialMaintenanceState | string): boolean {
  return state === 'maintenance_read_only' || state === 'cutover_frozen';
}

export function assertMaintenanceAdapterTarget(
  adapter: { projectId: string; databaseId: string },
  opts?: CredentialMaintenanceOptions
): void {
  const isProd = isProdRuntime(opts);
  if (
    !adapter.databaseId ||
    adapter.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    adapter.databaseId.toLowerCase() === 'default'
  ) {
    throw new FirebaseAdminError(
      'ADMIN_DEFAULT_DATABASE_FORBIDDEN',
      'Default Firestore database is forbidden for maintenance state operations.',
      500
    );
  }
  const expectedProjectId =
    opts?.expectedProjectId ?? (isProd ? PRODUCTION_FIREBASE_PROJECT_ID : undefined);
  const expectedDatabaseId =
    opts?.expectedDatabaseId ?? (isProd ? PRODUCTION_FIREBASE_DATABASE_ID : undefined);
  if (expectedProjectId && adapter.projectId !== expectedProjectId) {
    throw new FirebaseAdminError(
      'ADMIN_PROJECT_MISMATCH',
      'Maintenance Firestore adapter projectId does not match configured project.',
      500
    );
  }
  if (expectedDatabaseId && adapter.databaseId !== expectedDatabaseId) {
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Maintenance Firestore adapter databaseId does not match configured named database.',
      500
    );
  }
}

export function parseDurableMaintenanceDoc(raw: unknown): DurableMaintenanceDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Durable maintenance control document is malformed.',
      503
    );
  }
  const rec = raw as Record<string, unknown>;
  const state = rec.state;
  if (typeof state !== 'string' || !VALID_STATES.has(state as CredentialMaintenanceState)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Durable maintenance control document contains an unsupported state.',
      503
    );
  }
  const generation = rec.generation;
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Durable maintenance control document requires a positive integer generation.',
      503
    );
  }
  const freezeTokenRaw = rec.freezeToken;
  let freezeToken: string | null = null;
  if (state === 'cutover_frozen') {
    if (typeof freezeTokenRaw !== 'string' || !freezeTokenRaw.trim()) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_INVALID_STATE',
        'Cutover-frozen maintenance state requires a valid freezeToken.',
        503
      );
    }
    freezeToken = freezeTokenRaw.trim();
  } else if (freezeTokenRaw !== undefined && freezeTokenRaw !== null) {
    if (typeof freezeTokenRaw !== 'string') {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_INVALID_STATE',
        'Durable maintenance freezeToken field is invalid.',
        503
      );
    }
    freezeToken = freezeTokenRaw.trim() || null;
  }

  const reason =
    typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.trim().slice(0, 240)
      : 'unspecified';
  const updatedBy =
    typeof rec.updatedBy === 'string' && rec.updatedBy.trim()
      ? rec.updatedBy.trim().slice(0, 128)
      : 'unknown';

  return {
    state: state as CredentialMaintenanceState,
    generation,
    freezeToken,
    reason,
    updatedBy,
    updatedAt: rec.updatedAt,
  };
}

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

function assertValidCompletionForUnfreeze(params: {
  currentDoc: DurableMaintenanceDoc;
  progressSnap: MaintenanceDocSnapshot<Record<string, unknown>>;
  completionSnap: MaintenanceDocSnapshot<Record<string, unknown>>;
  nowMs: number;
}): void {
  const { currentDoc, progressSnap, completionSnap, nowMs } = params;

  if (progressSnap.exists && progressSnap.data) {
    const pData = progressSnap.data;
    if (pData.leaseActive === true) {
      const leaseExp = pData.leaseExpiresAtMs;
      if (typeof leaseExp !== 'number' || !Number.isFinite(leaseExp) || leaseExp > nowMs) {
        throw new CredentialMaintenanceError(
          'MAINTENANCE_WORKER_ACTIVE',
          'Cannot unfreeze credential maintenance while an active relocation worker lease is held.',
          409,
          { maintenanceState: currentDoc.state, generation: currentDoc.generation }
        );
      }
      throw new CredentialMaintenanceError(
        'MAINTENANCE_RELOCATION_INCOMPLETE',
        'Relocation worker lease was not cleanly released or completed; verify relocation completion before unfreezing.',
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
  }

  if (!completionSnap.exists || !completionSnap.data) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Durable relocation completion verification is missing; run completion verification or abortCutoverFreeze first.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }

  const c = completionSnap.data;
  if (c.verified !== true) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Durable relocation completion record is not marked verified.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }
  if (
    c.maintenanceGeneration !== currentDoc.generation ||
    typeof c.freezeToken !== 'string' ||
    c.freezeToken !== currentDoc.freezeToken
  ) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Relocation completion verification is stale or bound to a different freeze generation/token.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }
  if (typeof c.migrationId !== 'string' || !c.migrationId.trim()) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Relocation completion verification is missing a valid migrationId.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }
  if (
    !isNonNegativeInt(c.totalScanned) ||
    !isNonNegativeInt(c.verifiedAlreadyRelocatedCount) ||
    c.totalScanned !== c.verifiedAlreadyRelocatedCount ||
    c.pendingRelocationCount !== 0 ||
    c.relocatedWithLegacyResidueCount !== 0 ||
    c.conflictingCount !== 0 ||
    c.malformedCount !== 0 ||
    c.orphanedCount !== 0 ||
    c.legacyCiphertextRemainingCount !== 0
  ) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Relocation completion verification shows unresolved, conflicting, malformed, orphaned, or legacy credential records remaining.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }
  if (
    typeof c.verifiedAtMs !== 'number' ||
    !Number.isFinite(c.verifiedAtMs) ||
    c.verifiedAtMs <= 0 ||
    c.verifiedAtMs > nowMs + 60_000
  ) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_RELOCATION_INCOMPLETE',
      'Relocation completion verification timestamp is invalid.',
      409,
      { maintenanceState: currentDoc.state, generation: currentDoc.generation }
    );
  }

  // If a progress doc exists for the current freeze generation, prove no worker checkpoint occurred after completion verification
  if (
    progressSnap.exists &&
    progressSnap.data &&
    progressSnap.data.maintenanceGeneration === currentDoc.generation
  ) {
    if (progressSnap.data.leaseActive === true) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_WORKER_ACTIVE',
        'Relocation worker lease became active; cannot exit cutover_frozen.',
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
    if (
      typeof progressSnap.data.migrationId === 'string' &&
      progressSnap.data.migrationId !== c.migrationId
    ) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_RELOCATION_INCOMPLETE',
        'Relocation completion migrationId does not match the latest worker progress record.',
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
    const progressTs = normalizeTs(progressSnap.updateTime);
    const completionProgressTs = normalizeTs(c.progressDocUpdateTime);
    if (!progressTs || !completionProgressTs || !areTsEqual(progressTs, completionProgressTs)) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_RELOCATION_INCOMPLETE',
        'Relocation progress document changed after completion verification; re-run completion verification.',
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
  }
}

/**
 * Non-mutating, zero-network status resolver safe for synchronous GET /api/health.
 */
export function getCredentialMaintenanceStatus(
  opts?: CredentialMaintenanceOptions
): SanitizedMaintenanceStatus {
  const configuredMode = resolveConfiguredMaintenanceMode(opts);
  if (configuredMode === 'invalid') {
    return {
      state: 'invalid',
      generation: null,
      writeFrozen: true,
      durableStateVerified: false,
      configuredMode: 'invalid',
      statusCode: 'MAINTENANCE_INVALID_STATE',
    };
  }

  const obs = opts?.observedState;
  if (obs) {
    const combinedFrozen = obs.writeFrozen || isWriteFrozenState(configuredMode);
    const effectiveState =
      obs.state === 'cutover_frozen' || configuredMode === 'cutover_frozen'
        ? 'cutover_frozen'
        : obs.state === 'maintenance_read_only' || configuredMode === 'maintenance_read_only'
          ? 'maintenance_read_only'
          : obs.state;
    return {
      state: effectiveState,
      generation: obs.generation,
      writeFrozen: combinedFrozen,
      durableStateVerified: obs.durableStateVerified,
      configuredMode,
      statusCode: combinedFrozen ? 'MAINTENANCE_WRITE_FROZEN' : obs.statusCode,
    };
  }

  const writeFrozen = isWriteFrozenState(configuredMode);
  return {
    state: configuredMode,
    generation: null,
    writeFrozen,
    durableStateVerified: false,
    configuredMode,
    statusCode: writeFrozen ? 'MAINTENANCE_WRITE_FROZEN' : 'ok',
  };
}

/**
 * Queries Firestore `systemMaintenance/wpCredentialCutover` on demand (never called by GET /api/health).
 */
export async function inspectDurableMaintenanceState(params: {
  adapter: MaintenanceFirestoreAdapter;
  options?: CredentialMaintenanceOptions;
}): Promise<SanitizedMaintenanceStatus & { docExisted: boolean }> {
  assertMaintenanceAdapterTarget(params.adapter, params.options);
  const configuredMode = resolveConfiguredMaintenanceMode(params.options);
  if (configuredMode === 'invalid') {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Configured WP_CREDENTIAL_MAINTENANCE_MODE is invalid.',
      503
    );
  }

  let snap: MaintenanceDocSnapshot;
  try {
    snap = await params.adapter.getDoc(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_CUTOVER_DOC_ID
    );
  } catch {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_STATE_UNAVAILABLE',
      'Unable to read durable credential maintenance control state; failing closed.',
      503
    );
  }

  const requireDurable = Boolean(
    isProdRuntime(params.options) || params.options?.requireDurableDoc === true
  );

  if (!snap.exists) {
    if (requireDurable) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_STATE_UNAVAILABLE',
        'Durable credential maintenance control document is missing in authoritative production mode.',
        503
      );
    }
    const frozen = isWriteFrozenState(configuredMode);
    return {
      state: configuredMode,
      generation: 0,
      writeFrozen: frozen,
      durableStateVerified: false,
      configuredMode,
      statusCode: frozen ? 'MAINTENANCE_WRITE_FROZEN' : 'ok',
      docExisted: false,
    };
  }

  const parsed = parseDurableMaintenanceDoc(snap.data);
  const effectiveFrozen = isWriteFrozenState(parsed.state) || isWriteFrozenState(configuredMode);
  const effectiveState: CredentialMaintenanceState =
    parsed.state === 'cutover_frozen' || configuredMode === 'cutover_frozen'
      ? 'cutover_frozen'
      : parsed.state === 'maintenance_read_only' || configuredMode === 'maintenance_read_only'
        ? 'maintenance_read_only'
        : 'active';

  return {
    state: effectiveState,
    generation: parsed.generation,
    writeFrozen: effectiveFrozen,
    durableStateVerified: true,
    configuredMode,
    statusCode: effectiveFrozen ? 'MAINTENANCE_WRITE_FROZEN' : 'ok',
    docExisted: true,
  };
}

export function assertConfiguredMaintenanceAllowsWrites(
  opts?: CredentialMaintenanceOptions
): void {
  const configuredMode = resolveConfiguredMaintenanceMode(opts);
  if (configuredMode === 'invalid') {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Configured credential maintenance mode is invalid; writes are blocked fail-closed.',
      503
    );
  }
  if (isWriteFrozenState(configuredMode)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_WRITE_FROZEN',
      `Credential operations are temporarily frozen (${configuredMode}). Wait for maintenance cutover completion and retry.`,
      503,
      { maintenanceState: configuredMode }
    );
  }
}

export async function preflightMaintenanceWriteCheck(params: {
  adapter: MaintenanceFirestoreAdapter;
  options?: CredentialMaintenanceOptions;
}): Promise<MaintenancePreflightLease> {
  assertMaintenanceAdapterTarget(params.adapter, params.options);
  assertConfiguredMaintenanceAllowsWrites(params.options);

  const requireDurable = Boolean(
    isProdRuntime(params.options) || params.options?.requireDurableDoc === true
  );

  let snap: MaintenanceDocSnapshot;
  try {
    snap = await params.adapter.getDoc(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_CUTOVER_DOC_ID
    );
  } catch {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_STATE_UNAVAILABLE',
      'Failed to verify durable credential maintenance control state before write; failing closed.',
      503
    );
  }

  if (!snap.exists) {
    if (requireDurable) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_STATE_UNAVAILABLE',
        'Durable maintenance control document is not initialized for authoritative production writes.',
        503
      );
    }
    return {
      expectedGeneration: 0,
      expectedState: 'active',
      docExisted: false,
      updateTime: null,
      requireDurableDoc: false,
    };
  }

  const updateTime = normalizeTs(snap.updateTime);
  if (!updateTime) {
    throw new CredentialMaintenanceError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Durable maintenance control document is missing valid updateTime concurrency metadata.',
      409
    );
  }

  const doc = parseDurableMaintenanceDoc(snap.data);
  if (isWriteFrozenState(doc.state)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_WRITE_FROZEN',
      `WordPress/WooCommerce credential writes are frozen during maintenance (${doc.state}, generation ${doc.generation}).`,
      503,
      { maintenanceState: doc.state, generation: doc.generation }
    );
  }

  return {
    expectedGeneration: doc.generation,
    expectedState: 'active',
    docExisted: true,
    updateTime,
    requireDurableDoc: requireDurable,
  };
}

/**
 * Enforces maintenance fencing strictly INSIDE the Firestore transaction before staging writes.
 * Aborts any in-flight mutation if maintenance became frozen OR generation incremented concurrently.
 */
export async function assertMaintenanceFencingInTransaction(
  tx: MaintenanceTransactionHandle,
  lease: MaintenancePreflightLease,
  options?: CredentialMaintenanceOptions
): Promise<void> {
  assertConfiguredMaintenanceAllowsWrites(options);

  let txSnap: MaintenanceDocSnapshot;
  try {
    txSnap = await tx.get(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID);
  } catch {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_STATE_UNAVAILABLE',
      'Failed to re-read durable maintenance control state inside transaction; aborting write.',
      503
    );
  }

  if (!txSnap.exists) {
    if (lease.docExisted || lease.requireDurableDoc) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_FENCING_MISMATCH',
        'Durable maintenance control document disappeared or changed concurrently; transaction aborted.',
        409
      );
    }
    return;
  }

  const txUpdateTime = normalizeTs(txSnap.updateTime);
  if (!txUpdateTime) {
    throw new CredentialMaintenanceError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Maintenance control document is missing valid updateTime inside transaction.',
      409
    );
  }

  const doc = parseDurableMaintenanceDoc(txSnap.data);
  if (isWriteFrozenState(doc.state)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_WRITE_FROZEN',
      `Credential mutation fenced inside transaction because maintenance entered "${doc.state}" (generation ${doc.generation}).`,
      503,
      { maintenanceState: doc.state, generation: doc.generation }
    );
  }

  if (!lease.docExisted) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_FENCING_MISMATCH',
      'Durable maintenance control document was initialized concurrently while operation was in flight; reload and retry.',
      409,
      { maintenanceState: doc.state, generation: doc.generation }
    );
  }

  if (
    doc.generation !== lease.expectedGeneration ||
    !areTsEqual(lease.updateTime, txUpdateTime)
  ) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_FENCING_MISMATCH',
      'Maintenance generation changed concurrently while operation was in flight; aborting stale write.',
      409,
      { maintenanceState: doc.state, generation: doc.generation }
    );
  }
}

const ALLOWED_TRANSITIONS: Record<
  CredentialMaintenanceState,
  Set<CredentialMaintenanceState>
> = {
  active: new Set(['maintenance_read_only']),
  maintenance_read_only: new Set(['cutover_frozen', 'active']),
  cutover_frozen: new Set(['active', 'maintenance_read_only']),
};

export async function transitionCredentialMaintenanceState(params: {
  adapter: MaintenanceFirestoreAdapter;
  operatorAuthorized: boolean;
  operatorId: string;
  targetState: CredentialMaintenanceState;
  expectedGeneration: number;
  reason: string;
  options?: CredentialMaintenanceOptions;
}): Promise<{
  state: CredentialMaintenanceState;
  generation: number;
  freezeToken: string | null;
  reason: string;
  updatedBy: string;
}> {
  if (params.operatorAuthorized !== true) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_UNAUTHORIZED',
      'Explicit operator authorization is required to alter credential maintenance state.',
      403
    );
  }
  const operatorId = typeof params.operatorId === 'string' ? params.operatorId.trim() : '';
  if (!operatorId || operatorId.length > 128) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_UNAUTHORIZED',
      'A valid operator identifier is required to alter credential maintenance state.',
      403
    );
  }
  if (!VALID_STATES.has(params.targetState)) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'Unsupported target maintenance state.',
      400
    );
  }
  if (!Number.isInteger(params.expectedGeneration) || params.expectedGeneration < 0) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_FENCING_MISMATCH',
      'expectedGeneration must be a non-negative integer.',
      409
    );
  }
  const reason =
    typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim().slice(0, 240)
      : '';
  if (!reason) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'A non-empty operational reason is required for maintenance state transitions.',
      400
    );
  }

  assertMaintenanceAdapterTarget(params.adapter, params.options);
  const nowFn = params.options?.now ?? Date.now;

  const stage1Snap = await params.adapter.getDoc(
    SYSTEM_MAINTENANCE_COLLECTION,
    WP_CREDENTIAL_CUTOVER_DOC_ID
  );
  const stage1Exists = stage1Snap.exists;
  const stage1UpdateTime = stage1Exists ? normalizeTs(stage1Snap.updateTime) : null;
  if (stage1Exists && !stage1UpdateTime) {
    throw new CredentialMaintenanceError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Maintenance control document is missing valid updateTime metadata.',
      409
    );
  }

  return params.adapter.runTransaction(async (tx) => {
    const txSnap = await tx.get(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_CUTOVER_DOC_ID
    );

    if (!stage1Exists) {
      if (txSnap.exists) {
        throw new CredentialMaintenanceError(
          'CONCURRENT_MODIFICATION',
          'Maintenance control document was created concurrently.',
          409
        );
      }
      if (params.expectedGeneration !== 0) {
        throw new CredentialMaintenanceError(
          'MAINTENANCE_FENCING_MISMATCH',
          'Maintenance control document does not exist yet (expectedGeneration must be 0).',
          409
        );
      }
      if (
        params.targetState !== 'active' &&
        params.targetState !== 'maintenance_read_only'
      ) {
        throw new CredentialMaintenanceError(
          'MAINTENANCE_INVALID_TRANSITION',
          'Cannot initialize maintenance directly into cutover_frozen; initialize active or maintenance_read_only first.',
          409
        );
      }
      const nextGeneration = 1;
      tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID, {
        state: params.targetState,
        generation: nextGeneration,
        freezeToken: null,
        reason,
        updatedBy: operatorId,
        updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
      });
      return {
        state: params.targetState,
        generation: nextGeneration,
        freezeToken: null,
        reason,
        updatedBy: operatorId,
      };
    }

    if (!txSnap.exists || !txSnap.data) {
      throw new CredentialMaintenanceError(
        'CONCURRENT_MODIFICATION',
        'Maintenance control document was removed or altered concurrently.',
        409
      );
    }
    const txUpdateTime = normalizeTs(txSnap.updateTime);
    if (!txUpdateTime) {
      throw new CredentialMaintenanceError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Maintenance control document missing updateTime in transaction.',
        409
      );
    }
    if (!areTsEqual(stage1UpdateTime, txUpdateTime)) {
      throw new CredentialMaintenanceError(
        'CONCURRENT_MODIFICATION',
        'Maintenance control document was modified concurrently.',
        409
      );
    }

    const currentDoc = parseDurableMaintenanceDoc(txSnap.data);
    if (currentDoc.generation !== params.expectedGeneration) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_FENCING_MISMATCH',
        `Maintenance generation mismatch: expected ${params.expectedGeneration}, found ${currentDoc.generation}.`,
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }

    const allowedNext = ALLOWED_TRANSITIONS[currentDoc.state];
    if (!allowedNext.has(params.targetState)) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_INVALID_TRANSITION',
        `Invalid maintenance state transition from "${currentDoc.state}" to "${params.targetState}".`,
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }

    // Exiting cutover_frozen requires verified durable completion AND zero active worker leases.
    if (currentDoc.state === 'cutover_frozen') {
      const [progressSnap, completionSnap] = await Promise.all([
        tx.get<Record<string, unknown>>(
          SYSTEM_MAINTENANCE_COLLECTION,
          WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
        ),
        tx.get<Record<string, unknown>>(
          SYSTEM_MAINTENANCE_COLLECTION,
          WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID
        ),
      ]);
      assertValidCompletionForUnfreeze({
        currentDoc,
        progressSnap,
        completionSnap,
        nowMs: nowFn(),
      });
    }

    const nextGeneration = currentDoc.generation + 1;
    const nextFreezeToken =
      params.targetState === 'cutover_frozen'
        ? `frz_${nextGeneration}_${crypto.randomBytes(8).toString('hex')}`
        : null;

    if (params.targetState === 'cutover_frozen') {
      // Invalidate any stale completion record whenever entering a fresh freeze generation
      tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
        verified: false,
        invalidatedAtGeneration: nextGeneration,
        updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
      });
    }

    tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID, {
      state: params.targetState,
      generation: nextGeneration,
      freezeToken: nextFreezeToken,
      reason,
      updatedBy: operatorId,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    });

    return {
      state: params.targetState,
      generation: nextGeneration,
      freezeToken: nextFreezeToken,
      reason,
      updatedBy: operatorId,
    };
  });
}

/**
 * Controlled emergency abort out of `cutover_frozen` strictly into `maintenance_read_only`
 * (NEVER directly to `active`). Blocks if an unexpired worker lease is still active.
 */
export async function abortCredentialCutoverFreeze(params: {
  adapter: MaintenanceFirestoreAdapter;
  operatorAuthorized: boolean;
  operatorId: string;
  abortConfirmed: boolean;
  expectedGeneration: number;
  expectedFreezeToken?: string;
  abortReason: string;
  options?: CredentialMaintenanceOptions;
}): Promise<{
  state: 'maintenance_read_only';
  generation: number;
  freezeToken: null;
  reason: string;
  updatedBy: string;
  abortedFromGeneration: number;
  clearedExpiredWorkerLease: boolean;
}> {
  if (params.operatorAuthorized !== true) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_UNAUTHORIZED',
      'Explicit operator authorization is required to abort cutover freeze.',
      403
    );
  }
  const operatorId = typeof params.operatorId === 'string' ? params.operatorId.trim() : '';
  if (!operatorId || operatorId.length > 128) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_UNAUTHORIZED',
      'A valid operator identifier is required to abort cutover freeze.',
      403
    );
  }
  if (params.abortConfirmed !== true) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_ABORT_CONFIRMATION_REQUIRED',
      'Explicit abortConfirmed=true acknowledgment is required to abort cutover freeze to read-only maintenance.',
      400
    );
  }
  if (!Number.isInteger(params.expectedGeneration) || params.expectedGeneration < 1) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_FENCING_MISMATCH',
      'expectedGeneration must be a positive integer.',
      409
    );
  }
  const abortReason =
    typeof params.abortReason === 'string' && params.abortReason.trim()
      ? params.abortReason.trim().slice(0, 200)
      : '';
  if (!abortReason) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_INVALID_STATE',
      'A non-empty abortReason is required to abort cutover freeze.',
      400
    );
  }

  assertMaintenanceAdapterTarget(params.adapter, params.options);
  const nowFn = params.options?.now ?? Date.now;

  const stage1Snap = await params.adapter.getDoc(
    SYSTEM_MAINTENANCE_COLLECTION,
    WP_CREDENTIAL_CUTOVER_DOC_ID
  );
  if (!stage1Snap.exists) {
    throw new CredentialMaintenanceError(
      'MAINTENANCE_STATE_UNAVAILABLE',
      'Durable maintenance control document does not exist.',
      409
    );
  }
  const stage1UpdateTime = normalizeTs(stage1Snap.updateTime);
  if (!stage1UpdateTime) {
    throw new CredentialMaintenanceError(
      'CONCURRENCY_METADATA_REQUIRED',
      'Maintenance control document is missing valid updateTime metadata.',
      409
    );
  }

  return params.adapter.runTransaction(async (tx) => {
    const txSnap = await tx.get(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_CUTOVER_DOC_ID
    );
    if (!txSnap.exists || !txSnap.data) {
      throw new CredentialMaintenanceError(
        'CONCURRENT_MODIFICATION',
        'Maintenance control document disappeared concurrently.',
        409
      );
    }
    const txUpdateTime = normalizeTs(txSnap.updateTime);
    if (!txUpdateTime) {
      throw new CredentialMaintenanceError(
        'CONCURRENCY_METADATA_REQUIRED',
        'Maintenance control document missing updateTime in transaction.',
        409
      );
    }
    if (!areTsEqual(stage1UpdateTime, txUpdateTime)) {
      throw new CredentialMaintenanceError(
        'CONCURRENT_MODIFICATION',
        'Maintenance control document was modified concurrently.',
        409
      );
    }

    const currentDoc = parseDurableMaintenanceDoc(txSnap.data);
    if (currentDoc.state !== 'cutover_frozen') {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_INVALID_TRANSITION',
        `Cutover freeze abort requires current state "cutover_frozen" (found "${currentDoc.state}").`,
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
    if (currentDoc.generation !== params.expectedGeneration) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_FENCING_MISMATCH',
        `Maintenance generation mismatch: expected ${params.expectedGeneration}, found ${currentDoc.generation}.`,
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }
    if (
      params.expectedFreezeToken !== undefined &&
      params.expectedFreezeToken.trim() !== currentDoc.freezeToken
    ) {
      throw new CredentialMaintenanceError(
        'MAINTENANCE_FENCING_MISMATCH',
        'Freeze token mismatch during cutover abort.',
        409,
        { maintenanceState: currentDoc.state, generation: currentDoc.generation }
      );
    }

    const nowMs = nowFn();
    const progressSnap = await tx.get<Record<string, unknown>>(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
    );
    let clearedExpiredWorkerLease = false;
    if (progressSnap.exists && progressSnap.data && progressSnap.data.leaseActive === true) {
      const leaseExp = progressSnap.data.leaseExpiresAtMs;
      if (typeof leaseExp !== 'number' || !Number.isFinite(leaseExp) || leaseExp > nowMs) {
        throw new CredentialMaintenanceError(
          'MAINTENANCE_WORKER_ACTIVE',
          'Cannot abort cutover freeze while an active relocation worker lease has not expired.',
          409,
          { maintenanceState: currentDoc.state, generation: currentDoc.generation }
        );
      }
      clearedExpiredWorkerLease = true;
      tx.update(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
        status: 'aborted',
        leaseActive: false,
        abortedBy: operatorId,
        abortedAtGeneration: currentDoc.generation,
        updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
      });
    }

    tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID, {
      verified: false,
      abortedAtGeneration: currentDoc.generation,
      abortedBy: operatorId,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    });

    const nextGeneration = currentDoc.generation + 1;
    const formattedReason = `CUTOVER_ABORTED: ${abortReason}`.slice(0, 240);

    tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID, {
      state: 'maintenance_read_only',
      generation: nextGeneration,
      freezeToken: null,
      abortedFromGeneration: currentDoc.generation,
      abortedBy: operatorId,
      reason: formattedReason,
      updatedBy: operatorId,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    });

    return {
      state: 'maintenance_read_only',
      generation: nextGeneration,
      freezeToken: null,
      reason: formattedReason,
      updatedBy: operatorId,
      abortedFromGeneration: currentDoc.generation,
      clearedExpiredWorkerLease,
    };
  });
}

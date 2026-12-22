import crypto from 'node:crypto';
import { FieldPath, FieldValue, type Firestore } from 'firebase-admin/firestore';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  FirebaseAdminError,
  getFirebaseAdminBinding,
  validateFirebaseAdminConfig,
  type FirebaseAdminRuntimeOptions,
} from './firebaseAdmin.ts';
import {
  VaultError,
  decryptSecretsWithMeta,
  encryptSecretsV2,
  getCiphertextVersion,
  type VaultAadContext,
  type VaultRuntimeOptions,
} from './cryptoVault.ts';
import {
  CredentialMaintenanceError,
  MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
  SYSTEM_MAINTENANCE_COLLECTION,
  WP_CREDENTIAL_CUTOVER_DOC_ID,
  WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID,
  WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
  assertMaintenanceAdapterTarget,
  inspectDurableMaintenanceState,
  parseDurableMaintenanceDoc,
  type CredentialMaintenanceOptions,
  type DurableRelocationCompletionDoc,
  type MaintenanceDocSnapshot,
  type MaintenanceTimestamp,
} from './credentialMaintenance.ts';
import {
  AuthoritativeReadinessError,
  EXPECTED_PRODUCTION_DATABASE_ID,
  EXPECTED_PRODUCTION_PROJECT_ID,
  getDefaultAuthoritativeReadinessEngine,
  validateProbeTimeoutMs,
  type AuthoritativeReadinessConfig,
  type AuthoritativeReadinessEngine,
  type RestrictedClientRuleVerifier,
} from './authoritativeReadiness.ts';
import { createDefaultRestrictedClientRuleVerifier } from './restrictedClientRuleVerifier.ts';
import { getFirebaseConfig } from './firebaseAuth.ts';
import {
  DELETE_FIELD_SENTINEL,
  SERVER_TIMESTAMP_SENTINEL,
  normalizeExactTimestamp,
  resolveWpCredentialStorageMode,
  type AdminCredentialFirestoreAdapter,
  type AdminTransactionHandle,
  type WpConnectionPublicMeta,
  type WpConnectionSecretDoc,
} from './wpCredentialStore.ts';
import type { WpSecrets } from './wordpress.ts';

export {
  WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID,
  WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID,
};

export const DEFAULT_RELOCATION_BATCH_SIZE = 25;
export const MAX_RELOCATION_BATCH_SIZE = 100;
export const DEFAULT_RELOCATION_LEASE_TTL_MS = 60_000;
export const MIN_RELOCATION_LEASE_TTL_MS = 5_000;
export const MAX_RELOCATION_LEASE_TTL_MS = 300_000;

export type RelocationCategory =
  | 'already_relocated'
  | 'pending_relocation'
  | 'relocated_with_legacy_residue'
  | 'conflicting'
  | 'malformed'
  | 'orphaned';

export type RelocationErrorCode =
  | 'RELOCATION_NOT_FROZEN'
  | 'RELOCATION_GENERATION_MISMATCH'
  | 'RELOCATION_CONFIRMATION_REQUIRED'
  | 'RELOCATION_WORKER_CONFLICT'
  | 'RELOCATION_INVALID_BATCH_SIZE'
  | 'RELOCATION_INVALID_CONFIG'
  | 'RELOCATION_PREREQUISITES_UNAVAILABLE'
  | 'RELOCATION_TARGET_MISMATCH'
  | 'RELOCATION_LEASE_LOST'
  | 'RELOCATION_LEASE_EXPIRED'
  | 'RELOCATION_INCOMPLETE'
  | 'RELOCATION_ABORTED';

export class CredentialRelocationError extends Error {
  readonly code: RelocationErrorCode;
  readonly status: number;

  constructor(code: RelocationErrorCode, message: string, status = 409) {
    super(message);
    this.name = 'CredentialRelocationError';
    this.code = code;
    this.status = status;
  }
}

export interface RelocationFirestoreAdapter extends AdminCredentialFirestoreAdapter {
  listDocIds(
    collectionPath: string,
    params: { afterDocId?: string | null; limit: number }
  ): Promise<string[]>;
}

export const DEFAULT_RELOCATION_EVIDENCE_MAX_AGE_MS = 300_000;
export const MIN_RELOCATION_EVIDENCE_MAX_AGE_MS = 5_000;
export const MAX_RELOCATION_EVIDENCE_MAX_AGE_MS = 900_000;

export interface RelocationOperatorAuthBinding {
  authMethod: 'iam_admin_cli' | 'verified_operator_session';
  authorizedBy: string;
  credentialFingerprint: string;
  verifiedAtMs?: number;
  authorizationProof?: string;
}

export interface LegacyWriterShutdownEvidence {
  verified: true;
  verifierId: string;
  projectId: string;
  databaseId: string;
  maintenanceState: 'cutover_frozen';
  maintenanceGeneration: number;
  freezeToken: string;
  attemptId: string;
  legacyWritersStopped: true;
  checkedAtMs: number;
  expiresAtMs: number;
}

export interface LegacyWriterShutdownVerifier {
  readonly verifierId: string;
  readonly isConfigured: boolean;
  readonly isSynthetic?: boolean;
  verifyLegacyWritersShutdown(ctx: {
    projectId: string;
    databaseId: string;
    maintenanceGeneration: number;
    freezeToken: string;
    attemptId: string;
    signal: AbortSignal;
  }): Promise<LegacyWriterShutdownEvidence>;
}

export interface RelocationOperatorAuthorizationEvidence {
  authorized: true;
  verifierId: string;
  authMethod: 'iam_admin_cli' | 'verified_operator_session';
  operatorId: string;
  projectId: string;
  databaseId: string;
  maintenanceGeneration: number;
  freezeToken: string;
  attemptId: string;
  signatureOrAssertionVerified: true;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface RelocationOperatorAuthorizationVerifier {
  readonly verifierId: string;
  readonly isConfigured: boolean;
  readonly isSynthetic?: boolean;
  verifyOperatorAuthorization(ctx: {
    operatorId: string;
    operatorAuth?: RelocationOperatorAuthBinding;
    projectId: string;
    databaseId: string;
    maintenanceGeneration: number;
    freezeToken: string;
    attemptId: string;
    signal: AbortSignal;
  }): Promise<RelocationOperatorAuthorizationEvidence>;
}

export interface SanitizedRelocationRecordReport {
  websiteId: string;
  category: RelocationCategory;
  code: string;
  vaultVersion: 'v1' | 'v2' | null;
  action: 'none' | 'relocated' | 'cleaned_residue' | 'skipped';
}

export interface RelocationCounts {
  already_relocated: number;
  pending_relocation: number;
  relocated_with_legacy_residue: number;
  conflicting: number;
  malformed: number;
  orphaned: number;
}

export interface RelocationRunReport {
  dryRun: boolean;
  executed: boolean;
  projectId: string;
  databaseId: string;
  maintenanceState: string;
  maintenanceGeneration: number | null;
  freezeToken: string | null;
  migrationId: string | null;
  leaseGeneration: number | null;
  leaseToken: string | null;
  batchSize: number;
  resumedFromDocId: string | null;
  lastProcessedDocId: string | null;
  totalScanned: number;
  mutatedCount: number;
  cleanedResidueCount: number;
  counts: RelocationCounts;
  records: SanitizedRelocationRecordReport[];
  completed: boolean;
  workerId: string | null;
}

export interface RelocationCompletionVerificationReport {
  verified: true;
  projectId: string;
  databaseId: string;
  maintenanceGeneration: number;
  freezeToken: string;
  migrationId: string;
  totalScanned: number;
  verifiedAlreadyRelocatedCount: number;
  legacyCiphertextRemainingCount: 0;
  counts: RelocationCounts;
}

export interface RelocationRuntimeOptions {
  adminRuntimeOptions?: FirebaseAdminRuntimeOptions;
  vaultRuntimeOptions?: VaultRuntimeOptions;
  maintenanceOptions?: CredentialMaintenanceOptions;
  getFirebaseConfig?: typeof getFirebaseConfig;
  now?: () => number;
  leaseTtlMs?: number;
  probeTimeoutMs?: number;
  evidenceMaxAgeMs?: number;
  storageMode?: string;
  readinessEngine?: AuthoritativeReadinessEngine;
  readinessConfig?: AuthoritativeReadinessConfig;
  clientRuleVerifier?: RestrictedClientRuleVerifier;
  legacyWriterShutdownVerifier?: LegacyWriterShutdownVerifier;
  operatorAuthorizationVerifier?: RelocationOperatorAuthorizationVerifier;
  /** Must be explicit true; missing or false fails closed. Not sufficient alone in production. */
  legacyWritersShutdownVerified?: boolean;
  /** Non-production test-only confirmation that candidate client rules are enforced. */
  rulesCutoverVerified?: boolean;
  /** Non-production test-only escape to accept synthetic operatorAuth without live Admin SA env vars. */
  allowSyntheticOperatorAuthForTest?: boolean;
  isProduction?: boolean;
}

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_WORKER_ID_RE = /^[a-zA-Z0-9._:-]{3,96}$/;
const VALID_MIGRATION_ID_RE = /^[a-zA-Z0-9._:-]{3,128}$/;
const MAX_CLOCK_SKEW_BEFORE_MS = 1_000;
const MAX_CLOCK_SKEW_FUTURE_MS = 5_000;
const usedRelocationPrerequisiteAttemptIds = new Set<string>();

function recordUsedRelocationAttemptId(attemptId: string): void {
  if (usedRelocationPrerequisiteAttemptIds.has(attemptId)) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Replayed relocation prerequisite verification attemptId detected.',
      409
    );
  }
  usedRelocationPrerequisiteAttemptIds.add(attemptId);
  if (usedRelocationPrerequisiteAttemptIds.size > 1024) {
    const oldest = usedRelocationPrerequisiteAttemptIds.values().next().value;
    if (typeof oldest === 'string') {
      usedRelocationPrerequisiteAttemptIds.delete(oldest);
    }
  }
}

export function validateEvidenceMaxAgeMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_RELOCATION_EVIDENCE_MAX_AGE_MS;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_RELOCATION_EVIDENCE_MAX_AGE_MS ||
    raw > MAX_RELOCATION_EVIDENCE_MAX_AGE_MS
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      `Relocation evidenceMaxAgeMs must be an integer between ${MIN_RELOCATION_EVIDENCE_MAX_AGE_MS}ms and ${MAX_RELOCATION_EVIDENCE_MAX_AGE_MS}ms.`,
      400
    );
  }
  return raw;
}

export function createUnavailableLegacyWriterShutdownVerifier(): LegacyWriterShutdownVerifier {
  return {
    verifierId: 'unconfigured_legacy_writer_shutdown_verifier',
    isConfigured: false,
    isSynthetic: false,
    async verifyLegacyWritersShutdown() {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Trusted legacy-writer shutdown verification provider is not provisioned; live credential relocation remains unavailable by default.',
        503
      );
    },
  };
}

export function createUnavailableOperatorAuthorizationVerifier(): RelocationOperatorAuthorizationVerifier {
  return {
    verifierId: 'unconfigured_operator_authorization_verifier',
    isConfigured: false,
    isSynthetic: false,
    async verifyOperatorAuthorization() {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Genuine production operator authorization provider is not provisioned; caller IDs, CLI flags, and Admin credential fingerprints are insufficient.',
        503
      );
    },
  };
}

export function validateLegacyWriterShutdownEvidence(
  evidence: unknown,
  expectation: {
    expectedVerifierId: string;
    projectId: string;
    databaseId: string;
    maintenanceGeneration: number;
    freezeToken: string;
    attemptId: string;
    attemptStartedAtMs: number;
    nowMs: number;
    maxAgeMs: number;
  }
): LegacyWriterShutdownEvidence {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown verification returned malformed evidence.',
      503
    );
  }
  const ev = evidence as Partial<LegacyWriterShutdownEvidence>;
  if (ev.verified !== true || ev.legacyWritersStopped !== true) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown verifier did not confirm all legacy writers are stopped.',
      409
    );
  }
  if (typeof ev.verifierId !== 'string' || !ev.verifierId.trim() || ev.verifierId !== expectation.expectedVerifierId) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown evidence verifierId mismatch.',
      409
    );
  }
  if (
    ev.projectId !== expectation.projectId ||
    ev.databaseId !== expectation.databaseId ||
    ev.databaseId === DEFAULT_FIRESTORE_DATABASE_ID
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_TARGET_MISMATCH',
      'Legacy-writer shutdown evidence target projectId or databaseId mismatch.',
      409
    );
  }
  if (
    ev.maintenanceState !== 'cutover_frozen' ||
    ev.maintenanceGeneration !== expectation.maintenanceGeneration ||
    ev.freezeToken !== expectation.freezeToken
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      'Legacy-writer shutdown evidence maintenance generation or freezeToken mismatch.',
      409
    );
  }
  if (typeof ev.attemptId !== 'string' || !ev.attemptId.trim() || ev.attemptId !== expectation.attemptId) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown evidence attemptId mismatch or missing.',
      409
    );
  }
  if (
    typeof ev.checkedAtMs !== 'number' ||
    !Number.isFinite(ev.checkedAtMs) ||
    !Number.isInteger(ev.checkedAtMs) ||
    ev.checkedAtMs <= 0 ||
    typeof ev.expiresAtMs !== 'number' ||
    !Number.isFinite(ev.expiresAtMs) ||
    !Number.isInteger(ev.expiresAtMs) ||
    ev.expiresAtMs <= ev.checkedAtMs
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown evidence timestamps are invalid.',
      503
    );
  }
  if (
    ev.checkedAtMs < expectation.attemptStartedAtMs - MAX_CLOCK_SKEW_BEFORE_MS ||
    ev.checkedAtMs > expectation.nowMs + MAX_CLOCK_SKEW_FUTURE_MS ||
    expectation.nowMs - ev.checkedAtMs > expectation.maxAgeMs ||
    ev.expiresAtMs <= expectation.nowMs
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy-writer shutdown evidence is stale or expired.',
      409
    );
  }

  return ev as LegacyWriterShutdownEvidence;
}

export function validateOperatorAuthorizationEvidence(
  evidence: unknown,
  expectation: {
    expectedVerifierId: string;
    operatorId: string;
    projectId: string;
    databaseId: string;
    maintenanceGeneration: number;
    freezeToken: string;
    attemptId: string;
    attemptStartedAtMs: number;
    nowMs: number;
    maxAgeMs: number;
  }
): RelocationOperatorAuthorizationEvidence {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization verifier returned malformed evidence.',
      403
    );
  }
  const ev = evidence as Partial<RelocationOperatorAuthorizationEvidence>;
  if (
    ev.authorized !== true ||
    ev.signatureOrAssertionVerified !== true ||
    (ev.authMethod !== 'iam_admin_cli' && ev.authMethod !== 'verified_operator_session')
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization verifier did not confirm a valid signed/verified authorization.',
      403
    );
  }
  if (typeof ev.verifierId !== 'string' || !ev.verifierId.trim() || ev.verifierId !== expectation.expectedVerifierId) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization evidence verifierId mismatch.',
      403
    );
  }
  if (typeof ev.operatorId !== 'string' || ev.operatorId.trim() !== expectation.operatorId) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization evidence operatorId mismatch.',
      403
    );
  }
  if (
    ev.projectId !== expectation.projectId ||
    ev.databaseId !== expectation.databaseId ||
    ev.databaseId === DEFAULT_FIRESTORE_DATABASE_ID
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_TARGET_MISMATCH',
      'Operator authorization evidence target projectId or databaseId mismatch.',
      409
    );
  }
  if (
    ev.maintenanceGeneration !== expectation.maintenanceGeneration ||
    ev.freezeToken !== expectation.freezeToken
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      'Operator authorization evidence maintenance generation or freezeToken mismatch.',
      409
    );
  }
  if (typeof ev.attemptId !== 'string' || !ev.attemptId.trim() || ev.attemptId !== expectation.attemptId) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization evidence attemptId mismatch or missing.',
      403
    );
  }
  if (
    typeof ev.issuedAtMs !== 'number' ||
    !Number.isFinite(ev.issuedAtMs) ||
    !Number.isInteger(ev.issuedAtMs) ||
    ev.issuedAtMs <= 0 ||
    typeof ev.expiresAtMs !== 'number' ||
    !Number.isFinite(ev.expiresAtMs) ||
    !Number.isInteger(ev.expiresAtMs) ||
    ev.expiresAtMs <= ev.issuedAtMs
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization evidence timestamps are invalid.',
      403
    );
  }
  if (
    ev.issuedAtMs < expectation.attemptStartedAtMs - MAX_CLOCK_SKEW_BEFORE_MS ||
    ev.issuedAtMs > expectation.nowMs + MAX_CLOCK_SKEW_FUTURE_MS ||
    expectation.nowMs - ev.issuedAtMs > expectation.maxAgeMs ||
    ev.expiresAtMs <= expectation.nowMs
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Operator authorization evidence is stale or expired.',
      403
    );
  }

  return ev as RelocationOperatorAuthorizationEvidence;
}

async function runRelocationCheckWithTimeout<T>(
  op: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new CredentialRelocationError(
              'RELOCATION_PREREQUISITES_UNAVAILABLE',
              timeoutMessage,
              503
            )
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function isProductionRuntime(options?: RelocationRuntimeOptions): boolean {
  if (typeof options?.isProduction === 'boolean') return options.isProduction;
  if (typeof options?.adminRuntimeOptions?.isProduction === 'boolean') {
    return options.adminRuntimeOptions.isProduction;
  }
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production'
  );
}

function emptyCounts(): RelocationCounts {
  return {
    already_relocated: 0,
    pending_relocation: 0,
    relocated_with_legacy_residue: 0,
    conflicting: 0,
    malformed: 0,
    orphaned: 0,
  };
}

function validateBatchSize(raw: number | undefined): number {
  const val = raw === undefined ? DEFAULT_RELOCATION_BATCH_SIZE : raw;
  if (!Number.isInteger(val) || val < 1 || val > MAX_RELOCATION_BATCH_SIZE) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_BATCH_SIZE',
      `Relocation batchSize must be an integer between 1 and ${MAX_RELOCATION_BATCH_SIZE}.`,
      400
    );
  }
  return val;
}

export function validateLeaseTtlMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_RELOCATION_LEASE_TTL_MS;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_RELOCATION_LEASE_TTL_MS ||
    raw > MAX_RELOCATION_LEASE_TTL_MS
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      `Relocation leaseTtlMs must be an integer between ${MIN_RELOCATION_LEASE_TTL_MS}ms and ${MAX_RELOCATION_LEASE_TTL_MS}ms.`,
      400
    );
  }
  return raw;
}

function validateMaxBatches(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1 || raw > 10_000) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      'Relocation maxBatches must be an integer between 1 and 10000.',
      400
    );
  }
  return raw;
}

function validateWorkerId(raw?: string): string {
  if (raw === undefined) {
    return `reloc_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed !== raw || !VALID_WORKER_ID_RE.test(trimmed)) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      'Relocation workerId must be 3-96 characters of [a-zA-Z0-9._:-].',
      400
    );
  }
  return trimmed;
}

function validateOptionalMigrationId(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed !== raw || !VALID_MIGRATION_ID_RE.test(trimmed)) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      'Relocation migrationId must be 3-128 characters of [a-zA-Z0-9._:-].',
      400
    );
  }
  return trimmed;
}

function areTsEqual(a: MaintenanceTimestamp | null, b: MaintenanceTimestamp | null): boolean {
  if (!a || !b) return false;
  return a.seconds === b.seconds && a.nanoseconds === b.nanoseconds;
}

function assertStage1Match<T>(
  preSnap: MaintenanceDocSnapshot<T>,
  txSnap: MaintenanceDocSnapshot<T>,
  label: string
): void {
  if (preSnap.exists !== txSnap.exists) {
    throw new CredentialMaintenanceError(
      'CONCURRENT_MODIFICATION',
      `${label} existence changed concurrently during relocation transaction.`,
      409
    );
  }
  if (!preSnap.exists) return;

  const preTs = normalizeExactTimestamp(preSnap.updateTime);
  const txTs = normalizeExactTimestamp(txSnap.updateTime);
  if (preTs === null && txTs === null) {
    return;
  }
  if (!preTs || !txTs || !areTsEqual(preTs, txTs)) {
    throw new CredentialMaintenanceError(
      'CONCURRENT_MODIFICATION',
      `${label} updateTime changed concurrently during relocation transaction.`,
      409
    );
  }
}

function translateAdminWritePayload(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      continue;
    }
    if (v === SERVER_TIMESTAMP_SENTINEL || v === MAINTENANCE_SERVER_TIMESTAMP_SENTINEL) {
      out[k] = FieldValue.serverTimestamp();
    } else if (v === DELETE_FIELD_SENTINEL) {
      out[k] = FieldValue.delete();
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Creates a bounded, named-database-only Admin SDK relocation adapter.
 * Uses cursor-based `.orderBy(FieldPath.documentId()).limit(n)` queries and never loads full collections.
 */
export function createRealRelocationFirestoreAdapter(
  options?: RelocationRuntimeOptions
): RelocationFirestoreAdapter {
  const getCfg = options?.getFirebaseConfig ?? getFirebaseConfig;
  const firebaseCfg = getCfg();
  const binding = getFirebaseAdminBinding({
    projectId: firebaseCfg.projectId,
    databaseId: firebaseCfg.firestoreDatabaseId,
    ...(options?.adminRuntimeOptions || {}),
  });
  const db: Firestore = binding.db;
  if (
    !binding.databaseId ||
    binding.databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    db.databaseId !== binding.databaseId ||
    db.databaseId === DEFAULT_FIRESTORE_DATABASE_ID
  ) {
    throw new FirebaseAdminError(
      'ADMIN_DATABASE_MISMATCH',
      'Credential relocation adapter must target a named Firestore database.',
      500
    );
  }

  return {
    projectId: binding.projectId,
    databaseId: binding.databaseId,
    async getDoc<T = Record<string, unknown>>(collectionPath: string, docId: string) {
      const snap = await db.collection(collectionPath).doc(docId).get();
      return {
        exists: snap.exists,
        id: snap.id,
        updateTime: snap.exists ? normalizeExactTimestamp(snap.updateTime) : null,
        data: snap.exists ? ((snap.data() as T | undefined) ?? null) : null,
      };
    },
    async listDocIds(collectionPath: string, params: { afterDocId?: string | null; limit: number }) {
      const boundedLimit = validateBatchSize(params.limit);
      let query = db
        .collection(collectionPath)
        .orderBy(FieldPath.documentId())
        .select()
        .limit(boundedLimit);
      if (params.afterDocId) {
        query = query.startAfter(params.afterDocId);
      }
      const snap = await query.get();
      return snap.docs.map((d) => d.id);
    },
    async runTransaction<R>(fn: (tx: AdminTransactionHandle) => Promise<R>): Promise<R> {
      return db.runTransaction(async (fsTx) => {
        const handle: AdminTransactionHandle = {
          async get<T = Record<string, unknown>>(collectionPath: string, docId: string) {
            const ref = db.collection(collectionPath).doc(docId);
            const snap = await fsTx.get(ref);
            return {
              exists: snap.exists,
              id: snap.id,
              updateTime: snap.exists ? normalizeExactTimestamp(snap.updateTime) : null,
              data: snap.exists ? ((snap.data() as T | undefined) ?? null) : null,
            };
          },
          set(collectionPath, docId, data) {
            fsTx.set(db.collection(collectionPath).doc(docId), translateAdminWritePayload(data));
          },
          update(collectionPath, docId, data) {
            fsTx.update(db.collection(collectionPath).doc(docId), translateAdminWritePayload(data));
          },
          delete(collectionPath, docId) {
            fsTx.delete(db.collection(collectionPath).doc(docId));
          },
        };
        return fn(handle);
      });
    },
  };
}

function buildContext(params: {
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

function hasValidCredentialPayload(secrets: WpSecrets): boolean {
  const hasWp = Boolean(secrets.wpUsername?.trim() && secrets.wpAppPassword?.trim());
  const hasWc = Boolean(secrets.wcConsumerKey?.trim() && secrets.wcConsumerSecret?.trim());
  return hasWp || hasWc;
}

function areSecretsEquivalent(a: WpSecrets, b: WpSecrets): boolean {
  return (
    (a.wpUsername || '') === (b.wpUsername || '') &&
    (a.wpAppPassword || '') === (b.wpAppPassword || '') &&
    (a.wcConsumerKey || '') === (b.wcConsumerKey || '') &&
    (a.wcConsumerSecret || '') === (b.wcConsumerSecret || '')
  );
}

interface ClassificationDecision {
  category: RelocationCategory;
  code: string;
  vaultVersion: 'v1' | 'v2' | null;
  ownerId?: string;
  decryptedLegacyVersion?: 'v1' | 'v2';
  decryptedLegacySecrets?: WpSecrets;
  connData?: WpConnectionPublicMeta;
  secretData?: WpConnectionSecretDoc;
}

function classifyFromSnapshots(params: {
  projectId: string;
  databaseId: string;
  websiteId: string;
  websiteSnap: MaintenanceDocSnapshot<{ ownerId?: unknown }>;
  connSnap: MaintenanceDocSnapshot<WpConnectionPublicMeta>;
  secretSnap: MaintenanceDocSnapshot<WpConnectionSecretDoc>;
  vaultOpts?: VaultRuntimeOptions;
}): ClassificationDecision {
  const { projectId, databaseId, websiteId, websiteSnap, connSnap, secretSnap, vaultOpts } = params;

  if (!VALID_DOC_ID_RE.test(websiteId)) {
    return { category: 'malformed', code: 'INVALID_DOCUMENT_ID', vaultVersion: null };
  }

  if (!websiteSnap.exists || !websiteSnap.data) {
    return { category: 'orphaned', code: 'ORPHANED_MISSING_WEBSITE', vaultVersion: null };
  }
  const websiteOwner = websiteSnap.data.ownerId;
  if (typeof websiteOwner !== 'string' || !websiteOwner.trim() || websiteOwner.trim() !== websiteOwner) {
    return { category: 'malformed', code: 'WEBSITE_OWNER_INVALID', vaultVersion: null };
  }
  if (!normalizeExactTimestamp(websiteSnap.updateTime)) {
    return { category: 'malformed', code: 'WEBSITE_MISSING_UPDATE_TIME', vaultVersion: null };
  }

  if (!connSnap.exists || !connSnap.data) {
    if (secretSnap.exists) {
      return { category: 'orphaned', code: 'ORPHANED_SECRET_WITHOUT_CONNECTION', vaultVersion: null };
    }
    return { category: 'orphaned', code: 'RECORD_ABSENT', vaultVersion: null };
  }

  if (
    typeof connSnap.data.ownerId !== 'string' ||
    !connSnap.data.ownerId.trim() ||
    typeof connSnap.data.websiteId !== 'string' ||
    connSnap.data.websiteId !== websiteId
  ) {
    return { category: 'conflicting', code: 'CONNECTION_METADATA_INVALID', vaultVersion: null };
  }
  if (connSnap.data.ownerId !== websiteOwner) {
    return { category: 'conflicting', code: 'CONNECTION_OWNER_MISMATCH', vaultVersion: null };
  }
  if (!normalizeExactTimestamp(connSnap.updateTime)) {
    return { category: 'malformed', code: 'CONNECTION_MISSING_UPDATE_TIME', vaultVersion: null };
  }

  const rawLegacyCipher = connSnap.data.encryptedSecrets;
  const hasAnyLegacyField = rawLegacyCipher !== undefined;

  if (secretSnap.exists && secretSnap.data) {
    if (
      typeof secretSnap.data.ownerId !== 'string' ||
      secretSnap.data.ownerId !== websiteOwner ||
      typeof secretSnap.data.websiteId !== 'string' ||
      secretSnap.data.websiteId !== websiteId
    ) {
      return { category: 'conflicting', code: 'SECRET_OWNER_MISMATCH', vaultVersion: null };
    }
    if (!normalizeExactTimestamp(secretSnap.updateTime)) {
      return { category: 'malformed', code: 'SECRET_MISSING_UPDATE_TIME', vaultVersion: null };
    }
    const rawSecretCipher = secretSnap.data.encryptedSecrets;
    if (typeof rawSecretCipher !== 'string' || !rawSecretCipher.trim()) {
      return { category: 'conflicting', code: 'SECRET_CIPHERTEXT_CORRUPT', vaultVersion: null };
    }
    let decryptedSecret;
    try {
      decryptedSecret = decryptSecretsWithMeta<WpSecrets>(
        rawSecretCipher,
        buildContext({
          projectId,
          databaseId,
          collection: 'wpConnectionSecrets',
          websiteId,
          ownerId: websiteOwner,
        }),
        vaultOpts
      );
    } catch {
      return { category: 'conflicting', code: 'SECRET_DECRYPTION_FAILED', vaultVersion: null };
    }
    if (!hasValidCredentialPayload(decryptedSecret.secrets)) {
      return { category: 'conflicting', code: 'SECRET_PAYLOAD_EMPTY', vaultVersion: decryptedSecret.version };
    }

    if (!hasAnyLegacyField) {
      return {
        category: 'already_relocated',
        code: 'RELOCATED_CLEAN',
        vaultVersion: decryptedSecret.version,
        ownerId: websiteOwner,
        connData: connSnap.data,
        secretData: secretSnap.data,
      };
    }

    if (typeof rawLegacyCipher !== 'string' || !rawLegacyCipher.trim()) {
      return {
        category: 'malformed',
        code: 'RESIDUAL_LEGACY_MALFORMED',
        vaultVersion: decryptedSecret.version,
      };
    }
    try {
      const decryptedLegacy = decryptSecretsWithMeta<WpSecrets>(
        rawLegacyCipher,
        buildContext({
          projectId,
          databaseId,
          collection: 'wpConnections',
          websiteId,
          ownerId: websiteOwner,
        }),
        vaultOpts
      );
      if (!areSecretsEquivalent(decryptedSecret.secrets, decryptedLegacy.secrets)) {
        return {
          category: 'conflicting',
          code: 'RESIDUAL_SECRET_VALUE_CONFLICT',
          vaultVersion: decryptedSecret.version,
        };
      }
      return {
        category: 'relocated_with_legacy_residue',
        code: 'RESIDUAL_LEGACY_FIELD_PRESENT',
        vaultVersion: decryptedSecret.version,
        ownerId: websiteOwner,
        connData: connSnap.data,
        secretData: secretSnap.data,
      };
    } catch {
      return {
        category: 'conflicting',
        code: 'RESIDUAL_LEGACY_UNDECRYPTABLE',
        vaultVersion: decryptedSecret.version,
      };
    }
  }

  if (typeof rawLegacyCipher !== 'string' || !rawLegacyCipher.trim()) {
    return {
      category: 'malformed',
      code: rawLegacyCipher === undefined ? 'MISSING_LEGACY_AND_SECRET_CIPHER' : 'MALFORMED_LEGACY_CIPHER',
      vaultVersion: null,
    };
  }

  try {
    const decryptedLegacy = decryptSecretsWithMeta<WpSecrets>(
      rawLegacyCipher,
      buildContext({
        projectId,
        databaseId,
        collection: 'wpConnections',
        websiteId,
        ownerId: websiteOwner,
      }),
      vaultOpts
    );
    if (!hasValidCredentialPayload(decryptedLegacy.secrets)) {
      return {
        category: 'malformed',
        code: 'LEGACY_SECRET_PAYLOAD_EMPTY',
        vaultVersion: decryptedLegacy.version,
      };
    }
    return {
      category: 'pending_relocation',
      code: `PENDING_FROM_${decryptedLegacy.version.toUpperCase()}`,
      vaultVersion: decryptedLegacy.version,
      ownerId: websiteOwner,
      decryptedLegacyVersion: decryptedLegacy.version,
      decryptedLegacySecrets: decryptedLegacy.secrets,
      connData: connSnap.data,
    };
  } catch (err) {
    const errCode = err instanceof VaultError ? err.code : 'VAULT_DECRYPTION_FAILED';
    return {
      category: 'malformed',
      code: errCode,
      vaultVersion:
        getCiphertextVersion(rawLegacyCipher) === 'v2'
          ? 'v2'
          : getCiphertextVersion(rawLegacyCipher) === 'v1'
            ? 'v1'
            : null,
    };
  }
}

async function fetchNextMergedDocIdBatch(
  adapter: RelocationFirestoreAdapter,
  afterDocId: string | null,
  batchSize: number
): Promise<string[]> {
  const [connIds, secretIds] = await Promise.all([
    adapter.listDocIds('wpConnections', { afterDocId, limit: batchSize }),
    adapter.listDocIds('wpConnectionSecrets', { afterDocId, limit: batchSize }),
  ]);
  const combined = Array.from(new Set([...connIds, ...secretIds])).sort();
  return combined.slice(0, batchSize);
}

/**
 * Read-only bounded inventory scan classifying every WordPress connection record.
 */
export async function scanCredentialRelocationInventory(params: {
  adapter: RelocationFirestoreAdapter;
  batchSize?: number;
  startAfterDocId?: string | null;
  maxBatches?: number;
  options?: RelocationRuntimeOptions;
}): Promise<{
  projectId: string;
  databaseId: string;
  batchSize: number;
  totalScanned: number;
  lastProcessedDocId: string | null;
  completed: boolean;
  counts: RelocationCounts;
  records: SanitizedRelocationRecordReport[];
}> {
  assertMaintenanceAdapterTarget(params.adapter, params.options?.maintenanceOptions);
  const batchSize = validateBatchSize(params.batchSize);
  const maxBatches = validateMaxBatches(params.maxBatches);
  const counts = emptyCounts();
  const records: SanitizedRelocationRecordReport[] = [];
  let cursor = params.startAfterDocId ?? null;
  let batchesRun = 0;
  let completed = false;

  while (true) {
    if (maxBatches !== undefined && batchesRun >= maxBatches) {
      break;
    }
    const ids = await fetchNextMergedDocIdBatch(params.adapter, cursor, batchSize);
    if (ids.length === 0) {
      completed = true;
      break;
    }
    batchesRun += 1;

    for (const websiteId of ids) {
      const [websiteSnap, connSnap, secretSnap] = await Promise.all([
        params.adapter.getDoc<{ ownerId?: unknown }>('websites', websiteId),
        params.adapter.getDoc<WpConnectionPublicMeta>('wpConnections', websiteId),
        params.adapter.getDoc<WpConnectionSecretDoc>('wpConnectionSecrets', websiteId),
      ]);
      const decision = classifyFromSnapshots({
        projectId: params.adapter.projectId,
        databaseId: params.adapter.databaseId,
        websiteId,
        websiteSnap,
        connSnap,
        secretSnap,
        vaultOpts: params.options?.vaultRuntimeOptions,
      });
      counts[decision.category] += 1;
      records.push({
        websiteId,
        category: decision.category,
        code: decision.code,
        vaultVersion: decision.vaultVersion,
        action: 'none',
      });
      cursor = websiteId;
    }
  }

  return {
    projectId: params.adapter.projectId,
    databaseId: params.adapter.databaseId,
    batchSize,
    totalScanned: records.length,
    lastProcessedDocId: cursor,
    completed,
    counts,
    records,
  };
}

interface RelocationProgressDoc {
  status?: string;
  leaseActive?: boolean;
  leaseOwnerWorkerId?: string | null;
  leaseGeneration?: number;
  leaseToken?: string;
  leaseAcquiredAtMs?: number;
  leaseExpiresAtMs?: number;
  operatorId?: string;
  maintenanceGeneration?: number;
  freezeToken?: string;
  migrationId?: string;
  lastProcessedDocId?: string | null;
  mutatedCount?: number;
  cleanedResidueCount?: number;
}

async function assertLiveRelocationPrerequisites(params: {
  adapter: RelocationFirestoreAdapter;
  operatorAuthorized?: boolean;
  operatorId?: string;
  operatorAuth?: RelocationOperatorAuthBinding;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  expectedMaintenanceGeneration?: number;
  expectedFreezeToken?: string;
  options?: RelocationRuntimeOptions;
}): Promise<{
  operatorId: string;
  expectedGen: number;
  freezeToken: string;
}> {
  const isProd = isProductionRuntime(params.options);
  const nowFn = params.options?.now ?? Date.now;
  let probeTimeoutMs: number;
  try {
    probeTimeoutMs = validateProbeTimeoutMs(params.options?.probeTimeoutMs);
  } catch (err) {
    throw new CredentialRelocationError(
      'RELOCATION_INVALID_CONFIG',
      err instanceof Error ? err.message : 'Invalid relocation probe timeout configuration.',
      400
    );
  }
  const evidenceMaxAgeMs = validateEvidenceMaxAgeMs(params.options?.evidenceMaxAgeMs);

  if (
    isProd &&
    (params.options?.allowSyntheticOperatorAuthForTest === true ||
      params.options?.rulesCutoverVerified === true ||
      params.options?.operatorAuthorizationVerifier?.isSynthetic === true ||
      params.options?.legacyWriterShutdownVerifier?.isSynthetic === true ||
      params.options?.clientRuleVerifier?.isSynthetic === true)
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Synthetic operator, shutdown, or rules-cutover overrides are strictly forbidden in production.',
      503
    );
  }

  if (params.operatorAuthorized !== true || !params.operatorId?.trim()) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Live relocation execution requires explicit operator authorization and operatorId.',
      403
    );
  }
  const operatorId = params.operatorId.trim().slice(0, 128);

  const auth = params.operatorAuth;
  if (
    !auth ||
    typeof auth !== 'object' ||
    (auth.authMethod !== 'iam_admin_cli' && auth.authMethod !== 'verified_operator_session') ||
    typeof auth.authorizedBy !== 'string' ||
    auth.authorizedBy.trim() !== operatorId ||
    typeof auth.credentialFingerprint !== 'string' ||
    auth.credentialFingerprint.trim().length < 16 ||
    /\s/.test(auth.credentialFingerprint)
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_CONFIRMATION_REQUIRED',
      'Live relocation requires a bound privileged operatorAuth credential context matching operatorId.',
      403
    );
  }

  if (params.options?.allowSyntheticOperatorAuthForTest !== true) {
    const validatedAdmin = validateFirebaseAdminConfig({
      projectId: params.adapter.projectId,
      databaseId: params.adapter.databaseId,
      isProduction: isProd,
      ...(params.options?.adminRuntimeOptions || {}),
    });
    if (validatedAdmin.credentialFingerprint !== auth.credentialFingerprint) {
      throw new CredentialRelocationError(
        'RELOCATION_CONFIRMATION_REQUIRED',
        'Operator credential binding fingerprint does not match the active Firebase Admin credentials.',
        403
      );
    }
  }

  if (
    !params.expectedProjectId ||
    params.expectedProjectId !== params.adapter.projectId ||
    !params.expectedDatabaseId ||
    params.expectedDatabaseId !== params.adapter.databaseId ||
    params.expectedDatabaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    (isProd &&
      (params.expectedProjectId !== EXPECTED_PRODUCTION_PROJECT_ID ||
        params.expectedDatabaseId !== EXPECTED_PRODUCTION_DATABASE_ID))
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_TARGET_MISMATCH',
      'Live relocation requires exact expectedProjectId and named expectedDatabaseId confirmation.',
      409
    );
  }

  if (
    typeof params.expectedMaintenanceGeneration !== 'number' ||
    !Number.isInteger(params.expectedMaintenanceGeneration) ||
    params.expectedMaintenanceGeneration < 1
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      'Live relocation requires a valid positive expectedMaintenanceGeneration.',
      409
    );
  }
  const expectedGen = params.expectedMaintenanceGeneration;

  // Enforce storageMode === 'authoritative' so legacy dual/direct secret paths are offline.
  let storageMode: 'legacy' | 'authoritative';
  try {
    storageMode = resolveWpCredentialStorageMode({ storageMode: params.options?.storageMode });
  } catch (err) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      err instanceof Error ? err.message : 'Invalid credential storage mode.',
      503
    );
  }
  if (storageMode !== 'authoritative') {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Credential relocation cannot execute while WP_CREDENTIAL_STORAGE_MODE is not "authoritative" (legacy writers must be disabled).',
      409
    );
  }

  // Fail closed on missing, undefined, or false legacyWritersShutdownVerified across all environments.
  if (params.options?.legacyWritersShutdownVerified !== true) {
    throw new CredentialRelocationError(
      'RELOCATION_PREREQUISITES_UNAVAILABLE',
      'Legacy client/server writer shutdown verification is missing or false.',
      409
    );
  }

  // Verify live maintenance document exists and is cutover_frozen at exact expectedGen
  const durableMaint = await inspectDurableMaintenanceState({
    adapter: params.adapter,
    options: {
      ...(params.options?.maintenanceOptions || {}),
      requireDurableDoc: true,
    },
  });
  if (durableMaint.state !== 'cutover_frozen') {
    throw new CredentialRelocationError(
      'RELOCATION_NOT_FROZEN',
      `Credential relocation requires durable state "cutover_frozen" (current: "${durableMaint.state}").`,
      409
    );
  }
  if (durableMaint.generation !== expectedGen) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      `Expected maintenance generation ${expectedGen}, found ${durableMaint.generation}.`,
      409
    );
  }

  const maintRawSnap = await params.adapter.getDoc(
    SYSTEM_MAINTENANCE_COLLECTION,
    WP_CREDENTIAL_CUTOVER_DOC_ID
  );
  if (!maintRawSnap.exists || !maintRawSnap.data) {
    throw new CredentialRelocationError(
      'RELOCATION_NOT_FROZEN',
      'Durable maintenance control document is missing.',
      409
    );
  }
  const maintParsed = parseDurableMaintenanceDoc(maintRawSnap.data);
  if (maintParsed.state !== 'cutover_frozen' || maintParsed.generation !== expectedGen || !maintParsed.freezeToken) {
    throw new CredentialRelocationError(
      'RELOCATION_NOT_FROZEN',
      'Durable maintenance control state or freezeToken is invalid.',
      409
    );
  }
  if (
    params.expectedFreezeToken !== undefined &&
    params.expectedFreezeToken.trim() !== maintParsed.freezeToken
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      'Expected freezeToken does not match durable maintenance control state.',
      409
    );
  }
  const freezeToken = maintParsed.freezeToken;

  const inSyntheticNonProdTestMode =
    !isProd &&
    params.options?.isProduction === false &&
    (params.options?.allowSyntheticOperatorAuthForTest === true ||
      params.options?.rulesCutoverVerified === true);

  // 1) Require independent, target-bound, fresh legacy-writer shutdown verification evidence
  if (!inSyntheticNonProdTestMode || params.options?.legacyWriterShutdownVerifier !== undefined) {
    const shutdownVerifier =
      params.options?.legacyWriterShutdownVerifier ?? createUnavailableLegacyWriterShutdownVerifier();
    if (isProd && shutdownVerifier.isSynthetic) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Synthetic legacy-writer shutdown verifiers are strictly forbidden in production.',
        503
      );
    }
    if (!shutdownVerifier.isConfigured) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Trusted legacy-writer shutdown verification provider is not provisioned; live credential relocation remains unavailable by default.',
        503
      );
    }
    const shutdownAttemptId = `reloc_shutdown_${crypto.randomBytes(8).toString('hex')}`;
    const shutdownStartedAtMs = nowFn();
    const rawShutdownEvidence = await runRelocationCheckWithTimeout(
      (signal) =>
        shutdownVerifier.verifyLegacyWritersShutdown({
          projectId: params.adapter.projectId,
          databaseId: params.adapter.databaseId,
          maintenanceGeneration: expectedGen,
          freezeToken,
          attemptId: shutdownAttemptId,
          signal,
        }),
      probeTimeoutMs,
      'Legacy-writer shutdown verification timed out.'
    );
    const validatedShutdown = validateLegacyWriterShutdownEvidence(rawShutdownEvidence, {
      expectedVerifierId: shutdownVerifier.verifierId,
      projectId: params.adapter.projectId,
      databaseId: params.adapter.databaseId,
      maintenanceGeneration: expectedGen,
      freezeToken,
      attemptId: shutdownAttemptId,
      attemptStartedAtMs: shutdownStartedAtMs,
      nowMs: nowFn(),
      maxAgeMs: evidenceMaxAgeMs,
    });
    recordUsedRelocationAttemptId(validatedShutdown.attemptId);
  }

  // 2) Require genuine, target-bound, fresh operator authorization verification evidence
  if (!inSyntheticNonProdTestMode || params.options?.operatorAuthorizationVerifier !== undefined) {
    const authVerifier =
      params.options?.operatorAuthorizationVerifier ?? createUnavailableOperatorAuthorizationVerifier();
    if (isProd && authVerifier.isSynthetic) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Synthetic operator authorization verifiers are strictly forbidden in production.',
        503
      );
    }
    if (!authVerifier.isConfigured) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Genuine operator authorization provider is not provisioned; CLI flags, caller IDs, and credential fingerprints are insufficient.',
        503
      );
    }
    const authAttemptId = `reloc_opauth_${crypto.randomBytes(8).toString('hex')}`;
    const authStartedAtMs = nowFn();
    const rawAuthEvidence = await runRelocationCheckWithTimeout(
      (signal) =>
        authVerifier.verifyOperatorAuthorization({
          operatorId,
          operatorAuth: auth,
          projectId: params.adapter.projectId,
          databaseId: params.adapter.databaseId,
          maintenanceGeneration: expectedGen,
          freezeToken,
          attemptId: authAttemptId,
          signal,
        }),
      probeTimeoutMs,
      'Operator authorization verification timed out.'
    );
    const validatedOpAuth = validateOperatorAuthorizationEvidence(rawAuthEvidence, {
      expectedVerifierId: authVerifier.verifierId,
      operatorId,
      projectId: params.adapter.projectId,
      databaseId: params.adapter.databaseId,
      maintenanceGeneration: expectedGen,
      freezeToken,
      attemptId: authAttemptId,
      attemptStartedAtMs: authStartedAtMs,
      nowMs: nowFn(),
      maxAgeMs: evidenceMaxAgeMs,
    });
    recordUsedRelocationAttemptId(validatedOpAuth.attemptId);
  }

  // 3) Route restricted client security-rule verification strictly through the hardened AuthoritativeReadinessEngine.
  // Direct clientRuleVerifier invocations bypassing readinessEngine timestamp/attemptId/target/timeout/replay/systemMaintenance checks are removed.
  const canUseNonProdRuleFlag =
    inSyntheticNonProdTestMode &&
    params.options?.rulesCutoverVerified === true &&
    !params.options?.readinessEngine &&
    !params.options?.clientRuleVerifier;

  if (!canUseNonProdRuleFlag) {
    const engine = params.options?.readinessEngine ?? getDefaultAuthoritativeReadinessEngine();
    const clientVerifier = params.options?.clientRuleVerifier;
    if (isProd && clientVerifier?.isSynthetic) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Synthetic client-rule verifiers are forbidden in production.',
        503
      );
    }

    const readinessRuntimeConfig: AuthoritativeReadinessConfig = {
      ...(params.options?.readinessConfig || {}),
      expectedProjectId: params.adapter.projectId,
      expectedDatabaseId: params.adapter.databaseId,
      ...(params.options?.now ? { now: params.options.now } : {}),
      ...(params.options?.probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    };

    const inspectBinding = {
      projectId: params.adapter.projectId,
      databaseId: params.adapter.databaseId,
      emulatorHost: params.options?.adminRuntimeOptions?.emulatorHost ?? null,
      credentialFingerprint: auth.credentialFingerprint,
      expectedProjectId: params.adapter.projectId,
      expectedDatabaseId: params.adapter.databaseId,
      isProduction: isProd,
    };

    let ruleSnap = engine.getSnapshot({
      storageMode: 'authoritative',
      adminConfigValid: true,
      adminNamedDatabaseEnforced: true,
      isProduction: isProd,
      clientRuleVerifier: clientVerifier ?? undefined,
      runtimeConfig: readinessRuntimeConfig,
      binding: inspectBinding,
    });

    if (!ruleSnap.clientRules.verified || !ruleSnap.clientRules.systemMaintenanceDenied) {
      const verifierToRun = clientVerifier ?? createDefaultRestrictedClientRuleVerifier();
      if (isProd && verifierToRun.isSynthetic) {
        throw new CredentialRelocationError(
          'RELOCATION_PREREQUISITES_UNAVAILABLE',
          'Synthetic client-rule verifiers are forbidden in production.',
          503
        );
      }
      if (!verifierToRun.isConfigured) {
        throw new CredentialRelocationError(
          'RELOCATION_PREREQUISITES_UNAVAILABLE',
          'Restricted client security-rule verifier is not configured.',
          503
        );
      }

      try {
        await engine.verifyClientRules({
          binding: {
            projectId: params.adapter.projectId,
            databaseId: params.adapter.databaseId,
            emulatorHost: params.options?.adminRuntimeOptions?.emulatorHost ?? null,
            expectedProjectId: params.adapter.projectId,
            expectedDatabaseId: params.adapter.databaseId,
            isProduction: isProd,
          },
          verifier: verifierToRun,
          isProduction: isProd,
          requireSystemMaintenanceDenied: true,
          runtimeConfig: readinessRuntimeConfig,
        });
      } catch (err) {
        if (err instanceof AuthoritativeReadinessError) {
          throw new CredentialRelocationError(
            'RELOCATION_PREREQUISITES_UNAVAILABLE',
            `${err.code}: ${err.message}`,
            err.status
          );
        }
        throw err;
      }

      ruleSnap = engine.getSnapshot({
        storageMode: 'authoritative',
        adminConfigValid: true,
        adminNamedDatabaseEnforced: true,
        isProduction: isProd,
        clientRuleVerifier: verifierToRun,
        runtimeConfig: readinessRuntimeConfig,
        binding: inspectBinding,
      });
    }

    if (
      !ruleSnap.clientRules.verified ||
      ruleSnap.clientRules.systemMaintenanceDenied !== true ||
      ruleSnap.projectId !== params.adapter.projectId ||
      ruleSnap.databaseId !== params.adapter.databaseId
    ) {
      throw new CredentialRelocationError(
        'RELOCATION_PREREQUISITES_UNAVAILABLE',
        'Candidate Firestore security rules cutover and mandatory systemMaintenance denial have not been verified for this target.',
        503
      );
    }
  }

  return {
    operatorId,
    expectedGen,
    freezeToken,
  };
}

async function assertRelocationLeaseValidInTx(params: {
  tx: AdminTransactionHandle;
  expectedGen: number;
  expectedFreezeToken: string;
  workerId: string;
  leaseGeneration: number;
  leaseToken: string;
  migrationId: string;
  nowMs: number;
}): Promise<RelocationProgressDoc> {
  const {
    tx,
    expectedGen,
    expectedFreezeToken,
    workerId,
    leaseGeneration,
    leaseToken,
    migrationId,
    nowMs,
  } = params;

  const maintSnap = await tx.get(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID);
  if (!maintSnap.exists || !maintSnap.data) {
    throw new CredentialRelocationError(
      'RELOCATION_NOT_FROZEN',
      'Durable maintenance document disappeared inside relocation transaction.',
      409
    );
  }
  const maintDoc = parseDurableMaintenanceDoc(maintSnap.data);
  if (maintDoc.state !== 'cutover_frozen') {
    throw new CredentialRelocationError(
      'RELOCATION_NOT_FROZEN',
      `Relocation aborted because maintenance exited cutover_frozen (now "${maintDoc.state}").`,
      409
    );
  }
  if (maintDoc.generation !== expectedGen || maintDoc.freezeToken !== expectedFreezeToken) {
    throw new CredentialRelocationError(
      'RELOCATION_GENERATION_MISMATCH',
      `Relocation aborted because maintenance generation/freezeToken changed (${maintDoc.generation} != ${expectedGen}).`,
      409
    );
  }

  const progressSnap = await tx.get<RelocationProgressDoc>(
    SYSTEM_MAINTENANCE_COLLECTION,
    WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
  );
  if (!progressSnap.exists || !progressSnap.data) {
    throw new CredentialRelocationError(
      'RELOCATION_LEASE_LOST',
      'Relocation progress/lease document disappeared; aborting operation.',
      409
    );
  }
  const p = progressSnap.data;

  if (
    p.leaseOwnerWorkerId !== workerId ||
    p.leaseGeneration !== leaseGeneration ||
    p.leaseToken !== leaseToken
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_LEASE_LOST',
      'Relocation worker lease ownership or fencing token mismatch; aborting operation.',
      409
    );
  }
  if (
    p.maintenanceGeneration !== expectedGen ||
    p.freezeToken !== expectedFreezeToken ||
    p.migrationId !== migrationId
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_LEASE_LOST',
      'Relocation worker progress record maintenance generation or migrationId mismatch.',
      409
    );
  }
  if (p.leaseActive !== true) {
    throw new CredentialRelocationError(
      'RELOCATION_LEASE_LOST',
      'Relocation worker lease is no longer active.',
      409
    );
  }
  if (
    typeof p.leaseExpiresAtMs !== 'number' ||
    !Number.isFinite(p.leaseExpiresAtMs) ||
    p.leaseExpiresAtMs <= nowMs
  ) {
    throw new CredentialRelocationError(
      'RELOCATION_LEASE_EXPIRED',
      'Relocation worker lease has expired inside transaction; renew skipped and operation aborted.',
      409
    );
  }

  return p;
}

/**
 * Strictly fenced lease renewal for long-running relocation steps.
 * Rejects expired leases, preempted workers, or changed maintenance generations/tokens.
 */
export async function renewRelocationLease(params: {
  adapter: RelocationFirestoreAdapter;
  workerId: string;
  leaseGeneration: number;
  leaseToken: string;
  expectedMaintenanceGeneration: number;
  expectedFreezeToken: string;
  migrationId: string;
  leaseTtlMs?: number;
  now?: () => number;
}): Promise<{ leaseExpiresAtMs: number; leaseGeneration: number; leaseToken: string }> {
  const workerId = validateWorkerId(params.workerId);
  const ttlMs = validateLeaseTtlMs(params.leaseTtlMs);
  const nowFn = params.now ?? Date.now;

  return params.adapter.runTransaction(async (tx) => {
    const txNow = nowFn();
    await assertRelocationLeaseValidInTx({
      tx,
      expectedGen: params.expectedMaintenanceGeneration,
      expectedFreezeToken: params.expectedFreezeToken,
      workerId,
      leaseGeneration: params.leaseGeneration,
      leaseToken: params.leaseToken,
      migrationId: params.migrationId,
      nowMs: txNow,
    });
    const nextExpiry = txNow + ttlMs;
    tx.update(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      leaseExpiresAtMs: nextExpiry,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    });
    return {
      leaseExpiresAtMs: nextExpiry,
      leaseGeneration: params.leaseGeneration,
      leaseToken: params.leaseToken,
    };
  });
}

export async function runCredentialRelocation(params: {
  adapter: RelocationFirestoreAdapter;
  dryRun?: boolean;
  operatorAuthorized?: boolean;
  operatorId?: string;
  operatorAuth?: RelocationOperatorAuthBinding;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  expectedMaintenanceGeneration?: number;
  expectedFreezeToken?: string;
  migrationId?: string;
  batchSize?: number;
  maxBatches?: number;
  resume?: boolean;
  workerId?: string;
  options?: RelocationRuntimeOptions;
  onBeforeDocTransaction?: (websiteId: string, processedSoFar: number) => Promise<void> | void;
  onBeforeCheckpointTransaction?: (
    websiteId: string,
    processedSoFar: number,
    lease: { workerId: string; leaseGeneration: number; leaseToken: string; migrationId: string }
  ) => Promise<void> | void;
  onBeforeLeaseRelease?: (
    lease: { workerId: string; leaseGeneration: number; leaseToken: string; migrationId: string }
  ) => Promise<void> | void;
}): Promise<RelocationRunReport> {
  const dryRun = params.dryRun !== false;
  const batchSize = validateBatchSize(params.batchSize);
  const maxBatches = validateMaxBatches(params.maxBatches);
  assertMaintenanceAdapterTarget(params.adapter, params.options?.maintenanceOptions);

  if (dryRun) {
    let maintStatus;
    try {
      maintStatus = await inspectDurableMaintenanceState({
        adapter: params.adapter,
        options: params.options?.maintenanceOptions,
      });
    } catch {
      maintStatus = { state: 'unavailable', generation: null };
    }
    const scan = await scanCredentialRelocationInventory({
      adapter: params.adapter,
      batchSize,
      maxBatches,
      options: params.options,
    });
    return {
      dryRun: true,
      executed: false,
      projectId: params.adapter.projectId,
      databaseId: params.adapter.databaseId,
      maintenanceState: maintStatus.state,
      maintenanceGeneration: maintStatus.generation,
      freezeToken: null,
      migrationId: null,
      leaseGeneration: null,
      leaseToken: null,
      batchSize,
      resumedFromDocId: null,
      lastProcessedDocId: scan.lastProcessedDocId,
      totalScanned: scan.totalScanned,
      mutatedCount: 0,
      cleanedResidueCount: 0,
      counts: scan.counts,
      records: scan.records,
      completed: scan.completed,
      workerId: null,
    };
  }

  const leaseTtlMs = validateLeaseTtlMs(params.options?.leaseTtlMs);
  const workerId = validateWorkerId(params.workerId);
  const requestedMigrationId = validateOptionalMigrationId(params.migrationId);
  const nowFn = params.options?.now ?? Date.now;

  const { operatorId, expectedGen, freezeToken } = await assertLiveRelocationPrerequisites({
    adapter: params.adapter,
    operatorAuthorized: params.operatorAuthorized,
    operatorId: params.operatorId,
    operatorAuth: params.operatorAuth,
    expectedProjectId: params.expectedProjectId,
    expectedDatabaseId: params.expectedDatabaseId,
    expectedMaintenanceGeneration: params.expectedMaintenanceGeneration,
    expectedFreezeToken: params.expectedFreezeToken,
    options: params.options,
  });

  // Acquire exclusive fenced lease & generation/migrationId-bound resume cursor inside transaction
  const acquired = await params.adapter.runTransaction(async (tx) => {
    const txAcquireNow = nowFn();
    const maintSnap = await tx.get(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID);
    if (!maintSnap.exists || !maintSnap.data) {
      throw new CredentialRelocationError(
        'RELOCATION_NOT_FROZEN',
        'Durable maintenance document is missing during lease acquisition.',
        409
      );
    }
    const maintDoc = parseDurableMaintenanceDoc(maintSnap.data);
    if (maintDoc.state !== 'cutover_frozen') {
      throw new CredentialRelocationError(
        'RELOCATION_NOT_FROZEN',
        `Maintenance state is "${maintDoc.state}", expected "cutover_frozen".`,
        409
      );
    }
    if (maintDoc.generation !== expectedGen || maintDoc.freezeToken !== freezeToken) {
      throw new CredentialRelocationError(
        'RELOCATION_GENERATION_MISMATCH',
        `Maintenance generation changed to ${maintDoc.generation} (expected ${expectedGen}).`,
        409
      );
    }

    const progressSnap = await tx.get<RelocationProgressDoc>(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
    );
    const prev = progressSnap.exists ? progressSnap.data : null;

    // Never allow a second worker — or even the same workerId — to bypass an unexpired active lease
    if (
      prev?.leaseActive === true &&
      (typeof prev.leaseExpiresAtMs !== 'number' ||
        !Number.isFinite(prev.leaseExpiresAtMs) ||
        prev.leaseExpiresAtMs > txAcquireNow)
    ) {
      throw new CredentialRelocationError(
        'RELOCATION_WORKER_CONFLICT',
        'Another credential relocation worker currently holds the active exclusive lease.',
        409
      );
    }

    if (
      prev?.leaseGeneration !== undefined &&
      (!Number.isInteger(prev.leaseGeneration) || prev.leaseGeneration < 0)
    ) {
      throw new CredentialRelocationError(
        'RELOCATION_INVALID_CONFIG',
        'Corrupt leaseGeneration metadata in relocation progress document.',
        409
      );
    }

    const leaseGeneration =
      typeof prev?.leaseGeneration === 'number' ? prev.leaseGeneration + 1 : 1;
    const leaseToken = `lease_${leaseGeneration}_${crypto.randomBytes(12).toString('hex')}`;

    let migrationId: string;
    let resumedCursor: string | null = null;

    if (params.resume === true) {
      if (
        !prev ||
        prev.maintenanceGeneration !== expectedGen ||
        prev.freezeToken !== freezeToken ||
        typeof prev.migrationId !== 'string' ||
        !prev.migrationId.trim()
      ) {
        throw new CredentialRelocationError(
          'RELOCATION_GENERATION_MISMATCH',
          'Cannot resume relocation progress from a different or missing maintenance generation/freezeToken/migrationId.',
          409
        );
      }
      if (requestedMigrationId && prev.migrationId !== requestedMigrationId) {
        throw new CredentialRelocationError(
          'RELOCATION_GENERATION_MISMATCH',
          `Requested migrationId "${requestedMigrationId}" does not match resumable progress migrationId "${prev.migrationId}".`,
          409
        );
      }
      migrationId = prev.migrationId;
      resumedCursor =
        typeof prev.lastProcessedDocId === 'string' && prev.lastProcessedDocId.trim()
          ? prev.lastProcessedDocId
          : null;
    } else {
      migrationId =
        requestedMigrationId || `mig_${expectedGen}_${crypto.randomBytes(8).toString('hex')}`;
    }

    tx.set(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
      status: 'running',
      leaseActive: true,
      leaseOwnerWorkerId: workerId,
      leaseGeneration,
      leaseToken,
      leaseAcquiredAtMs: txAcquireNow,
      leaseExpiresAtMs: txAcquireNow + leaseTtlMs,
      operatorId,
      maintenanceGeneration: expectedGen,
      freezeToken,
      migrationId,
      lastProcessedDocId: resumedCursor,
      mutatedCount: params.resume && typeof prev?.mutatedCount === 'number' ? prev.mutatedCount : 0,
      cleanedResidueCount:
        params.resume && typeof prev?.cleanedResidueCount === 'number'
          ? prev.cleanedResidueCount
          : 0,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    });

    return {
      resumedFromDocId: resumedCursor,
      leaseGeneration,
      leaseToken,
      migrationId,
    };
  });

  const counts = emptyCounts();
  const records: SanitizedRelocationRecordReport[] = [];
  let cursor: string | null = acquired.resumedFromDocId;
  let mutatedCount = 0;
  let cleanedResidueCount = 0;
  let batchesRun = 0;
  let completed = false;
  let leaseStillOwned = true;

  try {
    while (true) {
      if (maxBatches !== undefined && batchesRun >= maxBatches) {
        break;
      }
      const ids = await fetchNextMergedDocIdBatch(params.adapter, cursor, batchSize);
      if (ids.length === 0) {
        completed = true;
        break;
      }
      batchesRun += 1;

      for (const websiteId of ids) {
        if (params.onBeforeDocTransaction) {
          await params.onBeforeDocTransaction(websiteId, records.length);
        }

        // Stage 1 pre-reads on ALL three collections: websites, wpConnections, wpConnectionSecrets
        const [preWebsite, preConn, preSecret] = await Promise.all([
          params.adapter.getDoc<{ ownerId?: unknown }>('websites', websiteId),
          params.adapter.getDoc<WpConnectionPublicMeta>('wpConnections', websiteId),
          params.adapter.getDoc<WpConnectionSecretDoc>('wpConnectionSecrets', websiteId),
        ]);

        const docOutcome = await params.adapter.runTransaction(async (tx) => {
          const txNow = nowFn();
          try {
            await assertRelocationLeaseValidInTx({
              tx,
              expectedGen,
              expectedFreezeToken: freezeToken,
              workerId,
              leaseGeneration: acquired.leaseGeneration,
              leaseToken: acquired.leaseToken,
              migrationId: acquired.migrationId,
              nowMs: txNow,
            });
          } catch (err) {
            if (
              err instanceof CredentialRelocationError &&
              (err.code === 'RELOCATION_LEASE_LOST' || err.code === 'RELOCATION_LEASE_EXPIRED')
            ) {
              leaseStillOwned = false;
            }
            throw err;
          }

          // Re-read websites, wpConnections, wpConnectionSecrets inside tx and verify Stage 1 OCC invariants
          const [websiteSnap, connSnap, secretSnap] = await Promise.all([
            tx.get<{ ownerId?: unknown }>('websites', websiteId),
            tx.get<WpConnectionPublicMeta>('wpConnections', websiteId),
            tx.get<WpConnectionSecretDoc>('wpConnectionSecrets', websiteId),
          ]);

          assertStage1Match(preWebsite, websiteSnap, 'Parent website');
          assertStage1Match(preConn, connSnap, 'Connection metadata');
          assertStage1Match(preSecret, secretSnap, 'Private credential');

          const decision = classifyFromSnapshots({
            projectId: params.adapter.projectId,
            databaseId: params.adapter.databaseId,
            websiteId,
            websiteSnap,
            connSnap,
            secretSnap,
            vaultOpts: params.options?.vaultRuntimeOptions,
          });

          if (decision.category === 'pending_relocation') {
            const ownerId = decision.ownerId!;
            const connData = decision.connData!;
            const rawLegacyCipher = connData.encryptedSecrets as string;
            const secretContext = buildContext({
              projectId: params.adapter.projectId,
              databaseId: params.adapter.databaseId,
              collection: 'wpConnectionSecrets',
              websiteId,
              ownerId,
            });

            let targetCiphertext: string;
            const targetVersion: 'v1' | 'v2' = decision.decryptedLegacyVersion!;

            if (targetVersion === 'v1') {
              targetCiphertext = rawLegacyCipher;
            } else {
              targetCiphertext = encryptSecretsV2(
                decision.decryptedLegacySecrets! as unknown as Record<string, string>,
                secretContext,
                params.options?.vaultRuntimeOptions
              );
            }

            const verifiedRoundTrip = decryptSecretsWithMeta<WpSecrets>(
              targetCiphertext,
              secretContext,
              params.options?.vaultRuntimeOptions
            );
            if (!areSecretsEquivalent(verifiedRoundTrip.secrets, decision.decryptedLegacySecrets!)) {
              throw new CredentialRelocationError(
                'RELOCATION_ABORTED',
                'Post-encryption secret verification failed prior to transaction commit.',
                500
              );
            }

            tx.set('wpConnectionSecrets', websiteId, {
              ownerId,
              websiteId,
              encryptedSecrets: targetCiphertext,
              vaultVersion: targetVersion,
              migratedFromLegacyAt: SERVER_TIMESTAMP_SENTINEL,
              createdAt:
                connData.createdAt !== undefined
                  ? connData.createdAt
                  : SERVER_TIMESTAMP_SENTINEL,
              updatedAt: SERVER_TIMESTAMP_SENTINEL,
            });
            tx.update('wpConnections', websiteId, {
              encryptedSecrets: DELETE_FIELD_SENTINEL,
              updatedAt: SERVER_TIMESTAMP_SENTINEL,
            });

            return {
              category: 'pending_relocation' as RelocationCategory,
              code: `RELOCATED_${targetVersion.toUpperCase()}`,
              vaultVersion: targetVersion,
              action: 'relocated' as const,
            };
          }

          if (decision.category === 'relocated_with_legacy_residue') {
            tx.update('wpConnections', websiteId, {
              encryptedSecrets: DELETE_FIELD_SENTINEL,
              updatedAt: SERVER_TIMESTAMP_SENTINEL,
            });
            return {
              category: 'relocated_with_legacy_residue' as RelocationCategory,
              code: 'CLEANED_LEGACY_RESIDUE',
              vaultVersion: decision.vaultVersion,
              action: 'cleaned_residue' as const,
            };
          }

          return {
            category: decision.category,
            code: decision.code,
            vaultVersion: decision.vaultVersion,
            action: decision.category === 'already_relocated' ? ('none' as const) : ('skipped' as const),
          };
        });

        counts[docOutcome.category] += 1;
        if (docOutcome.action === 'relocated') mutatedCount += 1;
        if (docOutcome.action === 'cleaned_residue') cleanedResidueCount += 1;
        records.push({
          websiteId,
          category: docOutcome.category,
          code: docOutcome.code,
          vaultVersion: docOutcome.vaultVersion,
          action: docOutcome.action,
        });
        cursor = websiteId;

        if (params.onBeforeCheckpointTransaction) {
          await params.onBeforeCheckpointTransaction(websiteId, records.length, {
            workerId,
            leaseGeneration: acquired.leaseGeneration,
            leaseToken: acquired.leaseToken,
            migrationId: acquired.migrationId,
          });
        }

        // Checkpoint cursor monotonically per record, verifying lease expiry, fencing token,
        // maintenance generation, and retry idempotency INSIDE the transaction.
        await params.adapter.runTransaction(async (tx) => {
          const checkpointTxNow = nowFn();
          let pData: RelocationProgressDoc;
          try {
            pData = await assertRelocationLeaseValidInTx({
              tx,
              expectedGen,
              expectedFreezeToken: freezeToken,
              workerId,
              leaseGeneration: acquired.leaseGeneration,
              leaseToken: acquired.leaseToken,
              migrationId: acquired.migrationId,
              nowMs: checkpointTxNow,
            });
          } catch (err) {
            if (
              err instanceof CredentialRelocationError &&
              (err.code === 'RELOCATION_LEASE_LOST' || err.code === 'RELOCATION_LEASE_EXPIRED')
            ) {
              leaseStillOwned = false;
            }
            throw err;
          }

          const alreadyCheckpointedThisCursor = pData.lastProcessedDocId === cursor;
          const nextMutated =
            typeof pData.mutatedCount === 'number'
              ? pData.mutatedCount + (!alreadyCheckpointedThisCursor && docOutcome.action === 'relocated' ? 1 : 0)
              : mutatedCount;
          const nextCleaned =
            typeof pData.cleanedResidueCount === 'number'
              ? pData.cleanedResidueCount +
                (!alreadyCheckpointedThisCursor && docOutcome.action === 'cleaned_residue' ? 1 : 0)
              : cleanedResidueCount;

          tx.update(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
            lastProcessedDocId: cursor,
            leaseExpiresAtMs: checkpointTxNow + leaseTtlMs,
            mutatedCount: nextMutated,
            cleanedResidueCount: nextCleaned,
            updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
          });
        });
      }
    }
  } finally {
    if (leaseStillOwned) {
      if (params.onBeforeLeaseRelease) {
        try {
          await params.onBeforeLeaseRelease({
            workerId,
            leaseGeneration: acquired.leaseGeneration,
            leaseToken: acquired.leaseToken,
            migrationId: acquired.migrationId,
          });
        } catch {
          // Ignore test hook errors before fenced lease release attempt
        }
      }
      await params.adapter
        .runTransaction(async (tx) => {
          await assertRelocationLeaseValidInTx({
            tx,
            expectedGen,
            expectedFreezeToken: freezeToken,
            workerId,
            leaseGeneration: acquired.leaseGeneration,
            leaseToken: acquired.leaseToken,
            migrationId: acquired.migrationId,
            nowMs: nowFn(),
          });
          tx.update(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID, {
            status: completed ? 'completed' : 'paused',
            leaseActive: false,
            lastProcessedDocId: cursor,
            updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
          });
        })
        .catch(() => {});
    }
  }

  return {
    dryRun: false,
    executed: true,
    projectId: params.adapter.projectId,
    databaseId: params.adapter.databaseId,
    maintenanceState: 'cutover_frozen',
    maintenanceGeneration: expectedGen,
    freezeToken,
    migrationId: acquired.migrationId,
    leaseGeneration: acquired.leaseGeneration,
    leaseToken: acquired.leaseToken,
    batchSize,
    resumedFromDocId: acquired.resumedFromDocId,
    lastProcessedDocId: cursor,
    totalScanned: records.length,
    mutatedCount,
    cleanedResidueCount,
    counts,
    records,
    completed,
    workerId,
  };
}

/**
 * Verifies 100% completion from start to end of all `wpConnections` and `wpConnectionSecrets`
 * while `cutover_frozen`, recording durable `wpCredentialRelocationCompletion` proof required
 * before transitioning out of `cutover_frozen`.
 */
export async function verifyRelocationCutoverCompletion(params: {
  adapter: RelocationFirestoreAdapter;
  operatorAuthorized?: boolean;
  operatorId?: string;
  operatorAuth?: RelocationOperatorAuthBinding;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  expectedMaintenanceGeneration?: number;
  expectedFreezeToken?: string;
  batchSize?: number;
  options?: RelocationRuntimeOptions;
}): Promise<RelocationCompletionVerificationReport> {
  assertMaintenanceAdapterTarget(params.adapter, params.options?.maintenanceOptions);
  const batchSize = validateBatchSize(params.batchSize);
  const nowFn = params.options?.now ?? Date.now;

  const { operatorId, expectedGen, freezeToken } = await assertLiveRelocationPrerequisites({
    adapter: params.adapter,
    operatorAuthorized: params.operatorAuthorized,
    operatorId: params.operatorId,
    operatorAuth: params.operatorAuth,
    expectedProjectId: params.expectedProjectId,
    expectedDatabaseId: params.expectedDatabaseId,
    expectedMaintenanceGeneration: params.expectedMaintenanceGeneration,
    expectedFreezeToken: params.expectedFreezeToken,
    options: params.options,
  });

  const preProgressSnap = await params.adapter.getDoc<RelocationProgressDoc>(
    SYSTEM_MAINTENANCE_COLLECTION,
    WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
  );
  if (preProgressSnap.exists && preProgressSnap.data?.leaseActive === true) {
    throw new CredentialRelocationError(
      'RELOCATION_WORKER_CONFLICT',
      'Cannot verify relocation completion while a worker lease is still active.',
      409
    );
  }
  const preProgressTs = preProgressSnap.exists
    ? normalizeExactTimestamp(preProgressSnap.updateTime)
    : null;

  // Full from-start scan across all wpConnections & wpConnectionSecrets
  const scan = await scanCredentialRelocationInventory({
    adapter: params.adapter,
    batchSize,
    startAfterDocId: null,
    options: params.options,
  });

  let legacyCiphertextRemainingCount = 0;
  let checkCursor: string | null = null;
  while (true) {
    const ids = await fetchNextMergedDocIdBatch(params.adapter, checkCursor, batchSize);
    if (ids.length === 0) break;
    for (const id of ids) {
      const conn = await params.adapter.getDoc<WpConnectionPublicMeta>('wpConnections', id);
      if (conn.exists && conn.data && conn.data.encryptedSecrets !== undefined) {
        legacyCiphertextRemainingCount += 1;
      }
      checkCursor = id;
    }
  }

  const hasUnresolved =
    !scan.completed ||
    scan.counts.pending_relocation > 0 ||
    scan.counts.relocated_with_legacy_residue > 0 ||
    scan.counts.conflicting > 0 ||
    scan.counts.malformed > 0 ||
    scan.counts.orphaned > 0 ||
    legacyCiphertextRemainingCount > 0 ||
    scan.counts.already_relocated !== scan.totalScanned;

  if (hasUnresolved) {
    throw new CredentialRelocationError(
      'RELOCATION_INCOMPLETE',
      `Relocation completion check failed: pending=${scan.counts.pending_relocation}, residue=${scan.counts.relocated_with_legacy_residue}, conflicting=${scan.counts.conflicting}, malformed=${scan.counts.malformed}, orphaned=${scan.counts.orphaned}, legacyCipher=${legacyCiphertextRemainingCount}.`,
      409
    );
  }

  const migrationId =
    preProgressSnap.exists &&
    preProgressSnap.data?.maintenanceGeneration === expectedGen &&
    preProgressSnap.data?.freezeToken === freezeToken &&
    typeof preProgressSnap.data?.migrationId === 'string' &&
    preProgressSnap.data.migrationId.trim()
      ? preProgressSnap.data.migrationId
      : `verified_clean_gen_${expectedGen}`;

  await params.adapter.runTransaction(async (tx) => {
    const maintSnap = await tx.get(SYSTEM_MAINTENANCE_COLLECTION, WP_CREDENTIAL_CUTOVER_DOC_ID);
    if (!maintSnap.exists || !maintSnap.data) {
      throw new CredentialRelocationError(
        'RELOCATION_NOT_FROZEN',
        'Durable maintenance document disappeared before writing completion verification.',
        409
      );
    }
    const maintDoc = parseDurableMaintenanceDoc(maintSnap.data);
    if (
      maintDoc.state !== 'cutover_frozen' ||
      maintDoc.generation !== expectedGen ||
      maintDoc.freezeToken !== freezeToken
    ) {
      throw new CredentialRelocationError(
        'RELOCATION_GENERATION_MISMATCH',
        'Maintenance state or generation changed during completion verification.',
        409
      );
    }

    const txProgressSnap = await tx.get<RelocationProgressDoc>(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_PROGRESS_DOC_ID
    );
    if (txProgressSnap.exists && txProgressSnap.data?.leaseActive === true) {
      throw new CredentialRelocationError(
        'RELOCATION_WORKER_CONFLICT',
        'A relocation worker acquired a lease during completion verification.',
        409
      );
    }
    if (preProgressSnap.exists !== txProgressSnap.exists) {
      throw new CredentialRelocationError(
        'RELOCATION_INCOMPLETE',
        'Relocation progress document changed during completion verification.',
        409
      );
    }
    if (txProgressSnap.exists) {
      const txProgressTs = normalizeExactTimestamp(txProgressSnap.updateTime);
      if (!preProgressTs || !txProgressTs || !areTsEqual(preProgressTs, txProgressTs)) {
        throw new CredentialRelocationError(
          'RELOCATION_INCOMPLETE',
          'Relocation progress document was modified during completion verification.',
          409
        );
      }
    }

    const completionDoc: DurableRelocationCompletionDoc = {
      verified: true,
      maintenanceGeneration: expectedGen,
      freezeToken,
      migrationId,
      totalScanned: scan.totalScanned,
      verifiedAlreadyRelocatedCount: scan.counts.already_relocated,
      pendingRelocationCount: 0,
      relocatedWithLegacyResidueCount: 0,
      conflictingCount: 0,
      malformedCount: 0,
      orphanedCount: 0,
      legacyCiphertextRemainingCount: 0,
      verifiedBy: operatorId,
      verifiedAtMs: Math.trunc(nowFn()),
      progressDocUpdateTime: preProgressTs,
      updatedAt: MAINTENANCE_SERVER_TIMESTAMP_SENTINEL,
    };

    tx.set(
      SYSTEM_MAINTENANCE_COLLECTION,
      WP_CREDENTIAL_RELOCATION_COMPLETION_DOC_ID,
      completionDoc as unknown as Record<string, unknown>
    );
  });

  return {
    verified: true,
    projectId: params.adapter.projectId,
    databaseId: params.adapter.databaseId,
    maintenanceGeneration: expectedGen,
    freezeToken,
    migrationId,
    totalScanned: scan.totalScanned,
    verifiedAlreadyRelocatedCount: scan.counts.already_relocated,
    legacyCiphertextRemainingCount: 0,
    counts: scan.counts,
  };
}

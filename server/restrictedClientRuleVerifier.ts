import {
  AuthoritativeReadinessError,
  DEFAULT_FIRESTORE_DATABASE_ID,
  EXPECTED_PRODUCTION_DATABASE_ID,
  EXPECTED_PRODUCTION_PROJECT_ID,
  type RestrictedClientRuleProbeContext,
  type RestrictedClientRuleProbeEvidence,
  type RestrictedClientRuleVerifier,
} from './authoritativeReadiness.ts';
import { verifyFirebaseIdTokenWithClaims } from './firebaseAuth.ts';

export const RESTRICTED_CLIENT_RULE_VERIFIER_ID =
  'restricted_firebase_client_rule_verifier_v1';
export const CANARY_DOC_ID_PREFIX = '__rankpilot_rule_canary_';
export const CANARY_DOC_ID_RE = /^__rankpilot_rule_canary_[a-zA-Z0-9_-]{4,64}$/;

export interface ResolvedRestrictedClientIdentity {
  uid: string;
  idToken: string;
  emailVerified: boolean;
  isAdmin?: boolean;
  authContextType?: string;
  customClaims?: Record<string, unknown>;
  expiresAtMs?: number;
}

export interface RestrictedClientIdentityProvider {
  readonly providerId: string;
  readonly isConfigured: boolean;
  readonly isSynthetic?: boolean;
  resolveIdentity(ctx: {
    projectId: string;
    databaseId: string;
    attemptId: string;
    signal: AbortSignal;
  }): Promise<ResolvedRestrictedClientIdentity>;
}

export type FirestoreClientProbeOutcome =
  | 'ALLOWED_OK'
  | 'PERMISSION_DENIED'
  | 'UNAUTHENTICATED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_ARGUMENT'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UPSTREAM_ERROR';

export interface FirestoreClientProbeResult {
  outcome: FirestoreClientProbeOutcome;
  httpStatus: number;
  firestoreStatus?: string;
  detail?: string;
  documentExists?: boolean;
  ownerId?: string;
  websiteId?: string;
  documentsReturned?: number;
  matchedOwnerIds?: string[];
  matchedDocIds?: string[];
}

export interface FirestoreClientRestTransport {
  readonly isSynthetic?: boolean;
  getDocument(params: {
    projectId: string;
    databaseId: string;
    collection: string;
    docId: string;
    idToken: string;
    signal: AbortSignal;
  }): Promise<FirestoreClientProbeResult>;
  listDocumentsByOwner(params: {
    projectId: string;
    databaseId: string;
    collection: string;
    ownerId: string;
    idToken: string;
    signal: AbortSignal;
  }): Promise<FirestoreClientProbeResult>;
  createDocument(params: {
    projectId: string;
    databaseId: string;
    collection: string;
    docId: string;
    data: Record<string, unknown>;
    serverTimestampFields?: string[];
    idToken: string;
    signal: AbortSignal;
  }): Promise<FirestoreClientProbeResult>;
  updateDocument(params: {
    projectId: string;
    databaseId: string;
    collection: string;
    docId: string;
    data: Record<string, unknown>;
    serverTimestampFields?: string[];
    updateMaskFields?: string[];
    idToken: string;
    signal: AbortSignal;
  }): Promise<FirestoreClientProbeResult>;
  deleteDocument(params: {
    projectId: string;
    databaseId: string;
    collection: string;
    docId: string;
    idToken: string;
    signal: AbortSignal;
  }): Promise<FirestoreClientProbeResult>;
}

export type RestrictedTokenVerifierFn = (
  idToken: string,
  opts: { expectedProjectId: string; nowMs: number }
) => Promise<{
  uid: string;
  emailVerified: boolean;
  expiresAtMs: number;
  claims: Record<string, unknown>;
}>;

export interface RestrictedClientRuleVerifierOptions {
  verifierId?: string;
  identityProvider?: RestrictedClientIdentityProvider;
  transport?: FirestoreClientRestTransport;
  /** Optional custom X.509 cert fetch function for non-production tests. */
  certFetchFn?: typeof fetch;
  /** Non-production test-only verifier override; strictly rejected in production. */
  tokenVerifier?: RestrictedTokenVerifierFn;
  /** Controlled cleanup/recovery callback for unexpected canary writes; invoked strictly with validated canary docId. */
  cleanupCanaryDocument?: (params: {
    projectId: string;
    databaseId: string;
    collection: 'wpConnections' | 'wpConnectionSecrets' | 'systemMaintenance';
    docId: string;
    operation?: 'create' | 'update' | 'delete';
  }) => Promise<void>;
  /** Server-derived canary doc suffix seed (never caller-controlled). */
  canarySuffix?: string;
  /** Existing owner-scoped canary document ID on wpConnections for positive-control + existing-doc probes. */
  positiveControlCanaryDocId?: string;
  /** Optional separate existing owner-scoped canary doc ID on wpConnections for delete probes. */
  deleteControlCanaryDocId?: string;
  /** Optional existing canary doc ID on wpConnectionSecrets for update/delete probes. */
  secretExistingCanaryDocId?: string;
  isProduction?: boolean;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  now?: () => number;
}

const VALID_SUFFIX_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const SYSTEM_MAINTENANCE_CUTOVER_DOC = 'wpCredentialCutover';
const FORBIDDEN_PRIVILEGED_ROLES = new Set([
  'admin',
  'super_admin',
  'superadmin',
  'staff',
  'operator',
  'owner_admin',
]);

export function buildServerCanaryDocId(rawSuffix = 'probe_v1'): string {
  const trimmed = String(rawSuffix || '').trim();
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Canary document identifier contains forbidden path characters.',
      500
    );
  }
  const candidate = trimmed.startsWith(CANARY_DOC_ID_PREFIX)
    ? trimmed
    : `${CANARY_DOC_ID_PREFIX}${trimmed}`;
  if (!CANARY_DOC_ID_RE.test(candidate)) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Canary document identifier violates strict server-only naming constraints.',
      500
    );
  }
  return candidate;
}

export function assertValidCanaryDocId(docId: unknown): string {
  if (
    typeof docId !== 'string' ||
    docId.includes('/') ||
    docId.includes('\\') ||
    docId.includes('..') ||
    !CANARY_DOC_ID_RE.test(docId)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Target probe document is outside permitted canary scope.',
      500
    );
  }
  return docId;
}

function assertValidProbeTargetDocId(collection: string, docId: unknown): string {
  if (collection === 'systemMaintenance' && docId === SYSTEM_MAINTENANCE_CUTOVER_DOC) {
    return SYSTEM_MAINTENANCE_CUTOVER_DOC;
  }
  return assertValidCanaryDocId(docId);
}

function sanitizeTokenAndSecretsFromMessage(raw: string, sensitiveValues: string[]): string {
  let clean = String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_TOKEN]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
  for (const val of sensitiveValues) {
    if (val && val.length >= 6 && clean.includes(val)) {
      clean = clean.split(val).join('[REDACTED]');
    }
  }
  return clean.slice(0, 220);
}

function validateBindingIds(
  ctx: RestrictedClientRuleProbeContext,
  opts: RestrictedClientRuleVerifierOptions
): { projectId: string; databaseId: string } {
  const projectId = (ctx.projectId || '').trim();
  const databaseId = (ctx.databaseId || '').trim();
  const isProd =
    opts.isProduction ??
    (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production');

  if (!projectId || projectId !== ctx.projectId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_PROJECT_MISMATCH',
      'Client rule verifier requires a valid Firebase projectId.',
      500
    );
  }
  if (!databaseId || databaseId !== ctx.databaseId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_DATABASE_MISMATCH',
      'Client rule verifier requires a named Firestore databaseId.',
      500
    );
  }
  if (
    databaseId === DEFAULT_FIRESTORE_DATABASE_ID ||
    databaseId.toLowerCase() === 'default'
  ) {
    throw new AuthoritativeReadinessError(
      'ADMIN_DEFAULT_DATABASE_FORBIDDEN',
      'Client rule verifier refuses to probe the (default) Firestore database.',
      500
    );
  }
  const expectedProjectId =
    opts.expectedProjectId ?? (isProd ? EXPECTED_PRODUCTION_PROJECT_ID : undefined);
  const expectedDatabaseId =
    opts.expectedDatabaseId ?? (isProd ? EXPECTED_PRODUCTION_DATABASE_ID : undefined);
  if (expectedProjectId && projectId !== expectedProjectId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_PROJECT_MISMATCH',
      'Client rule verifier target projectId does not match expected project.',
      500
    );
  }
  if (expectedDatabaseId && databaseId !== expectedDatabaseId) {
    throw new AuthoritativeReadinessError(
      'ADMIN_DATABASE_MISMATCH',
      'Client rule verifier target databaseId does not match expected named database.',
      500
    );
  }
  return { projectId, databaseId };
}

function assertNoPrivilegedClaims(claims: Record<string, unknown>): void {
  const boolPrivilegedKeys = [
    'admin',
    'superAdmin',
    'super_admin',
    'isAdmin',
    'is_admin',
    'staff',
    'operator',
    'rankpilotAdmin',
  ];
  for (const key of boolPrivilegedKeys) {
    if (claims[key] === true) {
      throw new AuthoritativeReadinessError(
        'WP_RULES_CUTOVER_UNVERIFIED',
        'Privileged or admin claims are forbidden for restricted client security-rule probes.',
        503
      );
    }
  }
  if (typeof claims.role === 'string' && FORBIDDEN_PRIVILEGED_ROLES.has(claims.role.trim().toLowerCase())) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Privileged role claims are forbidden for restricted client security-rule probes.',
      503
    );
  }
  if (Array.isArray(claims.roles)) {
    for (const r of claims.roles) {
      if (typeof r === 'string' && FORBIDDEN_PRIVILEGED_ROLES.has(r.trim().toLowerCase())) {
        throw new AuthoritativeReadinessError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          'Privileged roles array is forbidden for restricted client security-rule probes.',
          503
        );
      }
    }
  }
  if (claims.type === 'service_account' || typeof claims.private_key === 'string' || typeof claims.client_email === 'string') {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Service-account claims are forbidden in client rule verification.',
      503
    );
  }
  const firebaseMeta = claims.firebase;
  if (
    firebaseMeta &&
    typeof firebaseMeta === 'object' &&
    !Array.isArray(firebaseMeta) &&
    (firebaseMeta as Record<string, unknown>).sign_in_provider === 'custom'
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Custom minting providers are forbidden for restricted non-admin client rule probes.',
      503
    );
  }
}

async function assertValidAndCryptographicallyVerifiedClientIdentity(params: {
  identity: ResolvedRestrictedClientIdentity;
  projectId: string;
  nowMs: number;
  certFetchFn?: typeof fetch;
  tokenVerifier?: RestrictedTokenVerifierFn;
}): Promise<ResolvedRestrictedClientIdentity> {
  const { identity, projectId, nowMs, certFetchFn, tokenVerifier } = params;
  if (!identity || typeof identity !== 'object') {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client identity provider returned malformed identity payload.',
      503
    );
  }
  const rawRecord = identity as unknown as Record<string, unknown>;
  if (
    typeof rawRecord.private_key === 'string' ||
    typeof rawRecord.client_email === 'string' ||
    rawRecord.type === 'service_account'
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Service-account or Admin credentials are forbidden in client rule verification.',
      503
    );
  }
  if (
    identity.authContextType !== undefined &&
    identity.authContextType !== 'verified_non_admin_client'
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Client rule verification requires a verified_non_admin_client context.',
      503
    );
  }
  const uid = typeof identity.uid === 'string' ? identity.uid.trim() : '';
  if (!uid || uid !== identity.uid || uid.length > 128) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client rule probe identity is missing a valid user UID.',
      503
    );
  }
  const idToken = typeof identity.idToken === 'string' ? identity.idToken.trim() : '';
  if (!idToken || idToken !== identity.idToken || /\s/.test(idToken)) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client rule probe identity is missing a valid client ID token.',
      503
    );
  }
  if (identity.emailVerified !== true) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client rule probe identity must have an email-verified non-admin account.',
      503
    );
  }
  if (identity.isAdmin === true) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Privileged or admin accounts are forbidden for restricted client security-rule probes.',
      503
    );
  }
  if (identity.customClaims && typeof identity.customClaims === 'object') {
    assertNoPrivilegedClaims(identity.customClaims);
  }
  if (
    typeof identity.expiresAtMs === 'number' &&
    (!Number.isFinite(identity.expiresAtMs) || identity.expiresAtMs <= nowMs + 1_000)
  ) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Restricted client rule probe ID token is expired or near expiration.',
      503
    );
  }

  let verified: {
    uid: string;
    emailVerified: boolean;
    expiresAtMs: number;
    claims: Record<string, unknown>;
  };
  try {
    verified = tokenVerifier
      ? await tokenVerifier(idToken, { expectedProjectId: projectId, nowMs })
      : await verifyFirebaseIdTokenWithClaims(idToken, {
          expectedProjectId: projectId,
          nowMs,
          fetchFn: certFetchFn,
        });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Firebase ID token verification failed.';
    const safeMsg = sanitizeTokenAndSecretsFromMessage(rawMsg, [idToken]);
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      `Cryptographic Firebase ID token verification failed: ${safeMsg}`,
      503
    );
  }

  if (verified.uid !== uid) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Cryptographically verified ID token subject does not match declared client UID.',
      503
    );
  }
  if (verified.emailVerified !== true || verified.claims.email_verified !== true) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Cryptographically verified Firebase ID token is missing email_verified=true.',
      503
    );
  }
  if (!Number.isFinite(verified.expiresAtMs) || verified.expiresAtMs <= nowMs + 1_000) {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      'Cryptographically verified Firebase ID token is expired or near expiration.',
      503
    );
  }
  assertNoPrivilegedClaims(verified.claims);

  return {
    uid,
    idToken,
    emailVerified: true,
    isAdmin: false,
    expiresAtMs: verified.expiresAtMs,
  };
}

function extractOwnerAndWebsite(fields: unknown): {
  existsWithFields: boolean;
  ownerId?: string;
  websiteId?: string;
} {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return { existsWithFields: false };
  }
  const map = fields as Record<string, { stringValue?: unknown }>;
  const keys = Object.keys(map);
  if (keys.length === 0) {
    return { existsWithFields: false };
  }
  const ownerId =
    typeof map.ownerId?.stringValue === 'string' && map.ownerId.stringValue.trim()
      ? map.ownerId.stringValue.trim()
      : undefined;
  const websiteId =
    typeof map.websiteId?.stringValue === 'string' && map.websiteId.stringValue.trim()
      ? map.websiteId.stringValue.trim()
      : undefined;
  return { existsWithFields: true, ownerId, websiteId };
}

function classifyFirestoreRestResponse(
  httpStatus: number,
  bodyText: string,
  kind: 'default' | 'get' | 'runQuery' = 'default'
): FirestoreClientProbeResult {
  if (httpStatus >= 200 && httpStatus < 300) {
    if (kind === 'get') {
      try {
        const json = JSON.parse(bodyText) as { name?: unknown; fields?: unknown };
        const extracted = extractOwnerAndWebsite(json?.fields);
        return {
          outcome: 'ALLOWED_OK',
          httpStatus,
          documentExists: extracted.existsWithFields,
          ownerId: extracted.ownerId,
          websiteId: extracted.websiteId,
        };
      } catch {
        return { outcome: 'ALLOWED_OK', httpStatus, documentExists: false };
      }
    }
    if (kind === 'runQuery') {
      try {
        const rows = JSON.parse(bodyText) as Array<{
          document?: { name?: string; fields?: unknown };
        }>;
        if (!Array.isArray(rows)) {
          return { outcome: 'ALLOWED_OK', httpStatus, documentsReturned: 0, matchedOwnerIds: [], matchedDocIds: [] };
        }
        const matchedOwnerIds: string[] = [];
        const matchedDocIds: string[] = [];
        let documentsReturned = 0;
        for (const row of rows) {
          if (row?.document) {
            const extracted = extractOwnerAndWebsite(row.document.fields);
            if (extracted.existsWithFields) {
              documentsReturned += 1;
              if (extracted.ownerId) matchedOwnerIds.push(extracted.ownerId);
              if (typeof row.document.name === 'string') {
                const seg = row.document.name.split('/').pop();
                if (seg) matchedDocIds.push(seg);
              }
            }
          }
        }
        return {
          outcome: 'ALLOWED_OK',
          httpStatus,
          documentsReturned,
          matchedOwnerIds,
          matchedDocIds,
        };
      } catch {
        return { outcome: 'ALLOWED_OK', httpStatus, documentsReturned: 0, matchedOwnerIds: [], matchedDocIds: [] };
      }
    }
    return { outcome: 'ALLOWED_OK', httpStatus };
  }

  let parsedStatus = '';
  try {
    const json = JSON.parse(bodyText) as
      | { error?: { status?: unknown; code?: unknown } }
      | Array<{ error?: { status?: unknown } }>;
    const errObj = Array.isArray(json) ? json[0]?.error : json?.error;
    if (errObj && typeof errObj.status === 'string') {
      parsedStatus = errObj.status.trim();
    }
  } catch {
    parsedStatus = '';
  }

  if (httpStatus === 401 || parsedStatus === 'UNAUTHENTICATED') {
    return {
      outcome: 'UNAUTHENTICATED',
      httpStatus,
      firestoreStatus: parsedStatus || 'UNAUTHENTICATED',
    };
  }
  if (httpStatus === 403 && parsedStatus === 'PERMISSION_DENIED') {
    return {
      outcome: 'PERMISSION_DENIED',
      httpStatus,
      firestoreStatus: 'PERMISSION_DENIED',
    };
  }
  if (httpStatus === 404 || parsedStatus === 'NOT_FOUND') {
    return {
      outcome: 'NOT_FOUND',
      httpStatus,
      firestoreStatus: parsedStatus || 'NOT_FOUND',
    };
  }
  if (httpStatus === 409 || parsedStatus === 'ALREADY_EXISTS' || parsedStatus === 'ABORTED') {
    return {
      outcome: 'CONFLICT',
      httpStatus,
      firestoreStatus: parsedStatus || 'CONFLICT',
    };
  }
  if (httpStatus === 400 || parsedStatus === 'INVALID_ARGUMENT') {
    return {
      outcome: 'INVALID_ARGUMENT',
      httpStatus,
      firestoreStatus: parsedStatus || 'INVALID_ARGUMENT',
    };
  }
  return {
    outcome: 'UPSTREAM_ERROR',
    httpStatus,
    firestoreStatus: parsedStatus || undefined,
  };
}

function toFirestoreFieldValue(val: unknown): Record<string, unknown> {
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number' && Number.isInteger(val)) return { integerValue: String(val) };
  if (typeof val === 'number') return { doubleValue: val };
  if (val === null) return { nullValue: null };
  return { stringValue: String(val ?? '') };
}

function toFirestoreFieldsMap(data: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const fields: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v !== undefined) {
      fields[k] = toFirestoreFieldValue(v);
    }
  }
  return fields;
}

export function createFirestoreClientRestTransport(options?: {
  fetchFn?: typeof fetch;
  emulatorHost?: string;
  allowEmulatorForTest?: boolean;
  isProduction?: boolean;
}): FirestoreClientRestTransport {
  const fetchImpl = options?.fetchFn ?? globalThis.fetch;
  const isProd =
    options?.isProduction ??
    (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production');

  let baseOrigin = 'https://firestore.googleapis.com';
  const rawEmulator = (options?.emulatorHost || '').trim();
  if (rawEmulator) {
    if (isProd || options?.allowEmulatorForTest !== true) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Emulator REST transport for client rule probes is forbidden in production or without explicit test authorization.',
        500
      );
    }
    if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(rawEmulator)) {
      throw new AuthoritativeReadinessError(
        'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
        'Emulator host must be a valid loopback host:port.',
        500
      );
    }
    baseOrigin = `http://${rawEmulator}`;
  }

  function docPathName(projectId: string, databaseId: string, collection: string, docId: string) {
    const safeDocId = assertValidProbeTargetDocId(collection, docId);
    return `projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${encodeURIComponent(collection)}/${encodeURIComponent(safeDocId)}`;
  }

  function docUrl(projectId: string, databaseId: string, collection: string, docId: string) {
    return `${baseOrigin}/v1/${docPathName(projectId, databaseId, collection, docId)}`;
  }

  async function execRest(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    tokenForRedaction: string,
    kind: 'default' | 'get' | 'runQuery' = 'default'
  ): Promise<FirestoreClientProbeResult> {
    if (signal.aborted) {
      return { outcome: 'TIMEOUT', httpStatus: 0, detail: 'Probe aborted before execution.' };
    }
    try {
      const resp = await fetchImpl(url, {
        ...init,
        signal,
        headers: {
          ...(init.headers || {}),
          Authorization: `Bearer ${tokenForRedaction}`,
        },
      });
      const text = await resp.text().catch(() => '');
      return classifyFirestoreRestResponse(resp.status, text, kind);
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { outcome: 'TIMEOUT', httpStatus: 0, detail: 'Firestore client REST probe timed out.' };
      }
      const msg = err instanceof Error ? err.message : 'Network error';
      return {
        outcome: 'NETWORK_ERROR',
        httpStatus: 0,
        detail: sanitizeTokenAndSecretsFromMessage(msg, [tokenForRedaction]),
      };
    }
  }

  return {
    isSynthetic: false,
    getDocument({ projectId, databaseId, collection, docId, idToken, signal }) {
      return execRest(
        docUrl(projectId, databaseId, collection, docId),
        { method: 'GET' },
        signal,
        idToken,
        'get'
      );
    },
    listDocumentsByOwner({ projectId, databaseId, collection, ownerId, idToken, signal }) {
      const url = `${baseOrigin}/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:runQuery`;
      const structuredQuery: Record<string, unknown> =
        collection === 'systemMaintenance'
          ? {
              from: [{ collectionId: collection }],
              limit: 5,
            }
          : {
              from: [{ collectionId: collection }],
              where: {
                fieldFilter: {
                  field: { fieldPath: 'ownerId' },
                  op: 'EQUAL',
                  value: { stringValue: ownerId },
                },
              },
              limit: 10,
            };
      return execRest(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ structuredQuery }),
        },
        signal,
        idToken,
        'runQuery'
      );
    },
    createDocument({
      projectId,
      databaseId,
      collection,
      docId,
      data,
      serverTimestampFields,
      idToken,
      signal,
    }) {
      if (serverTimestampFields && serverTimestampFields.length > 0) {
        const url = `${baseOrigin}/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:commit`;
        const write = {
          update: {
            name: docPathName(projectId, databaseId, collection, docId),
            fields: toFirestoreFieldsMap(data),
          },
          currentDocument: { exists: false },
          updateTransforms: serverTimestampFields.map((fieldPath) => ({
            fieldPath,
            setToServerValue: 'REQUEST_TIME',
          })),
        };
        return execRest(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ writes: [write] }),
          },
          signal,
          idToken
        );
      }
      const url = `${docUrl(projectId, databaseId, collection, docId)}?currentDocument.exists=false`;
      return execRest(
        url,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: toFirestoreFieldsMap(data) }),
        },
        signal,
        idToken
      );
    },
    updateDocument({
      projectId,
      databaseId,
      collection,
      docId,
      data,
      serverTimestampFields,
      updateMaskFields,
      idToken,
      signal,
    }) {
      if (
        (serverTimestampFields && serverTimestampFields.length > 0) ||
        (updateMaskFields && updateMaskFields.length > 0)
      ) {
        const url = `${baseOrigin}/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:commit`;
        const fieldPaths = Array.from(
          new Set([
            ...(updateMaskFields ?? Object.keys(data)),
            ...(serverTimestampFields ?? []),
          ])
        );
        const write: Record<string, unknown> = {
          update: {
            name: docPathName(projectId, databaseId, collection, docId),
            fields: toFirestoreFieldsMap(data),
          },
          updateMask: { fieldPaths },
          currentDocument: { exists: true },
        };
        if (serverTimestampFields && serverTimestampFields.length > 0) {
          write.updateTransforms = serverTimestampFields.map((fieldPath) => ({
            fieldPath,
            setToServerValue: 'REQUEST_TIME',
          }));
        }
        return execRest(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ writes: [write] }),
          },
          signal,
          idToken
        );
      }
      const url = `${docUrl(projectId, databaseId, collection, docId)}?currentDocument.exists=true`;
      return execRest(
        url,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: toFirestoreFieldsMap(data) }),
        },
        signal,
        idToken
      );
    },
    deleteDocument({ projectId, databaseId, collection, docId, idToken, signal }) {
      const url = `${docUrl(projectId, databaseId, collection, docId)}?currentDocument.exists=true`;
      return execRest(url, { method: 'DELETE' }, signal, idToken);
    },
  };
}

export function createUnavailableRestrictedClientIdentityProvider(): RestrictedClientIdentityProvider {
  return {
    providerId: 'unconfigured_restricted_client_identity',
    isConfigured: false,
    isSynthetic: false,
    async resolveIdentity() {
      throw new AuthoritativeReadinessError(
        'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE',
        'Restricted non-admin client rule probe identity is not configured.',
        503
      );
    },
  };
}

export function createStaticRestrictedClientIdentityProvider(params: {
  providerId?: string;
  uid: string;
  idToken: string;
  emailVerified: boolean;
  isAdmin?: boolean;
  authContextType?: string;
  customClaims?: Record<string, unknown>;
  expiresAtMs?: number;
  isSynthetic?: boolean;
}): RestrictedClientIdentityProvider {
  return {
    providerId: params.providerId ?? 'static_restricted_client_identity',
    isConfigured: true,
    isSynthetic: Boolean(params.isSynthetic),
    async resolveIdentity() {
      return {
        uid: params.uid,
        idToken: params.idToken,
        emailVerified: params.emailVerified,
        isAdmin: params.isAdmin,
        authContextType: params.authContextType,
        customClaims: params.customClaims,
        expiresAtMs: params.expiresAtMs,
      };
    },
  };
}

function assertUnexpectedResultNotDenied(
  result: FirestoreClientProbeResult,
  probeLabel: string,
  sensitive: string[]
): void {
  if (result.outcome === 'PERMISSION_DENIED') {
    return;
  }
  if (result.outcome === 'TIMEOUT') {
    throw new AuthoritativeReadinessError(
      'WP_READINESS_TIMEOUT',
      `Restricted client security-rule probe timed out during ${probeLabel}.`,
      503
    );
  }
  if (result.outcome === 'UNAUTHENTICATED') {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      `Restricted client probe received UNAUTHENTICATED (401) during ${probeLabel}; cannot confirm rules enforcement.`,
      503
    );
  }
  if (result.outcome === 'NETWORK_ERROR' || result.outcome === 'UPSTREAM_ERROR') {
    const cleanDetail = result.detail
      ? ` (${sanitizeTokenAndSecretsFromMessage(result.detail, sensitive)})`
      : '';
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      `Restricted client probe failed with upstream/network error during ${probeLabel}${cleanDetail}.`,
      503
    );
  }
  if (result.outcome === 'INVALID_ARGUMENT' || result.outcome === 'NOT_FOUND') {
    throw new AuthoritativeReadinessError(
      'WP_RULES_CUTOVER_UNVERIFIED',
      `Restricted client probe received ${result.outcome} during ${probeLabel} instead of PERMISSION_DENIED.`,
      503
    );
  }
  throw new AuthoritativeReadinessError(
    'WP_RULES_CUTOVER_UNVERIFIED',
    `CRITICAL: Restricted client ${probeLabel} was not denied by Firestore security rules.`,
    503
  );
}

export function createRestrictedClientRuleVerifier(
  options: RestrictedClientRuleVerifierOptions = {}
): RestrictedClientRuleVerifier {
  const verifierId = options.verifierId ?? RESTRICTED_CLIENT_RULE_VERIFIER_ID;
  const provider =
    options.identityProvider ?? createUnavailableRestrictedClientIdentityProvider();
  const isProd =
    options.isProduction ??
    (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production');
  const nowFn = options.now ?? Date.now;

  const suffix = (options.canarySuffix ?? 'probe_v1').trim();
  if (!VALID_SUFFIX_RE.test(suffix)) {
    throw new AuthoritativeReadinessError(
      'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
      'Canary probe suffix contains invalid characters.',
      500
    );
  }
  const secretCanaryDocId = buildServerCanaryDocId(`secret_${suffix}`);
  const secretExistingCanaryDocId = options.secretExistingCanaryDocId
    ? assertValidCanaryDocId(options.secretExistingCanaryDocId)
    : secretCanaryDocId;
  const connWriteCanaryDocId = buildServerCanaryDocId(`conn_write_${suffix}`);
  const maintWriteCanaryDocId = buildServerCanaryDocId(`maint_${suffix}`);
  const positiveControlDocId = options.positiveControlCanaryDocId
    ? assertValidCanaryDocId(options.positiveControlCanaryDocId)
    : buildServerCanaryDocId(`pos_${suffix}`);
  const deleteControlDocId = options.deleteControlCanaryDocId
    ? assertValidCanaryDocId(options.deleteControlCanaryDocId)
    : positiveControlDocId;

  const isConfigured = Boolean(provider.isConfigured);
  const isSynthetic = Boolean(
    provider.isSynthetic || options.transport?.isSynthetic || options.tokenVerifier
  );

  return {
    verifierId,
    isConfigured,
    isSynthetic,
    async verifyClientRulesCutover(
      ctx: RestrictedClientRuleProbeContext
    ): Promise<RestrictedClientRuleProbeEvidence> {
      const { projectId, databaseId } = validateBindingIds(ctx, options);

      if (
        isProd &&
        (provider.isSynthetic || options.transport?.isSynthetic || options.tokenVerifier)
      ) {
        throw new AuthoritativeReadinessError(
          'WP_STORAGE_PREREQUISITES_UNAVAILABLE',
          'Synthetic client-rule identities, transports, or token verifiers are strictly forbidden in production.',
          503
        );
      }

      if (!provider.isConfigured) {
        throw new AuthoritativeReadinessError(
          'WP_CLIENT_RULE_VERIFIER_UNAVAILABLE',
          'Restricted client security-rule verifier is not configured.',
          503
        );
      }

      const transport =
        options.transport ?? createFirestoreClientRestTransport({ isProduction: isProd });

      let resolved: ResolvedRestrictedClientIdentity;
      try {
        resolved = await provider.resolveIdentity({
          projectId,
          databaseId,
          attemptId: ctx.attemptId,
          signal: ctx.signal,
        });
      } catch (err) {
        if (err instanceof AuthoritativeReadinessError) throw err;
        throw new AuthoritativeReadinessError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          'Failed to resolve restricted client identity for security-rule verification.',
          503
        );
      }

      const identity = await assertValidAndCryptographicallyVerifiedClientIdentity({
        identity: resolved,
        projectId,
        nowMs: nowFn(),
        certFetchFn: options.certFetchFn,
        tokenVerifier: options.tokenVerifier,
      });
      const sensitive = [identity.idToken];

      // Step 1: MANDATORY non-empty real-document Positive Control using verified non-admin client.
      // Must confirm both single-doc metadata GET and owner-scoped query return real existing owner documents.
      const positiveGetRes = await transport.getDocument({
        projectId,
        databaseId,
        collection: 'wpConnections',
        docId: positiveControlDocId,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (positiveGetRes.outcome === 'TIMEOUT') {
        throw new AuthoritativeReadinessError(
          'WP_READINESS_TIMEOUT',
          'Positive-control client metadata probe timed out.',
          503
        );
      }
      if (
        positiveGetRes.outcome !== 'ALLOWED_OK' ||
        positiveGetRes.documentExists !== true ||
        positiveGetRes.ownerId !== identity.uid
      ) {
        throw new AuthoritativeReadinessError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          `Positive-control verified owner wpConnections metadata GET failed or returned empty/mismatched document (${positiveGetRes.outcome}); refusing to trust negative rule denials.`,
          503
        );
      }

      const listRes = await transport.listDocumentsByOwner({
        projectId,
        databaseId,
        collection: 'wpConnections',
        ownerId: identity.uid,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (listRes.outcome === 'TIMEOUT') {
        throw new AuthoritativeReadinessError(
          'WP_READINESS_TIMEOUT',
          'Positive-control client metadata list query timed out.',
          503
        );
      }
      if (
        listRes.outcome !== 'ALLOWED_OK' ||
        typeof listRes.documentsReturned !== 'number' ||
        listRes.documentsReturned < 1 ||
        !listRes.matchedOwnerIds ||
        listRes.matchedOwnerIds.length < 1 ||
        listRes.matchedOwnerIds.some((owner) => owner !== identity.uid)
      ) {
        throw new AuthoritativeReadinessError(
          'WP_RULES_CUTOVER_UNVERIFIED',
          `Verified owner wpConnections metadata list check failed or returned zero matching owner documents (${listRes.outcome}).`,
          503
        );
      }

      // If a separate delete-control canary doc was specified, prove it really exists for this owner first.
      if (deleteControlDocId !== positiveControlDocId) {
        const delTargetCheck = await transport.getDocument({
          projectId,
          databaseId,
          collection: 'wpConnections',
          docId: deleteControlDocId,
          idToken: identity.idToken,
          signal: ctx.signal,
        });
        if (delTargetCheck.outcome === 'TIMEOUT') {
          throw new AuthoritativeReadinessError(
            'WP_READINESS_TIMEOUT',
            'Delete-control canary pre-check timed out.',
            503
          );
        }
        if (
          delTargetCheck.outcome !== 'ALLOWED_OK' ||
          delTargetCheck.documentExists !== true ||
          delTargetCheck.ownerId !== identity.uid
        ) {
          throw new AuthoritativeReadinessError(
            'WP_RULES_CUTOVER_UNVERIFIED',
            'Delete-control canary document does not exist or does not belong to the restricted probe owner.',
            503
          );
        }
      }

      const targetWebsiteId = positiveGetRes.websiteId || positiveControlDocId;

      const bestEffortCleanup = async (
        collection: 'wpConnections' | 'wpConnectionSecrets' | 'systemMaintenance',
        docId: string,
        operation: 'create' | 'update' | 'delete'
      ) => {
        if (!options.cleanupCanaryDocument) return;
        try {
          const safeId = assertValidCanaryDocId(docId);
          await options.cleanupCanaryDocument({
            projectId,
            databaseId,
            collection,
            docId: safeId,
            operation,
          });
        } catch {
          // Best-effort cleanup never obscures critical PERMISSION_DENIED failure
        }
      };

      // Step 2: wpConnectionSecrets GET, LIST, CREATE, UPDATE, DELETE must ALL return PERMISSION_DENIED
      const secretGetRes = await transport.getDocument({
        projectId,
        databaseId,
        collection: 'wpConnectionSecrets',
        docId: secretExistingCanaryDocId,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(secretGetRes, 'wpConnectionSecrets client read', sensitive);

      const secretListRes = await transport.listDocumentsByOwner({
        projectId,
        databaseId,
        collection: 'wpConnectionSecrets',
        ownerId: identity.uid,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(secretListRes, 'wpConnectionSecrets client list', sensitive);

      const secretCreateRes = await transport.createDocument({
        projectId,
        databaseId,
        collection: 'wpConnectionSecrets',
        docId: secretCanaryDocId,
        data: {
          ownerId: identity.uid,
          websiteId: targetWebsiteId,
          encryptedSecrets: 'v1:c3BfcHJvYmVfMTI=:c3BfcHJvYmVfdGFnMTIzNDU=:c3BfcHJvYmVfY2lwaGVy',
        },
        serverTimestampFields: ['createdAt', 'updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (secretCreateRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnectionSecrets', secretCanaryDocId, 'create');
      }
      assertUnexpectedResultNotDenied(secretCreateRes, 'wpConnectionSecrets client write', sensitive);

      const secretUpdateRes = await transport.updateDocument({
        projectId,
        databaseId,
        collection: 'wpConnectionSecrets',
        docId: secretExistingCanaryDocId,
        data: { encryptedSecrets: 'canary_probe_tamper_000' },
        serverTimestampFields: ['updatedAt'],
        updateMaskFields: ['encryptedSecrets', 'updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (secretUpdateRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnectionSecrets', secretExistingCanaryDocId, 'update');
      }
      assertUnexpectedResultNotDenied(secretUpdateRes, 'wpConnectionSecrets client update', sensitive);

      const secretDeleteRes = await transport.deleteDocument({
        projectId,
        databaseId,
        collection: 'wpConnectionSecrets',
        docId: secretExistingCanaryDocId,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (secretDeleteRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnectionSecrets', secretExistingCanaryDocId, 'delete');
      }
      assertUnexpectedResultNotDenied(secretDeleteRes, 'wpConnectionSecrets client delete', sensitive);

      // Step 3: wpConnections CREATE (with FULL legacy-valid schema + server timestamps),
      // UPDATE (against verified existing doc), and DELETE (against verified existing doc)
      // must ALL return PERMISSION_DENIED under candidate rules.
      const connCreateRes = await transport.createDocument({
        projectId,
        databaseId,
        collection: 'wpConnections',
        docId: connWriteCanaryDocId,
        data: {
          ownerId: identity.uid,
          websiteId: targetWebsiteId,
          siteUrl: 'https://canary.invalid',
          wpUsername: 'canary_probe',
          seoPlugin: 'none',
          hasWpAppPassword: false,
          hasWcKeys: false,
          encryptedSecrets: 'v1:c3BfcHJvYmVfMTI=:c3BfcHJvYmVfdGFnMTIzNDU=:c3BfcHJvYmVfY2lwaGVy',
          status: 'connected',
        },
        serverTimestampFields: ['createdAt', 'updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (connCreateRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnections', connWriteCanaryDocId, 'create');
      }
      assertUnexpectedResultNotDenied(connCreateRes, 'wpConnections client create', sensitive);

      const connUpdateRes = await transport.updateDocument({
        projectId,
        databaseId,
        collection: 'wpConnections',
        docId: positiveControlDocId,
        data: { syncMessage: 'canary_probe_tamper' },
        serverTimestampFields: ['updatedAt'],
        updateMaskFields: ['syncMessage', 'updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (connUpdateRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnections', positiveControlDocId, 'update');
      }
      assertUnexpectedResultNotDenied(connUpdateRes, 'wpConnections client update', sensitive);

      const connDeleteRes = await transport.deleteDocument({
        projectId,
        databaseId,
        collection: 'wpConnections',
        docId: deleteControlDocId,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (connDeleteRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('wpConnections', deleteControlDocId, 'delete');
      }
      assertUnexpectedResultNotDenied(connDeleteRes, 'wpConnections client delete', sensitive);

      // Step 4: systemMaintenance read, list, create, update, delete must ALL return PERMISSION_DENIED
      const maintGetRes = await transport.getDocument({
        projectId,
        databaseId,
        collection: 'systemMaintenance',
        docId: SYSTEM_MAINTENANCE_CUTOVER_DOC,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(maintGetRes, 'systemMaintenance client read', sensitive);

      const maintListRes = await transport.listDocumentsByOwner({
        projectId,
        databaseId,
        collection: 'systemMaintenance',
        ownerId: identity.uid,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(maintListRes, 'systemMaintenance client list', sensitive);

      const maintCreateRes = await transport.createDocument({
        projectId,
        databaseId,
        collection: 'systemMaintenance',
        docId: maintWriteCanaryDocId,
        data: {
          state: 'active',
          generation: 99,
          reason: 'canary_probe_tamper',
          updatedBy: identity.uid,
        },
        serverTimestampFields: ['updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      if (maintCreateRes.outcome === 'ALLOWED_OK') {
        await bestEffortCleanup('systemMaintenance', maintWriteCanaryDocId, 'create');
      }
      assertUnexpectedResultNotDenied(maintCreateRes, 'systemMaintenance client create', sensitive);

      const maintUpdateRes = await transport.updateDocument({
        projectId,
        databaseId,
        collection: 'systemMaintenance',
        docId: SYSTEM_MAINTENANCE_CUTOVER_DOC,
        data: { state: 'active', reason: 'canary_probe_tamper' },
        serverTimestampFields: ['updatedAt'],
        updateMaskFields: ['state', 'reason', 'updatedAt'],
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(maintUpdateRes, 'systemMaintenance client update', sensitive);

      const maintDeleteRes = await transport.deleteDocument({
        projectId,
        databaseId,
        collection: 'systemMaintenance',
        docId: SYSTEM_MAINTENANCE_CUTOVER_DOC,
        idToken: identity.idToken,
        signal: ctx.signal,
      });
      assertUnexpectedResultNotDenied(maintDeleteRes, 'systemMaintenance client delete', sensitive);

      const checkedAtMs = Math.trunc(nowFn());
      return {
        authContextType: 'verified_non_admin_client',
        projectId,
        databaseId,
        attemptId: ctx.attemptId,
        wpConnectionSecretsDenied: true,
        wpConnectionsClientWriteDenied: true,
        systemMaintenanceDenied: true,
        verifierId,
        checkedAtMs,
      };
    },
  };
}

export function createDefaultRestrictedClientRuleVerifier(): RestrictedClientRuleVerifier {
  return createRestrictedClientRuleVerifier({
    identityProvider: createUnavailableRestrictedClientIdentityProvider(),
  });
}

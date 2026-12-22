import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type express from 'express';

export interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

export interface VerifiedFirebaseAuth {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
}

declare global {
  namespace Express {
    interface Request {
      firebaseAuth?: VerifiedFirebaseAuth;
    }
  }
}

export function getFirebaseConfig(): FirebaseAppletConfig {
  const envProjectId = process.env.FIREBASE_PROJECT_ID;
  const envApiKey = process.env.FIREBASE_API_KEY;
  const envDbId = process.env.FIREBASE_DATABASE_ID;
  if (envProjectId && envApiKey && envDbId) {
    return {
      projectId: envProjectId,
      apiKey: envApiKey,
      firestoreDatabaseId: envDbId,
    };
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(currentDir, '..', 'firebase-applet-config.json'),
  ];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      return {
        projectId: raw.projectId,
        apiKey: raw.apiKey,
        firestoreDatabaseId: raw.firestoreDatabaseId || '(default)',
      };
    }
  }
  throw new Error('Firebase configuration file or environment variables not found.');
}

export function getPublicFirebaseClientConfig(requestHost?: string) {
  const baseCfg = getFirebaseConfig();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(currentDir, '..', 'firebase-applet-config.json'),
  ];

  let raw: Record<string, unknown> = {};
  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      raw = JSON.parse(fs.readFileSync(candidate, 'utf8')) as Record<string, unknown>;
      break;
    }
  }

  const envAuthDomain = process.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() || '';
  const defaultAuthDomain =
    typeof raw.authDomain === 'string' && raw.authDomain
      ? raw.authDomain
      : `${baseCfg.projectId}.firebaseapp.com`;

  const resolvedAuthDomain =
    envAuthDomain && (!requestHost || requestHost === envAuthDomain)
      ? envAuthDomain
      : defaultAuthDomain;

  return {
    apiKey: baseCfg.apiKey,
    appId: typeof raw.appId === 'string' ? raw.appId : '',
    authDomain: resolvedAuthDomain,
    measurementId: typeof raw.measurementId === 'string' ? raw.measurementId : '',
    messagingSenderId: typeof raw.messagingSenderId === 'string' ? raw.messagingSenderId : '',
    projectId: baseCfg.projectId,
    storageBucket:
      typeof raw.storageBucket === 'string' && raw.storageBucket
        ? raw.storageBucket
        : `${baseCfg.projectId}.firebasestorage.app`,
  };
}

// Cached Google public X.509 certificates for Firebase Auth ID tokens
let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

export interface VerifiedFirebaseAuthWithClaims extends VerifiedFirebaseAuth {
  expiresAtMs: number;
  claims: Record<string, unknown>;
}

async function getGooglePublicCerts(
  forceRefresh = false,
  fetchFn?: typeof fetch
): Promise<Record<string, string>> {
  const now = Date.now();
  const useCache = !fetchFn;
  if (useCache && !forceRefresh && cachedCerts && cachedCerts.expiresAt > now) {
    return cachedCerts.certs;
  }

  const impl = fetchFn ?? globalThis.fetch;
  const res = await impl(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!res.ok) {
    throw new Error('Failed to fetch Firebase public signing certificates.');
  }
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') || '';
  const match = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = match ? Math.max(60, Number(match[1])) : 3600;
  if (useCache) {
    cachedCerts = { certs, expiresAt: now + maxAgeSec * 1000 };
  }
  return certs;
}

function decodeBase64UrlJson<T = Record<string, unknown>>(segment: string): T {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4);
  const jsonStr = Buffer.from(padded, 'base64').toString('utf8');
  return JSON.parse(jsonStr) as T;
}

export async function verifyFirebaseIdTokenWithClaims(
  idToken: string,
  options?: { expectedProjectId?: string; nowMs?: number; fetchFn?: typeof fetch }
): Promise<VerifiedFirebaseAuthWithClaims> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed Firebase ID token.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);

  if (header.alg !== 'RS256' || !header.kid || typeof header.kid !== 'string') {
    throw new Error('Unsupported Firebase token signing algorithm.');
  }

  let certs = await getGooglePublicCerts(false, options?.fetchFn);
  let pem = certs[header.kid];
  if (!pem) {
    certs = await getGooglePublicCerts(true, options?.fetchFn);
    pem = certs[header.kid];
  }
  if (!pem) {
    throw new Error('Unknown Firebase signing key ID.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const sigBuf = Buffer.from(sigB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!verifier.verify(pem, sigBuf)) {
    throw new Error('Invalid Firebase ID token signature.');
  }

  const expectedProjectId = options?.expectedProjectId ?? getFirebaseConfig().projectId;
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  if (payload.aud !== expectedProjectId) {
    throw new Error('Firebase token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    throw new Error('Firebase token issuer mismatch.');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw new Error('Invalid Firebase token subject.');
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    throw new Error('Firebase ID token has expired. Please refresh your session.');
  }
  if (
    typeof payload.iat === 'number' &&
    (!Number.isFinite(payload.iat) || payload.iat > nowSec + 300)
  ) {
    throw new Error('Firebase token issued in the future.');
  }

  return {
    uid: payload.sub,
    email: String(payload.email || ''),
    emailVerified: payload.email_verified === true,
    idToken,
    expiresAtMs: payload.exp * 1000,
    claims: payload,
  };
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseAuth> {
  const verified = await verifyFirebaseIdTokenWithClaims(idToken);
  return {
    uid: verified.uid,
    email: verified.email,
    emailVerified: verified.emailVerified,
    idToken: verified.idToken,
  };
}

export async function requireFirebaseAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required. Sign in with a verified RankPilot account.' });
      return;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      res.status(401).json({ error: 'Missing Bearer authentication token.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(token);
    if (!verified.emailVerified) {
      res.status(403).json({
        error: 'Email verification is required before using protected workspace APIs.',
      });
      return;
    }
    req.firebaseAuth = verified;
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Invalid or expired Firebase authentication token.',
    });
  }
}

// -----------------------------------------------------------------------------
// Firestore REST Helpers (runs strictly as the authenticated Firebase user!)
// -----------------------------------------------------------------------------

type FsValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { timestampValue: string }
  | { arrayValue: { values?: FsValue[] } }
  | { mapValue: { fields?: Record<string, FsValue> } };

export function toFsValue(val: unknown): FsValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { integerValue: '0' };
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFsValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FsValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFsValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFsValue(val: FsValue | undefined): unknown {
  if (!val) return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) return (val.arrayValue.values || []).map((v) => fromFsValue(v));
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = fromFsValue(v);
    }
    return out;
  }
  return undefined;
}

export function decodeFsDocument<T = Record<string, unknown>>(doc: {
  name: string;
  fields?: Record<string, FsValue>;
}): T & { id: string } {
  const id = doc.name.split('/').pop() || '';
  const out: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(doc.fields || {})) {
    out[k] = fromFsValue(v);
  }
  return out as T & { id: string };
}

function getFirestoreBase() {
  const cfg = getFirebaseConfig();
  return {
    cfg,
    rootUrl: `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents`,
    docPrefix: `projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents`,
  };
}

export class FirestoreRestError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'FirestoreRestError';
    this.status = status;
    this.code = code;
  }
}

function parseFirestoreErrorCode(resStatus: number, rawText: string): string | undefined {
  try {
    const parsed = JSON.parse(rawText) as { error?: { status?: string } };
    if (parsed?.error?.status && typeof parsed.error.status === 'string') {
      return parsed.error.status;
    }
  } catch {
    // ignore non-JSON body
  }
  if (resStatus === 409) return 'ALREADY_EXISTS';
  if (resStatus === 404) return 'NOT_FOUND';
  if (resStatus === 403) return 'PERMISSION_DENIED';
  return undefined;
}

export function isFirestoreConflictError(err: unknown): boolean {
  if (!(err instanceof FirestoreRestError)) return false;
  if (err.code === 'INVALID_CONCURRENCY_METADATA') return false;
  if (err.status === 409) return true;
  return (
    err.code === 'FAILED_PRECONDITION' ||
    err.code === 'ALREADY_EXISTS' ||
    err.code === 'ABORTED'
  );
}

export function isFirestoreConcurrencyMetadataError(err: unknown): boolean {
  return err instanceof FirestoreRestError && err.code === 'INVALID_CONCURRENCY_METADATA';
}

const FIRESTORE_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Validates a Firestore RFC 3339 timestamp string while preserving full sub-millisecond
 * (microsecond/nanosecond) precision on the original string.
 */
export function isValidFirestoreTimestamp(ts: unknown): ts is string {
  if (typeof ts !== 'string' || !ts || ts.trim() !== ts) return false;
  if (!FIRESTORE_TIMESTAMP_RE.test(ts)) return false;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return false;
  const [y, m, d] = ts.slice(0, 10).split('-').map(Number);
  const hh = Number(ts.slice(11, 13));
  const mm = Number(ts.slice(14, 16));
  const ss = Number(ts.slice(17, 19));
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return false;
  const utcCheck = new Date(Date.UTC(y, m - 1, d));
  return (
    utcCheck.getUTCFullYear() === y &&
    utcCheck.getUTCMonth() === m - 1 &&
    utcCheck.getUTCDate() === d
  );
}

export interface FsDocWithMeta<T = Record<string, unknown>> {
  data: T & { id: string };
  updateTime: string;
  createTime?: string;
}

export async function fsGetDocWithMeta<T = Record<string, unknown>>(
  idToken: string,
  collectionPath: string,
  docId: string,
  signal?: AbortSignal
): Promise<FsDocWithMeta<T> | null> {
  const { rootUrl } = getFirestoreBase();
  const res = await fetch(`${rootUrl}/${collectionPath}/${encodeURIComponent(docId)}`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text();
    throw new FirestoreRestError(
      `Firestore read failed (${res.status}): ${text.slice(0, 300)}`,
      res.status,
      parseFirestoreErrorCode(res.status, text)
    );
  }
  const raw = (await res.json()) as {
    name: string;
    fields?: Record<string, FsValue>;
    updateTime?: string;
    createTime?: string;
  };
  return {
    data: decodeFsDocument<T>(raw),
    updateTime: typeof raw.updateTime === 'string' ? raw.updateTime : '',
    createTime: typeof raw.createTime === 'string' ? raw.createTime : undefined,
  };
}

export async function fsGetDoc<T = Record<string, unknown>>(
  idToken: string,
  collectionPath: string,
  docId: string,
  signal?: AbortSignal
): Promise<(T & { id: string }) | null> {
  const result = await fsGetDocWithMeta<T>(idToken, collectionPath, docId, signal);
  return result ? result.data : null;
}

export async function fsCreateDoc(
  idToken: string,
  collectionPath: string,
  docId: string,
  fieldsObj: Record<string, unknown>,
  serverTimeFields: Array<'createdAt' | 'updatedAt'> = ['createdAt']
): Promise<void> {
  const { rootUrl, docPrefix } = getFirestoreBase();
  const fields: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(fieldsObj)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }
  const res = await fetch(`${rootUrl}:commit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: `${docPrefix}/${collectionPath}/${docId}`,
            fields,
          },
          currentDocument: { exists: false },
          updateTransforms: serverTimeFields.map((fieldPath) => ({
            fieldPath,
            setToServerValue: 'REQUEST_TIME',
          })),
        },
      ],
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new FirestoreRestError(
      `Firestore create failed (${res.status}): ${text.slice(0, 350)}`,
      res.status,
      parseFirestoreErrorCode(res.status, text)
    );
  }
}

export interface FsUpdateOptions {
  setUpdatedAt?: boolean;
  expectedUpdateTime?: string;
  requireUpdateTime?: boolean;
}

export async function fsUpdateDoc(
  idToken: string,
  collectionPath: string,
  docId: string,
  fieldsObj: Record<string, unknown>,
  setUpdatedAtOrOptions: boolean | FsUpdateOptions = true
): Promise<void> {
  const isOptionsObj =
    typeof setUpdatedAtOrOptions === 'object' && setUpdatedAtOrOptions !== null;
  const setUpdatedAt = isOptionsObj
    ? setUpdatedAtOrOptions.setUpdatedAt ?? true
    : setUpdatedAtOrOptions;
  const requireUpdateTime = isOptionsObj && setUpdatedAtOrOptions.requireUpdateTime === true;
  const hasExpectedProp =
    isOptionsObj && Object.prototype.hasOwnProperty.call(setUpdatedAtOrOptions, 'expectedUpdateTime');
  const rawExpectedUpdateTime = isOptionsObj ? setUpdatedAtOrOptions.expectedUpdateTime : undefined;

  let validatedUpdateTime: string | undefined;
  if (requireUpdateTime || (hasExpectedProp && rawExpectedUpdateTime !== undefined)) {
    if (!isValidFirestoreTimestamp(rawExpectedUpdateTime)) {
      throw new FirestoreRestError(
        'Valid Firestore updateTime concurrency metadata is required for this update.',
        409,
        'INVALID_CONCURRENCY_METADATA'
      );
    }
    validatedUpdateTime = rawExpectedUpdateTime;
  } else if (hasExpectedProp && requireUpdateTime) {
    throw new FirestoreRestError(
      'Valid Firestore updateTime concurrency metadata is required for this update.',
      409,
      'INVALID_CONCURRENCY_METADATA'
    );
  }

  const { rootUrl, docPrefix } = getFirestoreBase();
  const fields: Record<string, FsValue> = {};
  const fieldPaths: string[] = [];
  for (const [k, v] of Object.entries(fieldsObj)) {
    if (v !== undefined) {
      fields[k] = toFsValue(v);
      fieldPaths.push(k);
    }
  }
  if (setUpdatedAt && !fieldPaths.includes('updatedAt')) {
    fieldPaths.push('updatedAt');
  }

  const write: Record<string, unknown> = {
    update: {
      name: `${docPrefix}/${collectionPath}/${docId}`,
      fields,
    },
    updateMask: { fieldPaths },
    currentDocument: validatedUpdateTime ? { updateTime: validatedUpdateTime } : { exists: true },
  };
  if (setUpdatedAt) {
    write.updateTransforms = [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }];
  }

  const res = await fetch(`${rootUrl}:commit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ writes: [write] }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new FirestoreRestError(
      `Firestore update failed (${res.status}): ${text.slice(0, 350)}`,
      res.status,
      parseFirestoreErrorCode(res.status, text)
    );
  }
}

export async function fsDeleteDoc(
  idToken: string,
  collectionPath: string,
  docId: string,
  options?: { expectedUpdateTime?: string; requireUpdateTime?: boolean }
): Promise<void> {
  const { rootUrl } = getFirestoreBase();
  const requireUpdateTime = options?.requireUpdateTime === true;
  const hasExpectedProp =
    Boolean(options) && Object.prototype.hasOwnProperty.call(options, 'expectedUpdateTime');

  let validatedUpdateTime: string | undefined;
  if (requireUpdateTime || (hasExpectedProp && options?.expectedUpdateTime !== undefined)) {
    if (!isValidFirestoreTimestamp(options?.expectedUpdateTime)) {
      throw new FirestoreRestError(
        'Valid Firestore updateTime concurrency metadata is required for this deletion.',
        409,
        'INVALID_CONCURRENCY_METADATA'
      );
    }
    validatedUpdateTime = options.expectedUpdateTime;
  }

  const qs = validatedUpdateTime
    ? `?currentDocument.updateTime=${encodeURIComponent(validatedUpdateTime)}`
    : '';
  const res = await fetch(`${rootUrl}/${collectionPath}/${encodeURIComponent(docId)}${qs}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (res.status === 404 && !validatedUpdateTime && !requireUpdateTime) {
    return;
  }
  if (!res.ok) {
    const text = await res.text();
    throw new FirestoreRestError(
      `Firestore delete failed (${res.status}): ${text.slice(0, 300)}`,
      res.status,
      parseFirestoreErrorCode(res.status, text)
    );
  }
}

export async function fsQueryByOwner<T = Record<string, unknown>>(
  idToken: string,
  collectionPath: string,
  ownerUid: string,
  limit = 100,
  signal?: AbortSignal
): Promise<Array<T & { id: string }>> {
  const { rootUrl } = getFirestoreBase();
  const res = await fetch(`${rootUrl}:runQuery`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    signal,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collectionPath }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerId' },
            op: 'EQUAL',
            value: { stringValue: ownerUid },
          },
        },
        limit,
      },
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new FirestoreRestError(`Firestore query failed (${res.status}): ${text.slice(0, 300)}`, res.status);
  }
  const rows = (await res.json()) as Array<{
    document?: { name: string; fields?: Record<string, FsValue> };
  }>;
  return rows
    .filter((row): row is { document: { name: string; fields?: Record<string, FsValue> } } =>
      Boolean(row.document)
    )
    .map((row) => decodeFsDocument<T>(row.document));
}

/**
 * Paginated owner-scoped query using only the automatic single-field index
 * (`ownerId ASC, __name__ ASC`) so no composite Firestore index is required,
 * while retrieving beyond the legacy 100-document cap.
 */
export async function fsQueryByOwnerPaginated<T = Record<string, unknown>>(
  idToken: string,
  collectionPath: string,
  ownerUid: string,
  options?: { pageSize?: number; maxPages?: number; signal?: AbortSignal }
): Promise<Array<T & { id: string }>> {
  const { rootUrl } = getFirestoreBase();
  const pageSize = Math.max(1, Math.min(500, options?.pageSize ?? 200));
  const maxPages = Math.max(1, Math.min(20, options?.maxPages ?? 10));
  const results: Array<T & { id: string }> = [];
  const seenNames = new Set<string>();
  let cursorDocName: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    if (options?.signal?.aborted) {
      throw options.signal.reason || new DOMException('Aborted', 'AbortError');
    }
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: collectionPath }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'ownerId' },
          op: 'EQUAL',
          value: { stringValue: ownerUid },
        },
      },
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: pageSize,
    };
    if (cursorDocName) {
      structuredQuery.startAt = {
        values: [{ referenceValue: cursorDocName }],
        before: false,
      };
    }

    const res = await fetch(`${rootUrl}:runQuery`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      signal: options?.signal,
      body: JSON.stringify({ structuredQuery }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new FirestoreRestError(`Firestore query failed (${res.status}): ${text.slice(0, 300)}`, res.status);
    }

    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FsValue> };
    }>;
    const docs = rows
      .filter((row): row is { document: { name: string; fields?: Record<string, FsValue> } } =>
        Boolean(row.document)
      )
      .map((row) => row.document);

    let addedThisPage = 0;
    for (const doc of docs) {
      if (!seenNames.has(doc.name)) {
        seenNames.add(doc.name);
        results.push(decodeFsDocument<T>(doc));
        addedThisPage++;
      }
    }

    if (docs.length < pageSize || addedThisPage === 0) {
      break;
    }
    const lastDocName = docs[docs.length - 1]?.name;
    if (!lastDocName || lastDocName === cursorDocName) {
      break;
    }
    cursorDocName = lastDocName;
  }

  return results;
}

export async function fsWriteSyncLog(
  auth: VerifiedFirebaseAuth,
  input: {
    websiteId: string;
    channel:
      | 'wordpress'
      | 'woocommerce'
      | 'gsc'
      | 'ga4'
      | 'rank_tracker'
      | 'crawler'
      | 'pagespeed'
      | 'competitors'
      | 'backlinks'
      | 'recommendations';
    action: string;
    status: 'success' | 'error' | 'warning';
    detail: string;
  }
) {
  const logId = `log_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await fsCreateDoc(
    auth.idToken,
    'syncLogs',
    logId,
    {
      ownerId: auth.uid,
      websiteId: input.websiteId,
      channel: input.channel,
      action: input.action.slice(0, 120),
      status: input.status,
      detail: input.detail.slice(0, 1000),
    },
    ['createdAt']
  ).catch((err) => {
    console.warn('Non-fatal sync log write error:', err instanceof Error ? err.message : err);
  });
}

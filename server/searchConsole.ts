import crypto from 'node:crypto';
import type express from 'express';
import { RESPONSE_LIMITS, readResponseTextWithLimit } from './safeHtml.ts';
import {
  FirestoreRestError,
  fsCreateDoc,
  fsGetDoc,
  fsGetDocWithMeta,
  fsQueryByOwnerPaginated,
  fsUpdateDoc,
  fsWriteSyncLog,
  isFirestoreConcurrencyMetadataError,
  isFirestoreConflictError,
  isValidFirestoreTimestamp,
} from './firebaseAuth.ts';
import {
  GSC_DEFAULT_DELAY_NOTE,
  computeGscPositionBuckets,
  computeWeightedGscMetrics,
  detectGscOpportunities,
  evaluateGscPerformanceAlerts,
  normalizeGscThresholds,
} from '../src/lib/searchConsole.ts';
import type {
  AnalyticsSnapshot,
  GscAlertStatus,
  GscDailyMetricPoint,
  GscDatePreset,
  GscDimensionFilters,
  GscHistoricalSnapshot,
  GscOpportunityThresholds,
  GscPagePerformanceRow,
  GscPerformanceAlert,
  GscPropertyMapping,
  GscQueryMonitorRow,
  GscQueryPagePair,
  GscQueryStatusTag,
  GscSearchType,
  Website,
} from '../src/types/index.ts';

export interface SearchConsoleDeps {
  fetchFn?: typeof fetch;
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsQueryByOwnerPaginated?: typeof fsQueryByOwnerPaginated;
  fsWriteSyncLog?: typeof fsWriteSyncLog;
  syncCooldownMs?: number;
  endpointDeadlineMs?: number;
  perRequestTimeoutMs?: number;
  maxRetryAttempts?: number;
}

interface GscRawRow {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
}

const DEFAULT_SYNC_COOLDOWN_MS = 120_000;
const DEFAULT_ENDPOINT_DEADLINE_MS = 25_000;
const DEFAULT_PER_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRY_ATTEMPTS = 2;
const VALID_SEARCH_TYPES = new Set<GscSearchType>(['web', 'image', 'video', 'news']);
const VALID_DATE_PRESETS = new Set<GscDatePreset>(['7d', '28d', '90d', 'custom']);
const VALID_ALERT_STATUSES = new Set<GscAlertStatus>([
  'unread',
  'read',
  'acknowledged',
  'dismissed',
  'resolved',
]);

// Single-flight mutex map per owner+website to serialize concurrent sync requests
const syncLocks = new Map<string, Promise<unknown>>();
async function withGscSyncLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = syncLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => gate);
  syncLocks.set(key, chained);
  try {
    await prev.catch(() => undefined);
    return await fn();
  } finally {
    release();
    if (syncLocks.get(key) === chained) {
      syncLocks.delete(key);
    }
  }
}

function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function makeMappingDocId(websiteId: string): string {
  return `gscmap_${websiteId.slice(0, 120)}`;
}

function makeSnapshotDocId(): string {
  return `gschist_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
}

function makeDeterministicCooldownSnapshotDocId(params: {
  websiteId: string;
  propertyUrl: string;
  searchType: GscSearchType;
  datePreset: GscDatePreset;
  dateRangeStart: string;
  dateRangeEnd: string;
  includeYoy: boolean;
  filters: GscDimensionFilters;
  cooldownBucket: number;
}): string {
  const hash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        params.websiteId,
        params.propertyUrl,
        params.searchType,
        params.datePreset,
        params.dateRangeStart,
        params.dateRangeEnd,
        params.includeYoy,
        params.filters.country,
        params.filters.device,
        params.filters.queryContains,
        params.filters.pageContains,
        params.cooldownBucket,
      ])
    )
    .digest('hex')
    .slice(0, 32);
  return `gschist_${hash}`;
}

function makeDeterministicAlertDocId(dedupKey: string): string {
  const hash = crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 32);
  return `gscalert_${hash}`;
}

function isoDateUtcDaysAgo(days: number, fromDate?: Date): string {
  const d = fromDate ? new Date(fromDate.getTime()) : new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function parseIsoDateStrict(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return trimmed;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function diffDaysInclusive(startIso: string, endIso: string): number {
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${endIso}T00:00:00Z`);
  return Math.floor((endMs - startMs) / 86_400_000) + 1;
}

function getTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (val instanceof Date) return val.getTime();
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  return 0;
}

function validateGscPropertyUrl(raw: unknown): { ok: true; propertyUrl: string; propertyType: 'domain' | 'url_prefix' } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Search Console propertyUrl is required.' };
  }
  const trimmed = raw.trim().slice(0, 500);
  if (trimmed.length < 4) {
    return { ok: false, error: 'Search Console propertyUrl is too short.' };
  }
  if (trimmed.startsWith('sc-domain:')) {
    const domainPart = trimmed.slice('sc-domain:'.length).trim();
    if (!domainPart || !/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(domainPart)) {
      return { ok: false, error: 'Invalid sc-domain property format.' };
    }
    return { ok: true, propertyUrl: `sc-domain:${domainPart.toLowerCase()}`, propertyType: 'domain' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Search Console propertyUrl must use http://, https://, or sc-domain:.' };
    }
    return { ok: true, propertyUrl: trimmed, propertyType: 'url_prefix' };
  } catch {
    return { ok: false, error: 'Invalid Search Console propertyUrl format.' };
  }
}

function normalizeFilters(raw: unknown): GscDimensionFilters {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const country = typeof obj.country === 'string' ? obj.country.trim().toUpperCase().slice(0, 12) : '';
  const rawDevice = typeof obj.device === 'string' ? obj.device.trim().toUpperCase().slice(0, 16) : '';
  const device = rawDevice === 'DESKTOP' || rawDevice === 'MOBILE' || rawDevice === 'TABLET' ? rawDevice : '';
  const queryContains = typeof obj.queryContains === 'string' ? obj.queryContains.trim().slice(0, 140) : '';
  const pageContains = typeof obj.pageContains === 'string' ? obj.pageContains.trim().slice(0, 240) : '';
  return { country, device, queryContains, pageContains };
}

function buildGscDimensionFilterGroups(filters: GscDimensionFilters): Array<Record<string, unknown>> {
  const expressions: Array<{ dimension: string; operator: string; expression: string }> = [];
  if (filters.country) {
    expressions.push({ dimension: 'country', operator: 'equals', expression: filters.country });
  }
  if (filters.device) {
    expressions.push({ dimension: 'device', operator: 'equals', expression: filters.device });
  }
  if (filters.queryContains) {
    expressions.push({ dimension: 'query', operator: 'contains', expression: filters.queryContains });
  }
  if (filters.pageContains) {
    expressions.push({ dimension: 'page', operator: 'contains', expression: filters.pageContains });
  }
  return expressions.length > 0 ? [{ groupType: 'and', filters: expressions }] : [];
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  return (
    rec.status === 403 ||
    rec.statusCode === 403 ||
    rec.code === 'PERMISSION_DENIED' ||
    (typeof rec.message === 'string' && /permission[-_ ]denied|insufficient permissions/i.test(rec.message))
  );
}

function createHttpError(message: string, status: number, code?: string): Error & { status: number; code?: string } {
  return Object.assign(new Error(message), { status, code });
}

function resolveDateWindows(input: {
  datePreset?: unknown;
  startDate?: unknown;
  endDate?: unknown;
}):
  | {
      ok: true;
      datePreset: GscDatePreset;
      dateRangeStart: string;
      dateRangeEnd: string;
      prevRangeStart: string;
      prevRangeEnd: string;
      yoyRangeStart: string;
      yoyRangeEnd: string;
    }
  | { ok: false; error: string } {
  const rawPreset = typeof input.datePreset === 'string' ? input.datePreset : '28d';
  const datePreset: GscDatePreset = VALID_DATE_PRESETS.has(rawPreset as GscDatePreset)
    ? (rawPreset as GscDatePreset)
    : '28d';

  let dateRangeStart: string;
  let dateRangeEnd: string;

  if (datePreset === 'custom') {
    const s = parseIsoDateStrict(input.startDate);
    const e = parseIsoDateStrict(input.endDate);
    if (!s || !e) {
      return { ok: false, error: 'Custom date range requires valid YYYY-MM-DD startDate and endDate.' };
    }
    if (s > e) {
      return { ok: false, error: 'Custom startDate must be on or before endDate.' };
    }
    const maxAllowedEnd = isoDateUtcDaysAgo(0);
    if (e > maxAllowedEnd) {
      return { ok: false, error: 'Custom endDate cannot be in the future.' };
    }
    const span = diffDaysInclusive(s, e);
    if (span < 1 || span > 90) {
      return { ok: false, error: 'Custom date range must cover between 1 and 90 days.' };
    }
    dateRangeStart = s;
    dateRangeEnd = e;
  } else {
    const days = datePreset === '7d' ? 7 : datePreset === '90d' ? 90 : 28;
    dateRangeEnd = isoDateUtcDaysAgo(2);
    dateRangeStart = isoDateUtcDaysAgo(2 + days - 1);
  }

  const spanDays = diffDaysInclusive(dateRangeStart, dateRangeEnd);
  const prevRangeEnd = shiftIsoDate(dateRangeStart, -1);
  const prevRangeStart = shiftIsoDate(prevRangeEnd, -(spanDays - 1));
  const yoyRangeStart = shiftIsoDate(dateRangeStart, -365);
  const yoyRangeEnd = shiftIsoDate(dateRangeEnd, -365);

  return {
    ok: true,
    datePreset,
    dateRangeStart,
    dateRangeEnd,
    prevRangeStart,
    prevRangeEnd,
    yoyRangeStart,
    yoyRangeEnd,
  };
}

function getAlertPriority(severity: GscPerformanceAlert['severity']): number {
  switch (severity) {
    case 'Critical':
      return 5;
    case 'High':
      return 4;
    case 'Medium':
      return 3;
    case 'Low':
      return 2;
    default:
      return 1;
  }
}

function sortSnapshotsDesc(items: GscHistoricalSnapshot[]): GscHistoricalSnapshot[] {
  return [...items].sort(
    (a, b) =>
      getTimestampMs(b.syncedAt || b.createdAt) - getTimestampMs(a.syncedAt || a.createdAt)
  );
}

function sortAlertsDesc(items: GscPerformanceAlert[]): GscPerformanceAlert[] {
  return [...items].sort(
    (a, b) =>
      getTimestampMs(b.detectedAt || b.updatedAt || b.createdAt) -
      getTimestampMs(a.detectedAt || a.updatedAt || a.createdAt)
  );
}

export function registerSearchConsoleRoutes(
  app: express.Express,
  options: {
    requireFirebaseAuth: express.RequestHandler;
    aiLimiter: express.RequestHandler;
    deps?: SearchConsoleDeps;
  }
): void {
  const { requireFirebaseAuth, aiLimiter, deps = {} } = options;
  const fetchFn = deps.fetchFn ?? fetch;
  const getDocFn = deps.fsGetDoc ?? fsGetDoc;
  const getDocWithMetaFn = deps.fsGetDocWithMeta ?? fsGetDocWithMeta;
  const createDocFn = deps.fsCreateDoc ?? fsCreateDoc;
  const updateDocFn = deps.fsUpdateDoc ?? fsUpdateDoc;
  const queryOwnerPaginatedFn = deps.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated;
  const writeSyncLogFn = deps.fsWriteSyncLog ?? fsWriteSyncLog;
  const syncCooldownMs = deps.syncCooldownMs ?? DEFAULT_SYNC_COOLDOWN_MS;
  const endpointDeadlineMs = deps.endpointDeadlineMs ?? DEFAULT_ENDPOINT_DEADLINE_MS;
  const perRequestTimeoutMs = deps.perRequestTimeoutMs ?? DEFAULT_PER_REQUEST_TIMEOUT_MS;
  const maxRetryAttempts = deps.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS;

  const verifyWebsiteOwner = async (idToken: string, uid: string, websiteId: string) => {
    const site = await getDocFn<Website>(idToken, 'websites', websiteId);
    if (!site) {
      throw createHttpError('Website not found.', 404, 'WEBSITE_NOT_FOUND');
    }
    if (site.ownerId !== uid) {
      throw createHttpError('You do not have permission to access Search Console data for this website.', 403, 'FORBIDDEN');
    }
    return site;
  };

  const queryGscWithRetry = async (params: {
    endpoint: string;
    gscToken: string;
    body: Record<string, unknown>;
    deadlineAt: number;
  }): Promise<GscRawRow[]> => {
    const { endpoint, gscToken, body, deadlineAt } = params;
    let attempt = 0;

    while (true) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 150) {
        throw createHttpError('Search Console request exceeded sync deadline.', 504, 'SYNC_DEADLINE_EXCEEDED');
      }
      const reqTimeout = Math.min(perRequestTimeoutMs, remaining);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('GSC request timed out.')), reqTimeout);

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gscToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        const text = await readResponseTextWithLimit(res, {
          maxBytes: RESPONSE_LIMITS.externalJson,
          signal: controller.signal,
          label: 'Google Search Console API response',
        });
        let parsed: { rows?: GscRawRow[]; error?: { message?: string } } = {};
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          parsed = {};
        }

        if (res.ok) {
          return Array.isArray(parsed.rows) ? parsed.rows : [];
        }

        const errMessage = parsed?.error?.message || `Google Search Console API returned HTTP ${res.status}.`;
        const retryable = res.status === 429 || res.status === 503 || res.status === 502;
        if (retryable && attempt < maxRetryAttempts) {
          attempt += 1;
          const backoffMs = Math.min(1200, 200 * 2 ** (attempt - 1));
          if (Date.now() + backoffMs < deadlineAt - 100) {
            await new Promise((r) => setTimeout(r, backoffMs));
            continue;
          }
        }
        throw createHttpError(errMessage, res.status, res.status === 429 ? 'GSC_RATE_LIMITED' : 'GSC_API_ERROR');
      } catch (err) {
        if (err && typeof err === 'object' && 'status' in err) {
          throw err;
        }
        if (attempt < maxRetryAttempts && Date.now() + 250 < deadlineAt - 100) {
          attempt += 1;
          await new Promise((r) => setTimeout(r, 200 * attempt));
          continue;
        }
        throw createHttpError(
          err instanceof Error ? err.message : 'Google Search Console network request failed.',
          502,
          'GSC_NETWORK_ERROR'
        );
      } finally {
        clearTimeout(timer);
      }
    }
  };

  const upsertPropertyMapping = async (params: {
    idToken: string;
    uid: string;
    websiteId: string;
    propertyUrl: string;
    propertyType: 'domain' | 'url_prefix';
    permissionLevel?: string;
    defaultSearchType?: GscSearchType;
    syncStatus: GscPropertyMapping['syncStatus'];
    lastSyncedAt: string;
    lastSyncStartDate: string;
    lastSyncEndDate: string;
    lastError: string;
    expectedRevision?: number;
    expectedUpdateTime?: string;
    syncStartedAtMs?: number;
  }): Promise<GscPropertyMapping> => {
    const mapId = makeMappingDocId(params.websiteId);
    const hasExplicitOcc =
      params.expectedRevision !== undefined || params.expectedUpdateTime !== undefined;
    const maxAttempts = hasExplicitOcc ? 1 : 3;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const existingMeta = await getDocWithMetaFn<GscPropertyMapping>(
        params.idToken,
        'gscPropertyMappings',
        mapId
      );

      if (existingMeta) {
        if (existingMeta.data.ownerId !== params.uid) {
          throw createHttpError('You do not have permission to update this property mapping.', 403, 'FORBIDDEN');
        }
        if (
          params.expectedRevision !== undefined &&
          existingMeta.data.revision !== params.expectedRevision
        ) {
          throw createHttpError(
            'Search Console property mapping was modified elsewhere. Refresh and retry.',
            409,
            'CONFLICT'
          );
        }
        if (
          params.expectedUpdateTime !== undefined &&
          params.expectedUpdateTime !== existingMeta.updateTime
        ) {
          throw createHttpError(
            'Search Console property mapping update timestamp mismatch. Refresh and retry.',
            409,
            'CONFLICT'
          );
        }

        // Prevent an older or failed sync from overwriting newer successful sync state
        const existingSyncedMs = getTimestampMs(existingMeta.data.lastSyncedAt);
        const incomingSyncedMs = getTimestampMs(params.lastSyncedAt);
        if (
          !hasExplicitOcc &&
          existingSyncedMs > 0 &&
          (existingMeta.data.syncStatus === 'synced' || existingMeta.data.syncStatus === 'partial')
        ) {
          if (
            params.syncStatus === 'error' &&
            (params.syncStartedAtMs === undefined || existingSyncedMs >= params.syncStartedAtMs)
          ) {
            return { ...existingMeta.data, id: mapId };
          }
          if (
            (params.syncStatus === 'synced' || params.syncStatus === 'partial') &&
            ((params.syncStartedAtMs !== undefined && params.syncStartedAtMs < existingSyncedMs) ||
              (incomingSyncedMs > 0 && incomingSyncedMs < existingSyncedMs))
          ) {
            return { ...existingMeta.data, id: mapId };
          }
        }

        const nextRevision = (Number(existingMeta.data.revision) || 1) + 1;
        const updates = {
          propertyUrl: params.propertyUrl.slice(0, 500),
          propertyType: params.propertyType,
          permissionLevel: (params.permissionLevel ?? existingMeta.data.permissionLevel ?? '').slice(0, 64),
          defaultSearchType: params.defaultSearchType ?? existingMeta.data.defaultSearchType ?? 'web',
          syncStatus: params.syncStatus,
          lastSyncedAt: params.lastSyncedAt.slice(0, 64),
          lastSyncStartDate: params.lastSyncStartDate.slice(0, 32),
          lastSyncEndDate: params.lastSyncEndDate.slice(0, 32),
          lastError: params.lastError.slice(0, 500),
          revision: nextRevision,
        };
        try {
          await updateDocFn(
            params.idToken,
            'gscPropertyMappings',
            mapId,
            updates,
            {
              setUpdatedAt: true,
              ...(existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
                ? { expectedUpdateTime: existingMeta.updateTime }
                : {}),
            }
          );
          return {
            ...existingMeta.data,
            ...updates,
            id: mapId,
          };
        } catch (err) {
          if (!hasExplicitOcc && isFirestoreConflictError(err) && attempt + 1 < maxAttempts) {
            continue;
          }
          throw err;
        }
      }

      const createdPayload: Omit<GscPropertyMapping, 'id' | 'createdAt' | 'updatedAt'> = {
        ownerId: params.uid,
        websiteId: params.websiteId,
        propertyUrl: params.propertyUrl.slice(0, 500),
        propertyType: params.propertyType,
        permissionLevel: (params.permissionLevel || '').slice(0, 64),
        defaultSearchType: params.defaultSearchType ?? 'web',
        syncStatus: params.syncStatus,
        lastSyncedAt: params.lastSyncedAt.slice(0, 64),
        lastSyncStartDate: params.lastSyncStartDate.slice(0, 32),
        lastSyncEndDate: params.lastSyncEndDate.slice(0, 32),
        lastError: params.lastError.slice(0, 500),
        revision: 1,
      };
      try {
        await createDocFn(params.idToken, 'gscPropertyMappings', mapId, createdPayload, [
          'createdAt',
          'updatedAt',
        ]);
        return {
          id: mapId,
          ...createdPayload,
        };
      } catch (err) {
        if (!hasExplicitOcc && isFirestoreConflictError(err) && attempt + 1 < maxAttempts) {
          continue;
        }
        throw err;
      }
    }

    throw createHttpError(
      'Search Console property mapping changed concurrently. Refresh and retry.',
      409,
      'CONFLICT'
    );
  };

  // -------------------------------------------------------------------------
  // GET /api/gsc/mappings
  // -------------------------------------------------------------------------
  app.get('/api/gsc/mappings', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const websiteId = typeof req.query.websiteId === 'string' ? req.query.websiteId.trim() : '';
      if (websiteId && !isValidDocId(websiteId)) {
        res.status(400).json({ error: 'Invalid websiteId filter.' });
        return;
      }
      if (websiteId) {
        await verifyWebsiteOwner(auth.idToken, auth.uid, websiteId);
      }

      const rows = await queryOwnerPaginatedFn<GscPropertyMapping>(
        auth.idToken,
        'gscPropertyMappings',
        auth.uid,
        { pageSize: 50, maxPages: 2 }
      );
      const filtered = websiteId ? rows.filter((r) => r.websiteId === websiteId) : rows;
      res.json({ mappings: filtered });
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        res.status(403).json({
          error: 'Search Console mapping storage is not accessible under current Firestore rules.',
          code: 'FIRESTORE_PERMISSION_DENIED',
        });
        return;
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to fetch Search Console mappings.',
      });
    }
  });

  // -------------------------------------------------------------------------
  // PUT /api/gsc/mappings
  // -------------------------------------------------------------------------
  app.put('/api/gsc/mappings', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const body = req.body as {
        websiteId?: string;
        propertyUrl?: string;
        permissionLevel?: string;
        defaultSearchType?: string;
        expectedRevision?: number;
        expectedUpdateTime?: string;
      };

      if (!isValidDocId(body?.websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }
      const propCheck = validateGscPropertyUrl(body?.propertyUrl);
      if (!propCheck.ok) {
        res.status(400).json({ error: propCheck.error });
        return;
      }
      if (
        body.expectedUpdateTime !== undefined &&
        !isValidFirestoreTimestamp(body.expectedUpdateTime)
      ) {
        res.status(400).json({ error: 'Invalid expectedUpdateTime timestamp.' });
        return;
      }

      await verifyWebsiteOwner(auth.idToken, auth.uid, body.websiteId);

      const defaultSearchType: GscSearchType = VALID_SEARCH_TYPES.has(
        body.defaultSearchType as GscSearchType
      )
        ? (body.defaultSearchType as GscSearchType)
        : 'web';

      let resolvedPermissionLevel =
        typeof body.permissionLevel === 'string' ? body.permissionLevel.trim().slice(0, 64) : '';

      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      if (gscToken && !resolvedPermissionLevel) {
        try {
          const sitesRes = await fetchFn('https://www.googleapis.com/webmasters/v3/sites', {
            headers: { Authorization: `Bearer ${gscToken}` },
          });
          if (sitesRes.ok) {
            const sitesJson = (await sitesRes.json()) as {
              siteEntry?: Array<{ siteUrl?: string; permissionLevel?: string }>;
            };
            const match = (sitesJson.siteEntry || []).find(
              (s) => s.siteUrl?.toLowerCase() === propCheck.propertyUrl.toLowerCase()
            );
            if (match?.permissionLevel) {
              resolvedPermissionLevel = match.permissionLevel.slice(0, 64);
            }
          }
        } catch {
          // Non-fatal: still allow binding when user explicitly provides property URL
        }
      }

      const mapId = makeMappingDocId(body.websiteId);
      const existingMeta = await getDocWithMetaFn<GscPropertyMapping>(
        auth.idToken,
        'gscPropertyMappings',
        mapId
      );

      const mapping = await upsertPropertyMapping({
        idToken: auth.idToken,
        uid: auth.uid,
        websiteId: body.websiteId,
        propertyUrl: propCheck.propertyUrl,
        propertyType: propCheck.propertyType,
        permissionLevel: resolvedPermissionLevel || existingMeta?.data.permissionLevel || '',
        defaultSearchType,
        syncStatus: existingMeta?.data.syncStatus ?? 'idle',
        lastSyncedAt: existingMeta?.data.lastSyncedAt ?? '',
        lastSyncStartDate: existingMeta?.data.lastSyncStartDate ?? '',
        lastSyncEndDate: existingMeta?.data.lastSyncEndDate ?? '',
        lastError: '',
        expectedRevision:
          typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        expectedUpdateTime: body.expectedUpdateTime,
      });

      res.json({ mapping });
    } catch (err) {
      if (isFirestoreConcurrencyMetadataError(err)) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (isFirestoreConflictError(err)) {
        res.status(409).json({ error: 'Search Console property mapping changed concurrently. Refresh and retry.' });
        return;
      }
      if (isPermissionDeniedError(err)) {
        res.status(403).json({
          error: 'Search Console mapping storage is unavailable under current Firestore rules.',
          code: 'FIRESTORE_PERMISSION_DENIED',
        });
        return;
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to save Search Console property mapping.',
      });
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/gsc/sync
  // -------------------------------------------------------------------------
  app.post('/api/gsc/sync', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gscToken) {
        res.status(401).json({ error: 'Connect Google Search Console OAuth first.' });
        return;
      }

      const body = req.body as {
        websiteId?: string;
        propertyUrl?: string;
        permissionLevel?: string;
        datePreset?: GscDatePreset;
        startDate?: string;
        endDate?: string;
        searchType?: GscSearchType;
        includeYoy?: boolean;
        filters?: Partial<GscDimensionFilters>;
        forceRefresh?: boolean;
      };

      if (!isValidDocId(body?.websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }

      const website = await verifyWebsiteOwner(auth.idToken, auth.uid, body.websiteId);

      const windowRes = resolveDateWindows({
        datePreset: body.datePreset,
        startDate: body.startDate,
        endDate: body.endDate,
      });
      if (!windowRes.ok) {
        res.status(400).json({ error: windowRes.error });
        return;
      }

      const searchType: GscSearchType = VALID_SEARCH_TYPES.has(body.searchType as GscSearchType)
        ? (body.searchType as GscSearchType)
        : 'web';
      const filters = normalizeFilters(body.filters);
      const includeYoy = Boolean(body.includeYoy);
      const forceRefresh = Boolean(body.forceRefresh);

      const lockKey = `${auth.uid}:${body.websiteId}`;
      const result = await withGscSyncLock(lockKey, async () => {
        const syncStartedAtMs = Date.now();
        const deadlineAt = syncStartedAtMs + endpointDeadlineMs;
        const mapId = makeMappingDocId(website.id);

        let existingMapping: GscPropertyMapping | null = null;
        try {
          existingMapping = await getDocFn<GscPropertyMapping>(
            auth.idToken,
            'gscPropertyMappings',
            mapId
          );
        } catch (err) {
          if (!isPermissionDeniedError(err)) throw err;
        }

        const candidatePropertyUrl =
          typeof body.propertyUrl === 'string' && body.propertyUrl.trim()
            ? body.propertyUrl.trim()
            : existingMapping?.propertyUrl || '';

        const propCheck = validateGscPropertyUrl(candidatePropertyUrl);
        if (!propCheck.ok) {
          throw createHttpError(
            'Select and link a verified Google Search Console property before syncing.',
            400,
            'MISSING_PROPERTY'
          );
        }

        // Load existing snapshots & alerts safely (bounded)
        let existingSnapshots: GscHistoricalSnapshot[] = [];
        let existingAlerts: GscPerformanceAlert[] = [];
        try {
          const allSnaps = await queryOwnerPaginatedFn<GscHistoricalSnapshot>(
            auth.idToken,
            'gscHistoricalSnapshots',
            auth.uid,
            { pageSize: 50, maxPages: 2 }
          );
          existingSnapshots = sortSnapshotsDesc(
            allSnaps.filter((s) => s.websiteId === website.id)
          );
        } catch (err) {
          if (!isPermissionDeniedError(err)) throw err;
          throw createHttpError(
            'Search Console monitoring storage is unavailable (Firestore permission denied). Deploy updated rules before syncing.',
            403,
            'FIRESTORE_PERMISSION_DENIED'
          );
        }

        try {
          const allAlerts = await queryOwnerPaginatedFn<GscPerformanceAlert>(
            auth.idToken,
            'gscPerformanceAlerts',
            auth.uid,
            { pageSize: 100, maxPages: 2 }
          );
          existingAlerts = sortAlertsDesc(allAlerts.filter((a) => a.websiteId === website.id));
        } catch (err) {
          if (!isPermissionDeniedError(err)) throw err;
        }

        // Deduplication / Cooldown cache check inside single-flight lock
        if (!forceRefresh) {
          const nowMs = Date.now();
          const matchingRecent = existingSnapshots.find((s) => {
            if (s.propertyUrl !== propCheck.propertyUrl) return false;
            if (s.searchType !== searchType) return false;
            if (s.datePreset !== windowRes.datePreset) return false;
            if (s.dateRangeStart !== windowRes.dateRangeStart || s.dateRangeEnd !== windowRes.dateRangeEnd) {
              return false;
            }
            if (includeYoy && s.yoyClicks === null && s.yoyImpressions === null) {
              return false;
            }
            const sFilters = normalizeFilters(s.filters);
            if (
              sFilters.country !== filters.country ||
              sFilters.device !== filters.device ||
              sFilters.queryContains !== filters.queryContains ||
              sFilters.pageContains !== filters.pageContains
            ) {
              return false;
            }
            const ageMs = nowMs - getTimestampMs(s.syncedAt || s.createdAt);
            return ageMs >= 0 && ageMs < syncCooldownMs;
          });

          if (matchingRecent) {
            return {
              cached: true,
              snapshot: matchingRecent,
              mapping: existingMapping,
              opportunities: detectGscOpportunities(matchingRecent),
              alerts: existingAlerts,
            };
          }
        }

        const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
          propCheck.propertyUrl
        )}/searchAnalytics/query`;
        const dimensionFilterGroups = buildGscDimensionFilterGroups(filters);
        const makeBody = (
          startDate: string,
          endDate: string,
          dimensions: string[],
          rowLimit: number
        ): Record<string, unknown> => ({
          startDate,
          endDate,
          dimensions,
          type: searchType,
          rowLimit,
          ...(dimensionFilterGroups.length > 0 ? { dimensionFilterGroups } : {}),
        });

        // 1. Core current period queries
        const coreResults = await Promise.allSettled([
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['date'], 95),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['query'], 100),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['page'], 100),
            deadlineAt,
          }),
        ]);

        const firstRejection = coreResults.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected'
        );
        if (
          coreResults.every((r) => r.status === 'rejected') ||
          coreResults[0].status === 'rejected'
        ) {
          const err = firstRejection?.reason;
          const msg = err instanceof Error ? err.message : 'Google Search Console sync failed.';
          const status = (err as { status?: number })?.status || 502;
          // Preserve existing valid snapshots; record error status on mapping & sync log
          try {
            await upsertPropertyMapping({
              idToken: auth.idToken,
              uid: auth.uid,
              websiteId: website.id,
              propertyUrl: propCheck.propertyUrl,
              propertyType: propCheck.propertyType,
              permissionLevel: body.permissionLevel || existingMapping?.permissionLevel || '',
              defaultSearchType: searchType,
              syncStatus: 'error',
              lastSyncedAt: existingMapping?.lastSyncedAt || '',
              lastSyncStartDate: existingMapping?.lastSyncStartDate || '',
              lastSyncEndDate: existingMapping?.lastSyncEndDate || '',
              lastError: msg,
              syncStartedAtMs,
            });
            await writeSyncLogFn(auth, {
              websiteId: website.id,
              channel: 'gsc',
              action: `Search Console Sync (${windowRes.datePreset}) Failed`,
              status: 'error',
              detail: msg,
            });
          } catch {
            // Non-blocking error status bookkeeping
          }
          throw createHttpError(msg, status, (err as { code?: string })?.code || 'GSC_SYNC_FAILED');
        }

        const partialWarnings: string[] = [];
        if (windowRes.datePreset === 'custom' && windowRes.dateRangeEnd > isoDateUtcDaysAgo(2)) {
          partialWarnings.push(
            'Custom end date extends into the last 48 hours; recent Google Search Console data may still be processing.'
          );
        }
        const dailyRows = coreResults[0].value;
        const queryRows =
          coreResults[1].status === 'fulfilled'
            ? coreResults[1].value
            : (partialWarnings.push('Query dimension breakdown failed during sync.'), []);
        const pageRows =
          coreResults[2].status === 'fulfilled'
            ? coreResults[2].value
            : (partialWarnings.push('Landing page dimension breakdown failed during sync.'), []);

        // 2. Secondary dimensions & historical comparison windows (degrade gracefully to partial)
        const secondarySettled = await Promise.allSettled([
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['country'], 40),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['device'], 10),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.dateRangeStart, windowRes.dateRangeEnd, ['query', 'page'], 120),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.prevRangeStart, windowRes.prevRangeEnd, ['date'], 95),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.prevRangeStart, windowRes.prevRangeEnd, ['query'], 100),
            deadlineAt,
          }),
          queryGscWithRetry({
            endpoint,
            gscToken,
            body: makeBody(windowRes.prevRangeStart, windowRes.prevRangeEnd, ['page'], 100),
            deadlineAt,
          }),
          includeYoy
            ? queryGscWithRetry({
                endpoint,
                gscToken,
                body: makeBody(windowRes.yoyRangeStart, windowRes.yoyRangeEnd, ['date'], 95),
                deadlineAt,
              })
            : Promise.resolve(null),
        ]);

        const countryRows =
          secondarySettled[0].status === 'fulfilled'
            ? (secondarySettled[0].value as GscRawRow[])
            : (partialWarnings.push('Country breakdown unavailable for this sync.'), []);
        const deviceRows =
          secondarySettled[1].status === 'fulfilled'
            ? (secondarySettled[1].value as GscRawRow[])
            : (partialWarnings.push('Device breakdown unavailable for this sync.'), []);
        const pairRows =
          secondarySettled[2].status === 'fulfilled'
            ? (secondarySettled[2].value as GscRawRow[])
            : (partialWarnings.push('Query+Page mapping unavailable (cannibalization check skipped).'), []);
        const prevDailyRows =
          secondarySettled[3].status === 'fulfilled'
            ? (secondarySettled[3].value as GscRawRow[])
            : (partialWarnings.push('Previous-period summary comparison unavailable.'), null);
        const prevQueryRows =
          secondarySettled[4].status === 'fulfilled'
            ? (secondarySettled[4].value as GscRawRow[])
            : (partialWarnings.push('Previous-period query movers unavailable.'), null);
        const prevPageRows =
          secondarySettled[5].status === 'fulfilled'
            ? (secondarySettled[5].value as GscRawRow[])
            : (partialWarnings.push('Previous-period page deltas unavailable.'), null);
        const yoyDailyRows =
          includeYoy && secondarySettled[6].status === 'fulfilled'
            ? (secondarySettled[6].value as GscRawRow[] | null)
            : includeYoy
            ? (partialWarnings.push('Year-over-year comparison unavailable.'), null)
            : null;

        // Weighted metrics (never average pre-averaged CTR or position)
        const curTotals = computeWeightedGscMetrics(
          dailyRows.length > 0 ? dailyRows : queryRows
        );
        const prevTotals =
          prevDailyRows !== null
            ? computeWeightedGscMetrics(prevDailyRows)
            : null;
        const yoyTotals =
          yoyDailyRows !== null
            ? computeWeightedGscMetrics(yoyDailyRows)
            : null;

        const dailySeries: GscDailyMetricPoint[] = dailyRows
          .slice(0, 120)
          .map((r) => {
            const clicks = Math.max(0, Math.trunc(r.clicks || 0));
            const impressions = Math.max(0, Math.trunc(r.impressions || 0));
            return {
              date: String(r.keys?.[0] || '').slice(0, 32),
              clicks,
              impressions,
              ctr:
                impressions > 0
                  ? Number(((clicks / impressions) * 100).toFixed(2))
                  : 0,
              position: Number((r.position || 0).toFixed(1)),
            };
          })
          .filter((d) => d.date)
          .sort((a, b) => a.date.localeCompare(b.date));

        const queryPagePairs: GscQueryPagePair[] = pairRows
          .slice(0, 120)
          .map((r) => {
            const clicks = Math.max(0, Math.trunc(r.clicks || 0));
            const impressions = Math.max(0, Math.trunc(r.impressions || 0));
            return {
              query: String(r.keys?.[0] || '').slice(0, 240),
              page: String(r.keys?.[1] || '').slice(0, 500),
              clicks,
              impressions,
              ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
              position: Number((r.position || 0).toFixed(1)),
            };
          })
          .filter((p) => p.query && p.page);

        // Map primary page & top queries per page from query+page pairs
        const primaryPageByQuery = new Map<string, { page: string; impressions: number }>();
        const topQueriesByPage = new Map<
          string,
          Array<{ query: string; clicks: number; impressions: number; ctr: number; position: number }>
        >();
        for (const pair of queryPagePairs) {
          const qKey = pair.query.toLowerCase();
          const curPrimary = primaryPageByQuery.get(qKey);
          if (!curPrimary || pair.impressions > curPrimary.impressions) {
            primaryPageByQuery.set(qKey, { page: pair.page, impressions: pair.impressions });
          }
          const pageList = topQueriesByPage.get(pair.page) || [];
          pageList.push({
            query: pair.query,
            clicks: pair.clicks,
            impressions: pair.impressions,
            ctr: pair.ctr,
            position: pair.position,
          });
          topQueriesByPage.set(pair.page, pageList);
        }

        const prevQueryMap = new Map<
          string,
          { query: string; clicks: number; impressions: number; ctr: number; position: number }
        >();
        for (const r of prevQueryRows || []) {
          const q = String(r.keys?.[0] || '').trim();
          if (!q) continue;
          const clicks = Math.max(0, Math.trunc(r.clicks || 0));
          const impressions = Math.max(0, Math.trunc(r.impressions || 0));
          prevQueryMap.set(q.toLowerCase(), {
            query: q,
            clicks,
            impressions,
            ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
            position: Number((r.position || 0).toFixed(1)),
          });
        }

        const seenQueriesLower = new Set<string>();
        const topQueriesBase: GscQueryMonitorRow[] = [];
        for (const r of queryRows.slice(0, 85)) {
          const q = String(r.keys?.[0] || '').trim().slice(0, 240);
          if (!q) continue;
          const lower = q.toLowerCase();
          seenQueriesLower.add(lower);

          const clicks = Math.max(0, Math.trunc(r.clicks || 0));
          const impressions = Math.max(0, Math.trunc(r.impressions || 0));
          const ctr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0;
          const position = Number((r.position || 0).toFixed(1));
          const prev = prevQueryMap.get(lower);

          const prevClicks = prev ? prev.clicks : prevQueryRows !== null ? 0 : null;
          const prevImpressions = prev ? prev.impressions : prevQueryRows !== null ? 0 : null;
          const prevCtr = prev ? prev.ctr : prevQueryRows !== null ? 0 : null;
          const prevPosition = prev && prev.position > 0 ? prev.position : null;

          const positionDelta =
            prevPosition !== null && position > 0
              ? Number((prevPosition - position).toFixed(1))
              : null;
          const clickDelta = prevClicks !== null ? clicks - prevClicks : null;

          let statusTag: GscQueryStatusTag = 'stable';
          if (prevQueryRows !== null) {
            if (!prev) {
              statusTag = 'new';
            } else if (
              (positionDelta !== null && positionDelta >= 2.0) ||
              (prev.clicks >= 5 && clickDelta !== null && clickDelta >= Math.max(5, prev.clicks * 0.25))
            ) {
              statusTag = 'gainer';
            } else if (
              (positionDelta !== null && positionDelta <= -2.0) ||
              (prev.clicks >= 5 && clickDelta !== null && clickDelta <= -Math.max(5, prev.clicks * 0.25))
            ) {
              statusTag = 'loser';
            }
          }

          topQueriesBase.push({
            query: q,
            clicks,
            impressions,
            ctr,
            position,
            prevClicks,
            prevImpressions,
            prevCtr,
            prevPosition,
            positionDelta,
            clickDelta,
            primaryPage: primaryPageByQuery.get(lower)?.page || '',
            statusTag,
          });
        }

        // Capture high-signal queries present previously that disappeared from recent top results
        const missingRecentQueries: GscQueryMonitorRow[] = [];
        if (prevQueryRows !== null) {
          const disappeared = Array.from(prevQueryMap.entries())
            .filter(([lower, prev]) => !seenQueriesLower.has(lower) && (prev.clicks >= 3 || prev.impressions >= 50))
            .sort(([, a], [, b]) => b.clicks - a.clicks || b.impressions - a.impressions)
            .slice(0, Math.min(15, 100 - topQueriesBase.length));
          for (const [, prev] of disappeared) {
            missingRecentQueries.push({
              query: prev.query.slice(0, 240),
              clicks: 0,
              impressions: 0,
              ctr: 0,
              position: 0,
              prevClicks: prev.clicks,
              prevImpressions: prev.impressions,
              prevCtr: prev.ctr,
              prevPosition: prev.position,
              positionDelta: null,
              clickDelta: -prev.clicks,
              primaryPage: '',
              statusTag: 'missing_recent',
            });
          }
        }

        const topQueries = [...topQueriesBase, ...missingRecentQueries].slice(0, 100);

        const prevPageMap = new Map<
          string,
          { clicks: number; impressions: number; ctr: number; position: number }
        >();
        for (const r of prevPageRows || []) {
          const url = String(r.keys?.[0] || '').trim();
          if (!url) continue;
          const clicks = Math.max(0, Math.trunc(r.clicks || 0));
          const impressions = Math.max(0, Math.trunc(r.impressions || 0));
          prevPageMap.set(url, {
            clicks,
            impressions,
            ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
            position: Number((r.position || 0).toFixed(1)),
          });
        }

        const topPages: GscPagePerformanceRow[] = pageRows
          .slice(0, 100)
          .map((r) => {
            const page = String(r.keys?.[0] || '').trim().slice(0, 500);
            const clicks = Math.max(0, Math.trunc(r.clicks || 0));
            const impressions = Math.max(0, Math.trunc(r.impressions || 0));
            const ctr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0;
            const position = Number((r.position || 0).toFixed(1));
            const prev = prevPageMap.get(page);

            const prevClicks = prev ? prev.clicks : prevPageRows !== null ? 0 : null;
            const prevImpressions = prev ? prev.impressions : prevPageRows !== null ? 0 : null;
            const prevCtr = prev ? prev.ctr : prevPageRows !== null ? 0 : null;
            const prevPosition = prev && prev.position > 0 ? prev.position : null;
            const positionDelta =
              prevPosition !== null && position > 0
                ? Number((prevPosition - position).toFixed(1))
                : null;
            const clickDelta = prevClicks !== null ? clicks - prevClicks : null;
            const associated = (topQueriesByPage.get(page) || [])
              .sort((a, b) => b.impressions - a.impressions)
              .slice(0, 3);

            return {
              page,
              clicks,
              impressions,
              ctr,
              position,
              prevClicks,
              prevImpressions,
              prevCtr,
              prevPosition,
              positionDelta,
              clickDelta,
              topQueries: associated,
            };
          })
          .filter((p) => p.page);

        const topCountries = countryRows.slice(0, 40).map((r) => {
          const clicks = Math.max(0, Math.trunc(r.clicks || 0));
          const impressions = Math.max(0, Math.trunc(r.impressions || 0));
          return {
            country: String(r.keys?.[0] || '').toUpperCase().slice(0, 16),
            clicks,
            impressions,
            ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
            position: Number((r.position || 0).toFixed(1)),
          };
        });

        const topDevices = deviceRows.slice(0, 10).map((r) => {
          const clicks = Math.max(0, Math.trunc(r.clicks || 0));
          const impressions = Math.max(0, Math.trunc(r.impressions || 0));
          return {
            device: String(r.keys?.[0] || '').toUpperCase().slice(0, 24),
            clicks,
            impressions,
            ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
            position: Number((r.position || 0).toFixed(1)),
          };
        });

        const positionBuckets = computeGscPositionBuckets(topQueries);
        const syncedAt = new Date().toISOString();
        const syncedAtMs = getTimestampMs(syncedAt);
        const dataFreshness: GscHistoricalSnapshot['dataFreshness'] =
          partialWarnings.length > 0 ? 'partial' : 'delayed_normal';

        // Cross-instance cooldown guard: if another serverless instance already persisted
        // a matching snapshot inside syncCooldownMs while our GSC API calls were running,
        // reuse that snapshot instead of creating a duplicate.
        const matchesSnapshotParams = (s: GscHistoricalSnapshot) => {
          if (s.propertyUrl !== propCheck.propertyUrl) return false;
          if (s.searchType !== searchType) return false;
          if (s.datePreset !== windowRes.datePreset) return false;
          if (s.dateRangeStart !== windowRes.dateRangeStart || s.dateRangeEnd !== windowRes.dateRangeEnd) {
            return false;
          }
          if (includeYoy && s.yoyClicks === null && s.yoyImpressions === null) {
            return false;
          }
          const sFilters = normalizeFilters(s.filters);
          return (
            sFilters.country === filters.country &&
            sFilters.device === filters.device &&
            sFilters.queryContains === filters.queryContains &&
            sFilters.pageContains === filters.pageContains
          );
        };

        if (!forceRefresh && syncCooldownMs > 0) {
          try {
            const latestSnaps = sortSnapshotsDesc(
              (
                await queryOwnerPaginatedFn<GscHistoricalSnapshot>(
                  auth.idToken,
                  'gscHistoricalSnapshots',
                  auth.uid,
                  { pageSize: 50, maxPages: 2 }
                )
              ).filter((s) => s.websiteId === website.id)
            );
            const nowCheckMs = Date.now();
            const winner = latestSnaps.find((s) => {
              if (!matchesSnapshotParams(s)) return false;
              const ageMs = nowCheckMs - getTimestampMs(s.syncedAt || s.createdAt);
              return ageMs >= 0 && ageMs < syncCooldownMs;
            });
            if (winner) {
              const [latestMap, latestAlertsRaw] = await Promise.all([
                getDocFn<GscPropertyMapping>(auth.idToken, 'gscPropertyMappings', mapId).catch(() => existingMapping),
                queryOwnerPaginatedFn<GscPerformanceAlert>(
                  auth.idToken,
                  'gscPerformanceAlerts',
                  auth.uid,
                  { pageSize: 100, maxPages: 2 }
                ).catch(() => existingAlerts),
              ]);
              return {
                cached: true,
                snapshot: winner,
                mapping: latestMap ?? existingMapping,
                opportunities: detectGscOpportunities(winner),
                alerts: sortAlertsDesc(latestAlertsRaw.filter((a) => a.websiteId === website.id)),
              };
            }
          } catch {
            // Fall through to deterministic doc creation check
          }
        }

        const cooldownBucket =
          !forceRefresh && syncCooldownMs > 0
            ? Math.floor(syncStartedAtMs / Math.max(1000, syncCooldownMs))
            : null;
        const snapshotId =
          cooldownBucket !== null
            ? makeDeterministicCooldownSnapshotDocId({
                websiteId: website.id,
                propertyUrl: propCheck.propertyUrl,
                searchType,
                datePreset: windowRes.datePreset,
                dateRangeStart: windowRes.dateRangeStart,
                dateRangeEnd: windowRes.dateRangeEnd,
                includeYoy,
                filters,
                cooldownBucket,
              })
            : makeSnapshotDocId();

        const snapshotPayload: Omit<GscHistoricalSnapshot, 'id' | 'createdAt'> = {
          ownerId: auth.uid,
          websiteId: website.id,
          propertyUrl: propCheck.propertyUrl,
          searchType,
          datePreset: windowRes.datePreset,
          dateRangeStart: windowRes.dateRangeStart,
          dateRangeEnd: windowRes.dateRangeEnd,
          prevRangeStart: windowRes.prevRangeStart,
          prevRangeEnd: windowRes.prevRangeEnd,
          yoyRangeStart: includeYoy ? windowRes.yoyRangeStart : '',
          yoyRangeEnd: includeYoy ? windowRes.yoyRangeEnd : '',
          filters,
          totalClicks: curTotals.totalClicks,
          totalImpressions: curTotals.totalImpressions,
          weightedCtr: curTotals.weightedCtr,
          weightedAvgPosition: curTotals.weightedAvgPosition,
          prevClicks: prevTotals ? prevTotals.totalClicks : null,
          prevImpressions: prevTotals ? prevTotals.totalImpressions : null,
          prevWeightedCtr:
            prevTotals && prevTotals.totalImpressions > 0 ? prevTotals.weightedCtr : null,
          prevWeightedAvgPosition:
            prevTotals && prevTotals.totalImpressions > 0 && prevTotals.weightedAvgPosition > 0
              ? prevTotals.weightedAvgPosition
              : null,
          yoyClicks: yoyTotals ? yoyTotals.totalClicks : null,
          yoyImpressions: yoyTotals ? yoyTotals.totalImpressions : null,
          yoyWeightedCtr:
            yoyTotals && yoyTotals.totalImpressions > 0 ? yoyTotals.weightedCtr : null,
          yoyWeightedAvgPosition:
            yoyTotals && yoyTotals.totalImpressions > 0 && yoyTotals.weightedAvgPosition > 0
              ? yoyTotals.weightedAvgPosition
              : null,
          dailySeries,
          topQueries,
          topPages,
          topCountries,
          topDevices,
          queryPagePairs,
          positionBuckets,
          dataFreshness,
          reportingDelayNote: GSC_DEFAULT_DELAY_NOTE.slice(0, 400),
          partialWarnings: partialWarnings.slice(0, 10),
          syncedAt,
        };

        try {
          await createDocFn(
            auth.idToken,
            'gscHistoricalSnapshots',
            snapshotId,
            snapshotPayload,
            ['createdAt']
          );
        } catch (err) {
          if (!forceRefresh && isFirestoreConflictError(err)) {
            const winner = await getDocFn<GscHistoricalSnapshot>(
              auth.idToken,
              'gscHistoricalSnapshots',
              snapshotId
            );
            if (winner && winner.ownerId === auth.uid) {
              const [latestMap, latestAlertsRaw] = await Promise.all([
                getDocFn<GscPropertyMapping>(auth.idToken, 'gscPropertyMappings', mapId).catch(() => existingMapping),
                queryOwnerPaginatedFn<GscPerformanceAlert>(
                  auth.idToken,
                  'gscPerformanceAlerts',
                  auth.uid,
                  { pageSize: 100, maxPages: 2 }
                ).catch(() => existingAlerts),
              ]);
              return {
                cached: true,
                snapshot: winner,
                mapping: latestMap ?? existingMapping,
                opportunities: detectGscOpportunities(winner),
                alerts: sortAlertsDesc(latestAlertsRaw.filter((a) => a.websiteId === website.id)),
              };
            }
          }
          throw err;
        }

        const savedSnapshot: GscHistoricalSnapshot = {
          id: snapshotId,
          ...snapshotPayload,
          createdAt: syncedAt,
        };

        const savedMapping = await upsertPropertyMapping({
          idToken: auth.idToken,
          uid: auth.uid,
          websiteId: website.id,
          propertyUrl: propCheck.propertyUrl,
          propertyType: propCheck.propertyType,
          permissionLevel: body.permissionLevel || existingMapping?.permissionLevel || '',
          defaultSearchType: searchType,
          syncStatus: dataFreshness === 'partial' ? 'partial' : 'synced',
          lastSyncedAt: syncedAt,
          lastSyncStartDate: windowRes.dateRangeStart,
          lastSyncEndDate: windowRes.dateRangeEnd,
          lastError: '',
          syncStartedAtMs,
        });

        const supersededByNewerSync =
          getTimestampMs(savedMapping.lastSyncedAt) > syncedAtMs &&
          syncStartedAtMs < getTimestampMs(savedMapping.lastSyncedAt);

        // Re-fetch latest alerts across instances so deduplication sees concurrent writes
        let freshExistingAlerts = existingAlerts;
        try {
          const refreshed = await queryOwnerPaginatedFn<GscPerformanceAlert>(
            auth.idToken,
            'gscPerformanceAlerts',
            auth.uid,
            { pageSize: 100, maxPages: 2 }
          );
          freshExistingAlerts = sortAlertsDesc(refreshed.filter((a) => a.websiteId === website.id));
        } catch {
          // Keep pre-sync list if re-read fails
        }

        // Deterministic alert evaluation + deduplication + recovery resolution
        const evaluatedAlerts = supersededByNewerSync ? [] : evaluateGscPerformanceAlerts(savedSnapshot);
        const existingByDedupKey = new Map<string, GscPerformanceAlert>();
        for (const al of freshExistingAlerts) {
          if (!existingByDedupKey.has(al.dedupKey)) {
            existingByDedupKey.set(al.dedupKey, al);
          }
        }

        const activeDedupKeys = new Set(evaluatedAlerts.map((c) => c.dedupKey));
        const finalAlertsMap = new Map<string, GscPerformanceAlert>();
        for (const al of freshExistingAlerts) {
          finalAlertsMap.set(al.id, al);
        }

        const updateAlertIfFresher = async (
          alertId: string,
          candidate: (typeof evaluatedAlerts)[number]
        ) => {
          const meta = await getDocWithMetaFn<GscPerformanceAlert>(
            auth.idToken,
            'gscPerformanceAlerts',
            alertId
          );
          if (!meta || meta.data.ownerId !== auth.uid) return;
          if (getTimestampMs(meta.data.detectedAt) > syncedAtMs) {
            finalAlertsMap.set(alertId, meta.data);
            return;
          }
          const escalated =
            getAlertPriority(candidate.severity) > getAlertPriority(meta.data.severity);
          if (meta.data.status === 'dismissed' && !escalated) {
            finalAlertsMap.set(alertId, meta.data);
            return;
          }
          const nextStatus: GscAlertStatus =
            meta.data.status === 'resolved' || escalated ? 'unread' : meta.data.status;
          const updates = {
            status: nextStatus,
            snapshotId: savedSnapshot.id,
            severity: candidate.severity,
            title: candidate.title.slice(0, 240),
            summary: candidate.summary.slice(0, 1000),
            comparisonPeriod: candidate.comparisonPeriod.slice(0, 120),
            evidence: candidate.evidence,
            recommendedAction: candidate.recommendedAction.slice(0, 500),
            detectedAt: syncedAt,
            resolvedAt: null,
            revision: (Number(meta.data.revision) || 1) + 1,
          };
          await updateDocFn(
            auth.idToken,
            'gscPerformanceAlerts',
            alertId,
            updates,
            {
              setUpdatedAt: true,
              ...(meta.updateTime && isValidFirestoreTimestamp(meta.updateTime)
                ? { expectedUpdateTime: meta.updateTime }
                : {}),
            }
          );
          finalAlertsMap.set(alertId, { ...meta.data, ...updates, id: alertId });
        };

        for (const candidate of evaluatedAlerts) {
          const existing = existingByDedupKey.get(candidate.dedupKey);
          if (existing) {
            const escalated =
              getAlertPriority(candidate.severity) > getAlertPriority(existing.severity);
            if (existing.status === 'dismissed' && !escalated) {
              continue;
            }
            try {
              await updateAlertIfFresher(existing.id, candidate);
            } catch {
              // Non-fatal per-alert concurrency fallback
            }
          } else {
            const alertId = makeDeterministicAlertDocId(candidate.dedupKey);
            const payload: Omit<GscPerformanceAlert, 'id' | 'createdAt' | 'updatedAt'> = {
              ownerId: auth.uid,
              ...candidate,
              title: candidate.title.slice(0, 240),
              summary: candidate.summary.slice(0, 1000),
              targetQuery: candidate.targetQuery.slice(0, 250),
              targetPage: candidate.targetPage.slice(0, 500),
              comparisonPeriod: candidate.comparisonPeriod.slice(0, 120),
              recommendedAction: candidate.recommendedAction.slice(0, 500),
              revision: 1,
            };
            try {
              await createDocFn(
                auth.idToken,
                'gscPerformanceAlerts',
                alertId,
                payload,
                ['createdAt', 'updatedAt']
              );
              const createdAlert: GscPerformanceAlert = {
                id: alertId,
                ...payload,
                createdAt: syncedAt,
                updatedAt: syncedAt,
              };
              finalAlertsMap.set(alertId, createdAlert);
            } catch (err) {
              if (isFirestoreConflictError(err)) {
                try {
                  await updateAlertIfFresher(alertId, candidate);
                } catch {
                  // Non-fatal concurrent alert upsert fallback
                }
              }
            }
          }
        }

        // Resolve previously open alerts that recovered in this full non-partial sync (only if not superseded)
        if (prevDailyRows !== null && !supersededByNewerSync) {
          for (const existing of freshExistingAlerts) {
            if (
              !activeDedupKeys.has(existing.dedupKey) &&
              (existing.status === 'unread' || existing.status === 'read' || existing.status === 'acknowledged')
            ) {
              if (existing.alertType === 'stale_data' && dataFreshness === 'partial') {
                continue;
              }
              try {
                const meta = await getDocWithMetaFn<GscPerformanceAlert>(
                  auth.idToken,
                  'gscPerformanceAlerts',
                  existing.id
                );
                if (meta && meta.data.ownerId === auth.uid) {
                  if (getTimestampMs(meta.data.detectedAt) > syncedAtMs) {
                    continue;
                  }
                  const updates = {
                    status: 'resolved' as GscAlertStatus,
                    snapshotId: savedSnapshot.id,
                    resolvedAt: syncedAt,
                    revision: (Number(meta.data.revision) || 1) + 1,
                  };
                  await updateDocFn(
                    auth.idToken,
                    'gscPerformanceAlerts',
                    existing.id,
                    updates,
                    {
                      setUpdatedAt: true,
                      ...(meta.updateTime && isValidFirestoreTimestamp(meta.updateTime)
                        ? { expectedUpdateTime: meta.updateTime }
                        : {}),
                    }
                  );
                  finalAlertsMap.set(existing.id, { ...meta.data, ...updates, id: existing.id });
                }
              } catch {
                // Non-fatal
              }
            }
          }
        }

        await writeSyncLogFn(auth, {
          websiteId: website.id,
          channel: 'gsc',
          action: `Sync GSC Monitoring (${windowRes.datePreset}, ${searchType})`,
          status: dataFreshness === 'partial' ? 'warning' : 'success',
          detail: `${propCheck.propertyUrl}: ${curTotals.totalClicks} clicks, ${curTotals.totalImpressions} impressions, ${curTotals.weightedCtr}% CTR, #${curTotals.weightedAvgPosition} pos.`,
        });

        const opportunities = detectGscOpportunities(savedSnapshot);
        return {
          cached: false,
          snapshot: savedSnapshot,
          mapping: savedMapping,
          opportunities,
          alerts: sortAlertsDesc(Array.from(finalAlertsMap.values())),
        };
      });

      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 500;
      const code = (err as { code?: string })?.code;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Google Search Console monitoring sync failed.',
        ...(code ? { code } : {}),
      });
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/gsc/history/:websiteId
  // Bounded, authorized historical telemetry endpoint (also Phase 3.1-ready)
  // -------------------------------------------------------------------------
  app.get('/api/gsc/history/:websiteId', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { websiteId } = req.params;
      if (!isValidDocId(websiteId)) {
        res.status(400).json({ error: 'Invalid websiteId.' });
        return;
      }

      const website = await verifyWebsiteOwner(auth.idToken, auth.uid, websiteId);
      const limitParam = Math.max(1, Math.min(20, Number(req.query.limit) || 10));

      const thresholdInput: Partial<GscOpportunityThresholds> = {};
      if (req.query.minImpressionsCtr !== undefined) {
        thresholdInput.minImpressionsCtr = Number(req.query.minImpressionsCtr);
      }
      if (req.query.maxCtrPct !== undefined) {
        thresholdInput.maxCtrPct = Number(req.query.maxCtrPct);
      }
      if (req.query.positionDropDelta !== undefined) {
        thresholdInput.positionDropDelta = Number(req.query.positionDropDelta);
      }
      if (req.query.clickDropPct !== undefined) {
        thresholdInput.clickDropPct = Number(req.query.clickDropPct);
      }
      const thresholds = normalizeGscThresholds(thresholdInput);

      const mapId = makeMappingDocId(website.id);
      const [mappingRes, snapshotsRes, alertsRes, ga4Res] = await Promise.allSettled([
        getDocFn<GscPropertyMapping>(auth.idToken, 'gscPropertyMappings', mapId),
        queryOwnerPaginatedFn<GscHistoricalSnapshot>(auth.idToken, 'gscHistoricalSnapshots', auth.uid, {
          pageSize: 50,
          maxPages: 2,
        }),
        queryOwnerPaginatedFn<GscPerformanceAlert>(auth.idToken, 'gscPerformanceAlerts', auth.uid, {
          pageSize: 80,
          maxPages: 2,
        }),
        queryOwnerPaginatedFn<AnalyticsSnapshot>(auth.idToken, 'analyticsSnapshots', auth.uid, {
          pageSize: 30,
          maxPages: 1,
        }),
      ]);

      const snapshotsPermissionDenied =
        snapshotsRes.status === 'rejected' && isPermissionDeniedError(snapshotsRes.reason);
      if (snapshotsPermissionDenied) {
        res.status(403).json({
          error: 'Search Console historical telemetry is unavailable under current Firestore rules.',
          code: 'FIRESTORE_PERMISSION_DENIED',
        });
        return;
      }
      if (snapshotsRes.status === 'rejected') {
        throw snapshotsRes.reason;
      }

      const mapping = mappingRes.status === 'fulfilled' ? mappingRes.value : null;
      const scopedSnapshots = sortSnapshotsDesc(
        snapshotsRes.value.filter((s) => s.websiteId === website.id)
      ).slice(0, limitParam);

      const scopedAlerts =
        alertsRes.status === 'fulfilled'
          ? sortAlertsDesc(alertsRes.value.filter((a) => a.websiteId === website.id))
          : [];

      const latestGa4 =
        ga4Res.status === 'fulfilled'
          ? ga4Res.value
              .filter((g) => g.websiteId === website.id)
              .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt))[0] || null
          : null;

      const latestSnapshot = scopedSnapshots[0] || null;
      const opportunities = latestSnapshot
        ? detectGscOpportunities(latestSnapshot, thresholds)
        : [];

      res.json({
        websiteId: website.id,
        domain: website.domain,
        mapping,
        snapshots: scopedSnapshots,
        latestSnapshot,
        opportunities,
        alerts: scopedAlerts,
        ga4Summary: latestGa4
          ? {
              dateRangeStart: latestGa4.dateRangeStart,
              dateRangeEnd: latestGa4.dateRangeEnd,
              organicSessions: latestGa4.organicSessions,
              sessions: latestGa4.sessions,
              conversions: latestGa4.conversions,
              topLandingPages: latestGa4.topLandingPages || [],
            }
          : null,
        dataFreshness: latestSnapshot?.dataFreshness || null,
        reportingDelayNote: latestSnapshot?.reportingDelayNote || GSC_DEFAULT_DELAY_NOTE,
        thresholds,
      });
    } catch (err) {
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to load Search Console historical telemetry.',
      });
    }
  });

  // -------------------------------------------------------------------------
  // PATCH /api/gsc/alerts/:alertId
  // -------------------------------------------------------------------------
  app.patch('/api/gsc/alerts/:alertId', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { alertId } = req.params;
      if (!isValidDocId(alertId)) {
        res.status(400).json({ error: 'Invalid alertId.' });
        return;
      }

      const body = req.body as {
        status?: GscAlertStatus;
        expectedRevision?: number;
        expectedUpdateTime?: string;
      };

      if (!body?.status || !VALID_ALERT_STATUSES.has(body.status)) {
        res.status(400).json({
          error: 'Valid status (unread, read, acknowledged, dismissed, resolved) is required.',
        });
        return;
      }
      if (
        body.expectedUpdateTime !== undefined &&
        !isValidFirestoreTimestamp(body.expectedUpdateTime)
      ) {
        res.status(400).json({ error: 'Invalid expectedUpdateTime timestamp.' });
        return;
      }

      const meta = await getDocWithMetaFn<GscPerformanceAlert>(
        auth.idToken,
        'gscPerformanceAlerts',
        alertId
      );
      if (!meta) {
        res.status(404).json({ error: 'Search Console alert not found.' });
        return;
      }
      if (meta.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to modify this alert.' });
        return;
      }
      if (
        body.expectedRevision !== undefined &&
        meta.data.revision !== body.expectedRevision
      ) {
        res.status(409).json({
          error: 'Alert status was modified concurrently. Refresh and retry.',
          code: 'CONFLICT',
        });
        return;
      }
      if (
        body.expectedUpdateTime !== undefined &&
        meta.updateTime !== body.expectedUpdateTime
      ) {
        res.status(409).json({
          error: 'Alert updateTime mismatch. Refresh and retry.',
          code: 'CONFLICT',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const resolvedAt =
        body.status === 'resolved'
          ? nowIso
          : body.status === 'unread'
          ? null
          : meta.data.resolvedAt ?? null;
      const nextRevision = (Number(meta.data.revision) || 1) + 1;

      const updates = {
        status: body.status,
        resolvedAt,
        revision: nextRevision,
      };

      await updateDocFn(
        auth.idToken,
        'gscPerformanceAlerts',
        alertId,
        updates,
        {
          setUpdatedAt: true,
          ...(meta.updateTime && isValidFirestoreTimestamp(meta.updateTime)
            ? { expectedUpdateTime: meta.updateTime }
            : {}),
        }
      );

      res.json({
        alert: {
          ...meta.data,
          ...updates,
          id: alertId,
          updatedAt: nowIso,
        },
      });
    } catch (err) {
      if (isFirestoreConcurrencyMetadataError(err)) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (isFirestoreConflictError(err)) {
        res.status(409).json({ error: 'Alert was updated concurrently. Refresh and retry.' });
        return;
      }
      if (isPermissionDeniedError(err)) {
        res.status(403).json({ error: 'Alert update blocked by Firestore permissions.' });
        return;
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Unable to update Search Console alert.',
      });
    }
  });
}

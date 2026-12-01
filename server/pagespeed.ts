import crypto from 'node:crypto';
import { inspectRobotsAndSitemap } from './crawler.ts';

export const PSI_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_PSI_REQUEST_TIMEOUT_MS = 90_000;
const MIN_PSI_TIMEOUT_MS = 10_000;
const MAX_PSI_TIMEOUT_MS = 95_000;
export const DEFAULT_PSI_TOTAL_BUDGET_MS = 100_000;
const MAX_PSI_TOTAL_BUDGET_MS = 105_000;
const MIN_RETRY_BUDGET_MS = 15_000;
export const DEFAULT_FORCE_REFRESH_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const PSI_MAX_CACHE_ENTRIES = 500;
const MIN_RATE_LIMIT_COOLDOWN_MS = 15_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 120_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

export function getPsiRequestTimeoutMs(): number {
  const raw = Number(process.env.PAGESPEED_REQUEST_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(MIN_PSI_TIMEOUT_MS, Math.min(MAX_PSI_TIMEOUT_MS, Math.round(raw)));
  }
  return DEFAULT_PSI_REQUEST_TIMEOUT_MS;
}

export function getPsiTotalBudgetMs(perRequestTimeoutMs: number): number {
  const raw = Number(process.env.PAGESPEED_TOTAL_BUDGET_MS);
  const defaultBudget = Math.max(perRequestTimeoutMs + 10_000, DEFAULT_PSI_TOTAL_BUDGET_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(perRequestTimeoutMs, Math.min(MAX_PSI_TOTAL_BUDGET_MS, Math.round(raw)));
  }
  return Math.min(MAX_PSI_TOTAL_BUDGET_MS, defaultBudget);
}

export function getForceRefreshCooldownMs(): number {
  const raw = Number(process.env.PAGESPEED_FORCE_REFRESH_COOLDOWN_MS);
  if (Number.isFinite(raw) && raw >= 0) {
    return Math.min(60 * 60 * 1000, Math.round(raw));
  }
  return DEFAULT_FORCE_REFRESH_COOLDOWN_MS;
}

export type PsiStrategy = 'mobile' | 'desktop';
export type PageSpeedKeySource = 'PAGESPEED_API_KEY' | 'GOOGLE_PAGESPEED_API_KEY' | 'none';
export type MetricSourceStatus = 'lab' | 'field_crux' | 'unavailable';

export interface PsiMetricAvailability {
  lcp: MetricSourceStatus;
  cls: MetricSourceStatus;
  inp: MetricSourceStatus;
  fcp: MetricSourceStatus;
  ttfb: MetricSourceStatus;
}

export interface PsiFieldMetrics {
  overallCategory?: string;
  originFallback: boolean;
  lcpMs?: number;
  inpMs?: number;
  cls?: number;
  fcpMs?: number;
  ttfbMs?: number;
}

export interface PsiOpportunity {
  title: string;
  savings: string;
  description: string;
}

export interface PsiMetricsPayload {
  url: string;
  strategy: PsiStrategy;
  performanceScore: number;
  seoScore: number;
  accessibilityScore: number;
  bestPracticesScore: number;
  lcpMs: number;
  cls: number;
  inpMs: number;
  fcpMs: number;
  ttfbMs: number;
  robotsStatus: string;
  sitemapStatus: string;
  opportunities: PsiOpportunity[];
}

export interface PsiCacheEntry {
  cachedAt: number;
  expiresAt: number;
  snapshotId?: string;
  crawlChecksIncomplete: boolean;
  metricAvailability: PsiMetricAvailability;
  fieldMetrics?: PsiFieldMetrics;
  payload: PsiMetricsPayload;
}

interface QuotaBlockEntry {
  until: number;
  message: string;
  consumerProject: string;
  keySource: PageSpeedKeySource;
}

interface RateLimitBlockEntry {
  until: number;
  message: string;
  consumerProject: string;
  keySource: PageSpeedKeySource;
}

export type PageSpeedErrorCode =
  | 'PAGESPEED_KEY_MISSING'
  | 'PAGESPEED_QUOTA_EXCEEDED'
  | 'PAGESPEED_RATE_LIMITED'
  | 'PAGESPEED_PROVIDER_UNAVAILABLE'
  | 'FORCE_REFRESH_COOLDOWN'
  | 'PAGESPEED_API_ERROR';

export type PageSpeedErrorCategory =
  | 'key_missing'
  | 'daily_quota'
  | 'provider_rate_limit'
  | 'provider_unavailable'
  | 'cooldown'
  | 'timeout'
  | 'api_error';

export class PageSpeedApiError extends Error {
  status: number;
  code: PageSpeedErrorCode;
  errorCategory: PageSpeedErrorCategory;
  quotaExceeded: boolean;
  consumerProject?: string;
  keySource?: PageSpeedKeySource;
  retryAfter?: string;
  retryAfterSeconds?: number;
  upstreamStatus?: number;
  durationMs?: number;
  attempts?: number;
  timeoutMs?: number;
  stage?: string;

  constructor(
    message: string,
    opts: {
      status: number;
      code: PageSpeedErrorCode;
      errorCategory?: PageSpeedErrorCategory;
      quotaExceeded?: boolean;
      consumerProject?: string;
      keySource?: PageSpeedKeySource;
      retryAfter?: string;
      retryAfterSeconds?: number;
      upstreamStatus?: number;
      durationMs?: number;
      attempts?: number;
      timeoutMs?: number;
      stage?: string;
    }
  ) {
    super(message);
    this.name = 'PageSpeedApiError';
    this.status = opts.status;
    this.code = opts.code;
    this.errorCategory =
      opts.errorCategory ??
      (opts.code === 'PAGESPEED_QUOTA_EXCEEDED'
        ? 'daily_quota'
        : opts.code === 'PAGESPEED_RATE_LIMITED'
        ? 'provider_rate_limit'
        : opts.code === 'PAGESPEED_PROVIDER_UNAVAILABLE'
        ? 'provider_unavailable'
        : opts.code === 'FORCE_REFRESH_COOLDOWN'
        ? 'cooldown'
        : opts.code === 'PAGESPEED_KEY_MISSING'
        ? 'key_missing'
        : opts.status === 504
        ? 'timeout'
        : 'api_error');
    this.quotaExceeded = Boolean(opts.quotaExceeded);
    this.consumerProject = opts.consumerProject;
    this.keySource = opts.keySource;
    this.retryAfter = opts.retryAfter;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.upstreamStatus = opts.upstreamStatus;
    this.durationMs = opts.durationMs;
    this.attempts = opts.attempts;
    this.timeoutMs = opts.timeoutMs;
    this.stage = opts.stage;
  }
}

interface LiveExecutionResult {
  snapshotId?: string;
  metrics: PsiMetricsPayload;
  measuredAt: string;
  durationMs: number;
  upstreamStatus: number;
  attempts: number;
  timeoutMs: number;
  crawlChecksIncomplete: boolean;
  metricAvailability: PsiMetricAvailability;
  fieldMetrics?: PsiFieldMetrics;
}

interface InFlightEntry {
  subscribers: number;
  internalController: AbortController;
  promise: Promise<LiveExecutionResult>;
}

// Note: In serverless deployments (e.g. Vercel multi-instance), these in-memory maps
// apply per warm instance. Firestore `technicalSnapshots` provides durable cross-instance caching.
const psiMemoryCache = new Map<string, PsiCacheEntry>();
const psiInFlight = new Map<string, InFlightEntry>();
const psiQuotaBlockedByKey = new Map<string, QuotaBlockEntry>();
const psiRateLimitCooldownByKey = new Map<string, RateLimitBlockEntry>();
const psiForceRefreshCooldown = new Map<string, number>();

export function getPageSpeedKeyConfig(): {
  apiKey: string;
  source: PageSpeedKeySource;
  fingerprint: string;
} {
  const primary = process.env.PAGESPEED_API_KEY?.trim() || '';
  if (primary) {
    return {
      apiKey: primary,
      source: 'PAGESPEED_API_KEY',
      fingerprint: crypto.createHash('sha256').update(primary).digest('hex').slice(0, 12),
    };
  }
  const fallback = process.env.GOOGLE_PAGESPEED_API_KEY?.trim() || '';
  if (fallback) {
    return {
      apiKey: fallback,
      source: 'GOOGLE_PAGESPEED_API_KEY',
      fingerprint: crypto.createHash('sha256').update(fallback).digest('hex').slice(0, 12),
    };
  }
  return { apiKey: '', source: 'none', fingerprint: '' };
}

export function normalizePsiUrl(parsedUrl: URL): string {
  const normalized = new URL(parsedUrl.toString());
  normalized.hash = '';
  if (normalized.pathname.length > 1 && normalized.pathname.endsWith('/')) {
    normalized.pathname = normalized.pathname.replace(/\/+$/, '') || '/';
  }
  return normalized.toString().slice(0, 500);
}

export function makePsiCacheKey(
  normalizedUrl: string,
  strategy: PsiStrategy,
  scope?: { ownerId?: string; websiteId?: string }
): string {
  const owner = scope?.ownerId?.trim() || 'anon';
  const website = scope?.websiteId?.trim() || 'default';
  return `${owner}::${website}::${normalizedUrl}::${strategy}`;
}

export function getPsiQuotaStatus(): {
  quotaExhausted: boolean;
  retryAfter: string | null;
  consumerProject: string | null;
  keySource: PageSpeedKeySource;
  rateLimited: boolean;
  rateLimitRetryAfter: string | null;
} {
  const keyCfg = getPageSpeedKeyConfig();
  if (!keyCfg.fingerprint) {
    return {
      quotaExhausted: false,
      retryAfter: null,
      consumerProject: null,
      keySource: keyCfg.source,
      rateLimited: false,
      rateLimitRetryAfter: null,
    };
  }
  const now = Date.now();
  const blocked = psiQuotaBlockedByKey.get(keyCfg.fingerprint);
  let quotaExhausted = false;
  let retryAfter: string | null = null;
  let consumerProject: string | null = null;

  if (blocked && blocked.until > now) {
    quotaExhausted = true;
    retryAfter = new Date(blocked.until).toISOString();
    consumerProject = blocked.consumerProject || null;
  } else if (blocked) {
    psiQuotaBlockedByKey.delete(keyCfg.fingerprint);
  }

  const rateBlocked = psiRateLimitCooldownByKey.get(keyCfg.fingerprint);
  let rateLimited = false;
  let rateLimitRetryAfter: string | null = null;
  if (rateBlocked && rateBlocked.until > now) {
    rateLimited = true;
    rateLimitRetryAfter = new Date(rateBlocked.until).toISOString();
  } else if (rateBlocked) {
    psiRateLimitCooldownByKey.delete(keyCfg.fingerprint);
  }

  return {
    quotaExhausted,
    retryAfter,
    consumerProject,
    keySource: keyCfg.source,
    rateLimited,
    rateLimitRetryAfter,
  };
}

function getNextDailyResetTimestampMs(nowMs = Date.now()): number {
  const now = new Date(nowMs);
  const nextUtc8 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 5, 0, 0);
  const target = nextUtc8 > nowMs ? nextUtc8 : nextUtc8 + 24 * 60 * 60 * 1000;
  return Math.max(nowMs + 60 * 60 * 1000, target);
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

function classifyQuotaOrRateLimit(
  status: number,
  rawMessage: string,
  reason: string
): 'daily_quota' | 'provider_rate_limit' | null {
  const combined = `${rawMessage} ${reason}`;
  const hasDailySignal = /dailyLimitExceeded|queries\s*per\s*day|per\s*day/i.test(combined);
  const hasBurstSignal =
    /rateLimitExceeded|userRateLimitExceeded|per\s*minute|per\s*100\s*seconds|too\s*many\s*requests/i.test(
      combined
    );

  if (hasDailySignal && !hasBurstSignal) {
    return 'daily_quota';
  }
  if (status === 429) {
    return 'provider_rate_limit';
  }
  if (/quotaExceeded/i.test(combined) && !hasBurstSignal) {
    return 'daily_quota';
  }
  if (hasBurstSignal) {
    return 'provider_rate_limit';
  }
  return null;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 500 || status === 502 || status === 503;
}

function extractConsumerProject(rawMessage: string): string {
  const match = rawMessage.match(/project_number[:\s]*(\d+)/i);
  return match ? match[1] : '';
}

function sanitizePsiErrorMessage(raw: string, apiKey: string): string {
  if (!raw) return '';
  return apiKey ? raw.split(apiKey).join('[REDACTED_KEY]') : raw;
}

function pruneCacheIfNeeded() {
  const now = Date.now();
  for (const [k, v] of psiMemoryCache.entries()) {
    if (v.expiresAt <= now) psiMemoryCache.delete(k);
  }
  if (psiMemoryCache.size > PSI_MAX_CACHE_ENTRIES) {
    const oldestKey = psiMemoryCache.keys().next().value;
    if (oldestKey) psiMemoryCache.delete(oldestKey);
  }
  for (const [k, until] of psiForceRefreshCooldown.entries()) {
    if (until <= now) psiForceRefreshCooldown.delete(k);
  }
}

export function clearPsiStateForTests() {
  psiMemoryCache.clear();
  psiInFlight.clear();
  psiQuotaBlockedByKey.clear();
  psiRateLimitCooldownByKey.clear();
  psiForceRefreshCooldown.clear();
}

export function computeStoredSnapshotMetricAvailability(snap: {
  lcpMs?: number;
  cls?: number;
  inpMs?: number;
  fcpMs?: number;
  ttfbMs?: number;
}): PsiMetricAvailability {
  return {
    lcp: Number(snap.lcpMs || 0) > 0 ? 'lab' : 'unavailable',
    cls: typeof snap.cls === 'number' && Number.isFinite(snap.cls) && snap.cls > 0
      ? 'lab'
      : 'unavailable',
    inp: Number(snap.inpMs || 0) > 0 ? 'field_crux' : 'unavailable',
    fcp: Number(snap.fcpMs || 0) > 0 ? 'lab' : 'unavailable',
    ttfb: Number(snap.ttfbMs || 0) > 0 ? 'lab' : 'unavailable',
  };
}

export function formatRobotsAndSitemapStatus(
  robotsMeta: {
    robotsTxtFound: boolean;
    robotsBlockingAll: boolean;
    sitemapFound: boolean;
    sitemapUrls: string[];
    incomplete?: boolean;
  } | null
): {
  robotsStatus: string;
  sitemapStatus: string;
  crawlChecksIncomplete: boolean;
} {
  if (!robotsMeta) {
    return {
      robotsStatus: 'Incomplete (check timed out)',
      sitemapStatus: 'Incomplete (check timed out)',
      crawlChecksIncomplete: true,
    };
  }
  const incomplete = Boolean(robotsMeta.incomplete);
  const robotsStatus = robotsMeta.robotsBlockingAll
    ? 'Blocked (Disallow: /)'
    : robotsMeta.robotsTxtFound
    ? 'Allowed'
    : incomplete
    ? 'Incomplete (robots.txt unreachable)'
    : 'Missing robots.txt';
  const sitemapStatus = robotsMeta.sitemapFound
    ? `Active (${robotsMeta.sitemapUrls.length} sampled URLs)`
    : incomplete
    ? 'Incomplete (sitemap check timed out)'
    : 'Missing sitemap.xml';
  return {
    robotsStatus: robotsStatus.slice(0, 120),
    sitemapStatus: sitemapStatus.slice(0, 120),
    crawlChecksIncomplete:
      incomplete && (!robotsMeta.robotsTxtFound || !robotsMeta.sitemapFound),
  };
}

export function isRobotsOrSitemapStatusIncomplete(
  robotsStatus?: string,
  sitemapStatus?: string
): boolean {
  const combined = `${robotsStatus || ''} ${sitemapStatus || ''}`.toLowerCase();
  return combined.includes('timed out') || combined.includes('incomplete');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractValidNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function extractLighthouseAndCruxMetrics(
  psiJson: Record<string, any>,
  normalizedUrl: string,
  strategy: PsiStrategy,
  robotsStatus: string,
  sitemapStatus: string,
  keySource: PageSpeedKeySource,
  upstreamStatus: number,
  totalDurationMs: number,
  attemptsMade: number,
  timeoutMs: number
): {
  payload: PsiMetricsPayload;
  metricAvailability: PsiMetricAvailability;
  fieldMetrics?: PsiFieldMetrics;
} {
  const lh = psiJson?.lighthouseResult;
  if (!lh || typeof lh !== 'object') {
    throw new PageSpeedApiError(
      'PageSpeed Insights returned an incomplete response without Lighthouse results.',
      {
        status: 502,
        code: 'PAGESPEED_API_ERROR',
        errorCategory: 'api_error',
        keySource,
        upstreamStatus,
        durationMs: totalDurationMs,
        attempts: attemptsMade,
        timeoutMs,
      }
    );
  }

  if (lh.runtimeError && typeof lh.runtimeError === 'object') {
    const rtCode = String(lh.runtimeError.code || 'LIGHTHOUSE_RUNTIME_ERROR');
    const rtMsg = String(lh.runtimeError.message || 'Lighthouse failed to audit the target page.');
    const isTimeoutRt = /TIMEOUT|DEADLINE|PROTOCOL_TIMEOUT/i.test(rtCode);
    throw new PageSpeedApiError(`Lighthouse error (${rtCode}): ${rtMsg}`, {
      status: isTimeoutRt ? 504 : 502,
      code: 'PAGESPEED_API_ERROR',
      errorCategory: isTimeoutRt ? 'timeout' : 'api_error',
      keySource,
      upstreamStatus,
      durationMs: totalDurationMs,
      attempts: attemptsMade,
      timeoutMs,
    });
  }

  const cats = lh.categories || {};
  const requiredCategories = ['performance', 'seo', 'accessibility', 'best-practices'] as const;
  for (const catKey of requiredCategories) {
    const rawScore = cats[catKey]?.score;
    if (typeof rawScore !== 'number' || !Number.isFinite(rawScore) || rawScore < 0 || rawScore > 1) {
      throw new PageSpeedApiError(
        `PageSpeed Insights returned an incomplete '${catKey}' Lighthouse category score. Previous valid audits remain preserved.`,
        {
          status: 502,
          code: 'PAGESPEED_API_ERROR',
          errorCategory: 'api_error',
          keySource,
          upstreamStatus,
          durationMs: totalDurationMs,
          attempts: attemptsMade,
          timeoutMs,
        }
      );
    }
  }

  const scoreOf = (catKey: string) => Math.trunc(Math.round((cats[catKey].score as number) * 100));
  const audits = lh.audits || {};

  const rawLcp = extractValidNumber(audits['largest-contentful-paint']?.numericValue);
  const rawCls = extractValidNumber(audits['cumulative-layout-shift']?.numericValue);
  const rawFcp = extractValidNumber(audits['first-contentful-paint']?.numericValue);
  const rawTtfb = extractValidNumber(audits['server-response-time']?.numericValue);

  // Extract CrUX real-user field data when present (explicitly tracked alongside Lab data)
  const le = psiJson?.loadingExperience;
  const leMetrics = le?.metrics && typeof le.metrics === 'object' ? le.metrics : null;
  const cruxLcp = extractValidNumber(leMetrics?.LARGEST_CONTENTFUL_PAINT_MS?.percentile);
  const cruxInp = extractValidNumber(leMetrics?.INTERACTION_TO_NEXT_PAINT_MS?.percentile);
  const rawCruxCls = extractValidNumber(leMetrics?.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile);
  const cruxCls = rawCruxCls !== null ? Number((rawCruxCls / 100).toFixed(3)) : null;
  const cruxFcp = extractValidNumber(leMetrics?.FIRST_CONTENTFUL_PAINT_MS?.percentile);
  const cruxTtfb = extractValidNumber(
    leMetrics?.EXPERIMENTAL_TIME_TO_FIRST_BYTE?.percentile ??
      leMetrics?.TIME_TO_FIRST_BYTE_MS?.percentile
  );

  // Strictly use real INP only (CrUX field INP or Lighthouse INP audit) — NEVER substitute max-potential-fid or FID
  const labInp = extractValidNumber(audits['interaction-to-next-paint']?.numericValue);
  const inpSource: MetricSourceStatus =
    cruxInp !== null ? 'field_crux' : labInp !== null ? 'lab' : 'unavailable';
  const effectiveInp = cruxInp !== null ? Math.round(cruxInp) : labInp !== null ? Math.round(labInp) : 0;

  const metricAvailability: PsiMetricAvailability = {
    lcp: rawLcp !== null ? 'lab' : 'unavailable',
    cls: rawCls !== null ? 'lab' : 'unavailable',
    inp: inpSource,
    fcp: rawFcp !== null ? 'lab' : 'unavailable',
    ttfb: rawTtfb !== null ? 'lab' : 'unavailable',
  };

  let fieldMetrics: PsiFieldMetrics | undefined;
  if (leMetrics) {
    fieldMetrics = {
      overallCategory: typeof le.overall_category === 'string' ? le.overall_category : undefined,
      originFallback: Boolean(le.origin_fallback),
      ...(cruxLcp !== null ? { lcpMs: Math.round(cruxLcp) } : {}),
      ...(cruxInp !== null ? { inpMs: Math.round(cruxInp) } : {}),
      ...(cruxCls !== null ? { cls: cruxCls } : {}),
      ...(cruxFcp !== null ? { fcpMs: Math.round(cruxFcp) } : {}),
      ...(cruxTtfb !== null ? { ttfbMs: Math.round(cruxTtfb) } : {}),
    };
  }

  const opportunities: PsiOpportunity[] = Object.values(audits)
    .filter((a: unknown) => {
      const aud = a as { score?: number | null; details?: { type?: string }; title?: string };
      return (
        aud &&
        aud.score !== null &&
        aud.score !== undefined &&
        aud.score < 0.9 &&
        aud.details?.type === 'opportunity' &&
        aud.title
      );
    })
    .slice(0, 12)
    .map((a: unknown) => {
      const aud = a as {
        id?: string;
        title?: string;
        displayValue?: string;
        description?: string;
      };
      return {
        title: String(aud.title || '').slice(0, 140),
        savings: String(aud.displayValue || 'Optimization available').slice(0, 80),
        description: String(aud.description || '').replace(/\[.*?\]\(.*?\)/g, '').slice(0, 260),
      };
    });

  const payload: PsiMetricsPayload = {
    url: normalizedUrl,
    strategy,
    performanceScore: scoreOf('performance'),
    seoScore: scoreOf('seo'),
    accessibilityScore: scoreOf('accessibility'),
    bestPracticesScore: scoreOf('best-practices'),
    lcpMs: rawLcp !== null ? Math.round(rawLcp) : 0,
    cls: rawCls !== null ? Number(rawCls.toFixed(3)) : 0,
    inpMs: effectiveInp,
    fcpMs: rawFcp !== null ? Math.round(rawFcp) : 0,
    ttfbMs: rawTtfb !== null ? Math.round(rawTtfb) : 0,
    robotsStatus,
    sitemapStatus,
    opportunities,
  };

  return { payload, metricAvailability, fieldMetrics };
}

function waitForInFlightWithCallerSignal(
  entry: InFlightEntry,
  callerSignal?: AbortSignal
): Promise<LiveExecutionResult> {
  if (!callerSignal) {
    return entry.promise.finally(() => {
      entry.subscribers = Math.max(0, entry.subscribers - 1);
    });
  }
  if (callerSignal.aborted) {
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (entry.subscribers <= 0) {
      entry.internalController.abort(
        callerSignal.reason || new DOMException('Caller aborted', 'AbortError')
      );
    }
    return Promise.reject(
      new PageSpeedApiError('PageSpeed request exceeded deadline or was cancelled.', {
        status: 504,
        code: 'PAGESPEED_API_ERROR',
        errorCategory: 'timeout',
        stage: 'endpoint_deadline',
      })
    );
  }

  return new Promise<LiveExecutionResult>((resolve, reject) => {
    let settled = false;
    const cleanupSubscriber = () => {
      callerSignal.removeEventListener('abort', onCallerAbort);
      entry.subscribers = Math.max(0, entry.subscribers - 1);
    };
    const onCallerAbort = () => {
      if (settled) return;
      settled = true;
      cleanupSubscriber();
      // Cancel underlying upstream fetch ONLY when no other authorized caller is still waiting
      if (entry.subscribers <= 0 && !entry.internalController.signal.aborted) {
        entry.internalController.abort(
          callerSignal.reason || new DOMException('All callers disconnected or timed out', 'AbortError')
        );
      }
      reject(
        new PageSpeedApiError(
          'PageSpeed Insights request exceeded the overall request deadline or was cancelled. Existing saved results remain intact.',
          {
            status: 504,
            code: 'PAGESPEED_API_ERROR',
            errorCategory: 'timeout',
            stage: 'endpoint_deadline',
          }
        )
      );
    };

    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanupSubscriber();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanupSubscriber();
        reject(err);
      }
    );
  });
}

export interface FetchPageSpeedOptions {
  ownerId?: string;
  websiteId?: string;
  forceRefresh?: boolean;
  lastMeasuredMs?: number;
  forceRefreshCooldownMs?: number;
  requestTimeoutMs?: number;
  totalBudgetMs?: number;
  deadlineAt?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  robotsFn?: typeof inspectRobotsAndSitemap;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  persistFn?: (input: {
    metrics: PsiMetricsPayload;
    durationMs: number;
    measuredAt: string;
    metricAvailability: PsiMetricAvailability;
    crawlChecksIncomplete: boolean;
  }) => Promise<{ id: string; measuredAt: string }>;
}

export interface FetchPageSpeedResponse {
  snapshotId?: string;
  metrics: PsiMetricsPayload;
  cached: boolean;
  cacheSource: 'live' | 'server_memory';
  cachedAt: string;
  measuredAt: string;
  retrievedAt: string;
  cacheExpiresAt: string;
  keySource: PageSpeedKeySource;
  durationMs: number;
  upstreamStatus: number;
  attempts: number;
  timeoutMs: number;
  crawlChecksIncomplete: boolean;
  metricAvailability: PsiMetricAvailability;
  fieldMetrics?: PsiFieldMetrics;
  forceRefreshed: boolean;
}

export async function fetchPageSpeedWithCache(
  parsedUrl: URL,
  strategy: PsiStrategy,
  options?: FetchPageSpeedOptions
): Promise<FetchPageSpeedResponse> {
  const normalizedUrl = normalizePsiUrl(parsedUrl);
  const cacheKey = makePsiCacheKey(normalizedUrl, strategy, {
    ownerId: options?.ownerId,
    websiteId: options?.websiteId,
  });
  const keyCfg = getPageSpeedKeyConfig();
  const baseTimeoutMs = options?.requestTimeoutMs ?? getPsiRequestTimeoutMs();
  const timeoutMs = Math.max(100, Math.min(MAX_PSI_TIMEOUT_MS, Math.round(baseTimeoutMs)));
  const totalBudgetMs =
    options?.totalBudgetMs !== undefined
      ? Math.max(100, Math.min(MAX_PSI_TOTAL_BUDGET_MS, Math.round(options.totalBudgetMs)))
      : getPsiTotalBudgetMs(timeoutMs);
  const cooldownMs =
    options?.forceRefreshCooldownMs !== undefined
      ? Math.max(0, options.forceRefreshCooldownMs)
      : getForceRefreshCooldownMs();
  const forceRefresh = Boolean(options?.forceRefresh);
  const now = Date.now();

  const fetchImpl = options?.fetchFn ?? fetch;
  const robotsImpl = options?.robotsFn ?? inspectRobotsAndSitemap;
  const sleepImpl = options?.sleepFn ?? defaultSleep;

  if (options?.signal?.aborted) {
    throw new PageSpeedApiError(
      'PageSpeed Insights request exceeded the overall request deadline or was cancelled.',
      {
        status: 504,
        code: 'PAGESPEED_API_ERROR',
        errorCategory: 'timeout',
        keySource: keyCfg.source,
        stage: 'endpoint_deadline',
      }
    );
  }

  // 1. Return valid 24-hour cached result BEFORE checking quota or making external calls (unless forceRefresh)
  const existing = !forceRefresh ? psiMemoryCache.get(cacheKey) : undefined;
  if (existing && existing.expiresAt > now) {
    let payload = existing.payload;
    let crawlChecksIncomplete = existing.crawlChecksIncomplete;

    // Do NOT treat incomplete robots.txt/sitemap checks as authoritative for 24h: refresh quickly if incomplete
    if (crawlChecksIncomplete || isRobotsOrSitemapStatusIncomplete(payload.robotsStatus, payload.sitemapStatus)) {
      let cacheRobotsTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const refreshedRobots = await Promise.race([
          robotsImpl(parsedUrl).catch(() => null),
          new Promise<null>((resolve) => {
            cacheRobotsTimer = setTimeout(() => resolve(null), 3500);
          }),
        ]).finally(() => {
          if (cacheRobotsTimer !== undefined) {
            clearTimeout(cacheRobotsTimer);
            cacheRobotsTimer = undefined;
          }
        });
        if (refreshedRobots) {
          const formatted = formatRobotsAndSitemapStatus(refreshedRobots);
          payload = {
            ...payload,
            robotsStatus: formatted.robotsStatus,
            sitemapStatus: formatted.sitemapStatus,
          };
          crawlChecksIncomplete = formatted.crawlChecksIncomplete;
          psiMemoryCache.set(cacheKey, {
            ...existing,
            payload,
            crawlChecksIncomplete,
          });
        }
      } catch {
        // Keep incomplete marker rather than failing cached PageSpeed metrics
      }
    }

    const measuredAtIso = new Date(existing.cachedAt).toISOString();
    return {
      snapshotId: existing.snapshotId,
      metrics: payload,
      cached: true,
      cacheSource: 'server_memory',
      cachedAt: measuredAtIso,
      measuredAt: measuredAtIso,
      retrievedAt: new Date(now).toISOString(),
      cacheExpiresAt: new Date(existing.expiresAt).toISOString(),
      keySource: keyCfg.source,
      durationMs: 0,
      upstreamStatus: 200,
      attempts: 0,
      timeoutMs,
      crawlChecksIncomplete,
      metricAvailability: existing.metricAvailability,
      fieldMetrics: existing.fieldMetrics,
      forceRefreshed: false,
    };
  }

  // 2. Enforce server-side Force Live Re-Audit cooldown (only on explicit forceRefresh)
  if (forceRefresh && cooldownMs > 0) {
    const memUntil = psiForceRefreshCooldown.get(cacheKey) || 0;
    const dbUntil =
      typeof options?.lastMeasuredMs === 'number' && options.lastMeasuredMs > 0
        ? options.lastMeasuredMs + cooldownMs
        : 0;
    const cooldownUntil = Math.max(memUntil, dbUntil);
    if (cooldownUntil > now) {
      const waitSeconds = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
      const waitMins = Math.floor(waitSeconds / 60);
      const remSecs = waitSeconds % 60;
      const waitLabel = waitMins > 0 ? `${waitMins}m ${remSecs}s` : `${waitSeconds}s`;
      throw new PageSpeedApiError(
        `Force Live Re-Audit cooldown active. Please wait ${waitLabel} before forcing another live ${strategy} check on this URL.`,
        {
          status: 429,
          code: 'FORCE_REFRESH_COOLDOWN',
          errorCategory: 'cooldown',
          keySource: keyCfg.source,
          retryAfter: new Date(cooldownUntil).toISOString(),
          retryAfterSeconds: waitSeconds,
          timeoutMs,
        }
      );
    }
  }

  // 3. Enforce server API key (strictly forbid anonymous or keyless requests)
  if (!keyCfg.apiKey) {
    throw new PageSpeedApiError(
      'PAGESPEED_API_KEY is not configured on the server. Anonymous or keyless PageSpeed Insights API requests are disabled.',
      {
        status: 503,
        code: 'PAGESPEED_KEY_MISSING',
        errorCategory: 'key_missing',
        keySource: 'none',
        timeoutMs,
      }
    );
  }

  // 4. Fail fast if daily quota OR temporary provider rate-limit cooldown is active
  const blocked = psiQuotaBlockedByKey.get(keyCfg.fingerprint);
  if (blocked && blocked.until > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((blocked.until - now) / 1000));
    throw new PageSpeedApiError(blocked.message, {
      status: 429,
      code: 'PAGESPEED_QUOTA_EXCEEDED',
      errorCategory: 'daily_quota',
      quotaExceeded: true,
      consumerProject: blocked.consumerProject || undefined,
      keySource: keyCfg.source,
      retryAfter: new Date(blocked.until).toISOString(),
      retryAfterSeconds,
      upstreamStatus: 429,
      timeoutMs,
    });
  }
  if (blocked) {
    psiQuotaBlockedByKey.delete(keyCfg.fingerprint);
  }

  const rateCooldown = psiRateLimitCooldownByKey.get(keyCfg.fingerprint);
  if (rateCooldown && rateCooldown.until > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((rateCooldown.until - now) / 1000));
    throw new PageSpeedApiError(rateCooldown.message, {
      status: 429,
      code: 'PAGESPEED_RATE_LIMITED',
      errorCategory: 'provider_rate_limit',
      quotaExceeded: false,
      consumerProject: rateCooldown.consumerProject || undefined,
      keySource: keyCfg.source,
      retryAfter: new Date(rateCooldown.until).toISOString(),
      retryAfterSeconds,
      upstreamStatus: 429,
      timeoutMs,
    });
  }
  if (rateCooldown) {
    psiRateLimitCooldownByKey.delete(keyCfg.fingerprint);
  }

  // 5. Deduplicate concurrent in-flight requests for the same owner + website + URL + strategy
  //    NEVER bypass in-flight protection even when forceRefresh is true, and isolate caller aborts.
  const existingInFlight = psiInFlight.get(cacheKey);
  if (existingInFlight) {
    existingInFlight.subscribers++;
    const res = await waitForInFlightWithCallerSignal(existingInFlight, options?.signal);
    const updatedCache = psiMemoryCache.get(cacheKey);
    const measuredAtIso = res.measuredAt || new Date(updatedCache?.cachedAt || Date.now()).toISOString();
    const measuredMs = Date.parse(measuredAtIso) || Date.now();
    return {
      snapshotId: res.snapshotId || updatedCache?.snapshotId,
      metrics: res.metrics,
      cached: false,
      cacheSource: 'live',
      cachedAt: measuredAtIso,
      measuredAt: measuredAtIso,
      retrievedAt: new Date().toISOString(),
      cacheExpiresAt: new Date(updatedCache?.expiresAt || measuredMs + PSI_CACHE_TTL_MS).toISOString(),
      keySource: keyCfg.source,
      durationMs: res.durationMs,
      upstreamStatus: res.upstreamStatus,
      attempts: res.attempts,
      timeoutMs: res.timeoutMs,
      crawlChecksIncomplete: res.crawlChecksIncomplete,
      metricAvailability: res.metricAvailability,
      fieldMetrics: res.fieldMetrics,
      forceRefreshed: forceRefresh,
    };
  }

  const internalController = new AbortController();

  const runLiveRequest = async (): Promise<LiveExecutionResult> => {
    const startedAt = Date.now();
    const psiUrl = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
    psiUrl.searchParams.set('url', normalizedUrl);
    psiUrl.searchParams.set('strategy', strategy);
    ['performance', 'seo', 'accessibility', 'best-practices'].forEach((cat) =>
      psiUrl.searchParams.append('category', cat)
    );
    psiUrl.searchParams.set('key', keyCfg.apiKey);

    // Reserve small headroom for persistence when an overall route deadline is supplied
    const routeDeadlineAt = options?.deadlineAt;
    const initialRouteWindow = routeDeadlineAt ? Math.max(0, routeDeadlineAt - startedAt) : totalBudgetMs;
    const persistenceReserveMs = routeDeadlineAt
      ? Math.min(4_000, Math.max(15, Math.floor(initialRouteWindow * 0.08)))
      : 0;
    const routeHardEnd =
      routeDeadlineAt !== undefined ? routeDeadlineAt - persistenceReserveMs : Number.POSITIVE_INFINITY;
    const engineHardEnd = startedAt + totalBudgetMs;
    const hardBudgetEnd = Math.min(engineHardEnd, routeHardEnd);
    const cappedByRouteDeadline = routeDeadlineAt !== undefined && routeHardEnd < engineHardEnd;

    const robotsRaceMs = Math.min(6_000, Math.max(100, Math.floor((hardBudgetEnd - startedAt) * 0.6)));
    let robotsTimer: ReturnType<typeof setTimeout> | undefined;
    let onRobotsAbort: (() => void) | undefined;
    const robotsTimeoutPromise = new Promise<null>((resolve) => {
      robotsTimer = setTimeout(() => resolve(null), robotsRaceMs);
      onRobotsAbort = () => {
        if (robotsTimer !== undefined) clearTimeout(robotsTimer);
        resolve(null);
      };
      internalController.signal.addEventListener('abort', onRobotsAbort, { once: true });
    });
    const robotsPromise = Promise.race([
      robotsImpl(parsedUrl).catch(() => null),
      robotsTimeoutPromise,
    ]).finally(() => {
      if (robotsTimer !== undefined) {
        clearTimeout(robotsTimer);
        robotsTimer = undefined;
      }
      if (onRobotsAbort) {
        internalController.signal.removeEventListener('abort', onRobotsAbort);
        onRobotsAbort = undefined;
      }
    });

    const maxAttempts = 2;
    const isShortTestBudget =
      totalBudgetMs < MIN_PSI_TIMEOUT_MS ||
      (routeDeadlineAt !== undefined && routeDeadlineAt - startedAt < MIN_PSI_TIMEOUT_MS);
    const minRetryThresholdMs = isShortTestBudget
      ? Math.max(40, Math.floor(totalBudgetMs * 0.35))
      : MIN_RETRY_BUDGET_MS;

    let psiJson: Record<string, any> = {};
    let finalUpstreamStatus = 200;
    let attemptsMade = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (internalController.signal.aborted) {
        throw new PageSpeedApiError(
          'PageSpeed Insights request was cancelled or exceeded its deadline.',
          {
            status: 504,
            code: 'PAGESPEED_API_ERROR',
            errorCategory: 'timeout',
            keySource: keyCfg.source,
            durationMs: Date.now() - startedAt,
            attempts: attemptsMade,
            timeoutMs,
            stage: 'endpoint_deadline',
          }
        );
      }

      const remainingExecutionMs = hardBudgetEnd - Date.now();
      if (remainingExecutionMs <= 0 || (attempt > 1 && remainingExecutionMs < minRetryThresholdMs)) {
        if (attempt === 1) {
          throw new PageSpeedApiError(
            'PageSpeed Insights execution budget exhausted before upstream attempt could start (504).',
            {
              status: 504,
              code: 'PAGESPEED_API_ERROR',
              errorCategory: 'timeout',
              keySource: keyCfg.source,
              durationMs: Date.now() - startedAt,
              attempts: attemptsMade,
              timeoutMs,
              stage: 'endpoint_deadline',
            }
          );
        }
        break;
      }

      const attemptCappedByRoute = cappedByRouteDeadline && remainingExecutionMs < timeoutMs;
      const attemptTimeoutMs = Math.max(25, Math.min(timeoutMs, remainingExecutionMs));
      attemptsMade = attempt;

      const attemptCtrl = new AbortController();
      const onInternalAbort = () => attemptCtrl.abort(internalController.signal.reason);
      internalController.signal.addEventListener('abort', onInternalAbort, { once: true });
      const timer = setTimeout(
        () => attemptCtrl.abort(new DOMException('PageSpeed attempt timeout', 'TimeoutError')),
        attemptTimeoutMs
      );

      let psiRes: Response;
      try {
        psiRes = await fetchImpl(psiUrl.toString(), { signal: attemptCtrl.signal });
      } catch (err) {
        clearTimeout(timer);
        internalController.signal.removeEventListener('abort', onInternalAbort);
        const totalDurationMs = Date.now() - startedAt;
        const isAbort =
          attemptCtrl.signal.aborted ||
          internalController.signal.aborted ||
          (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));
        const isRouteDeadlineAbort =
          internalController.signal.aborted || (isAbort && attemptCappedByRoute);
        const canRetryTransient =
          !isAbort &&
          !internalController.signal.aborted &&
          attempt < maxAttempts &&
          hardBudgetEnd - Date.now() >= minRetryThresholdMs;

        if (canRetryTransient) {
          console.warn(
            '[PageSpeed]',
            JSON.stringify({
              url: normalizedUrl,
              strategy,
              attempt,
              errorType: 'network_error',
              durationMs: totalDurationMs,
              retrying: true,
            })
          );
          await sleepImpl(Math.min(1000, Math.max(10, hardBudgetEnd - Date.now())), internalController.signal);
          continue;
        }

        const msg = isRouteDeadlineAbort
          ? 'PageSpeed Insights audit exceeded the overall request deadline (504). Existing saved snapshots remain intact — please try again shortly.'
          : isAbort
          ? `PageSpeed Insights API (${strategy}) timed out after ${Math.round(
              attemptTimeoutMs / 1000
            )} seconds. Existing saved snapshots remain preserved — please retry shortly.`
          : err instanceof Error
          ? err.message
          : 'Network error while contacting PageSpeed Insights API.';

        console.error(
          '[PageSpeed]',
          JSON.stringify({
            url: normalizedUrl,
            strategy,
            attempt,
            upstreamStatus: isAbort ? 504 : 502,
            durationMs: totalDurationMs,
            timeoutMs: attemptTimeoutMs,
          })
        );

        throw new PageSpeedApiError(sanitizePsiErrorMessage(msg, keyCfg.apiKey), {
          status: isAbort ? 504 : 502,
          code: 'PAGESPEED_API_ERROR',
          errorCategory: isAbort ? 'timeout' : 'api_error',
          keySource: keyCfg.source,
          upstreamStatus: isAbort ? 504 : 502,
          durationMs: totalDurationMs,
          attempts: attemptsMade,
          timeoutMs: attemptTimeoutMs,
          stage: isRouteDeadlineAbort ? 'endpoint_deadline' : undefined,
        });
      } finally {
        clearTimeout(timer);
        internalController.signal.removeEventListener('abort', onInternalAbort);
      }

      finalUpstreamStatus = psiRes.status;
      try {
        psiJson = (await psiRes.json()) as Record<string, any>;
      } catch {
        psiJson = {};
      }

      if (psiRes.ok && !psiJson?.error) {
        break;
      }

      const rawMessage = sanitizePsiErrorMessage(
        String(psiJson?.error?.message || `PageSpeed Insights API returned HTTP ${psiRes.status}.`),
        keyCfg.apiKey
      );
      const reason = String(psiJson?.error?.errors?.[0]?.reason || '');
      const totalDurationMs = Date.now() - startedAt;
      const retryAfterHeader = psiRes.headers?.get?.('retry-after');
      const parsedRetryAfterMs = parseRetryAfterMs(retryAfterHeader);

      // Distinguish daily quota exhaustion vs temporary provider burst rate limits
      const quotaOrRateType = classifyQuotaOrRateLimit(psiRes.status, rawMessage, reason);
      if (quotaOrRateType === 'daily_quota') {
        const consumerProject = extractConsumerProject(rawMessage);
        const dailyReset = getNextDailyResetTimestampMs();
        const blockedUntil =
          parsedRetryAfterMs && parsedRetryAfterMs > 60_000
            ? Math.min(Date.now() + 24 * 60 * 60 * 1000, Date.now() + parsedRetryAfterMs)
            : dailyReset;
        const retryAfterIso = new Date(blockedUntil).toISOString();
        const retryAfterSeconds = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
        const projectSuffix = consumerProject ? ` (Consumer project: ${consumerProject})` : '';
        const friendlyMessage = `Google PageSpeed Insights daily API quota exceeded for server key ${keyCfg.source}${projectSuffix}. Automatic retries are paused until quota resets or a new PAGESPEED_API_KEY is configured.`;

        psiQuotaBlockedByKey.set(keyCfg.fingerprint, {
          until: blockedUntil,
          message: friendlyMessage,
          consumerProject,
          keySource: keyCfg.source,
        });

        throw new PageSpeedApiError(friendlyMessage, {
          status: 429,
          code: 'PAGESPEED_QUOTA_EXCEEDED',
          errorCategory: 'daily_quota',
          quotaExceeded: true,
          consumerProject: consumerProject || undefined,
          keySource: keyCfg.source,
          retryAfter: retryAfterIso,
          retryAfterSeconds,
          upstreamStatus: psiRes.status,
          durationMs: totalDurationMs,
          attempts: attemptsMade,
          timeoutMs: attemptTimeoutMs,
        });
      }

      if (quotaOrRateType === 'provider_rate_limit') {
        const consumerProject = extractConsumerProject(rawMessage);
        const boundedCooldownMs =
          parsedRetryAfterMs !== null
            ? Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, parsedRetryAfterMs))
            : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
        const cooldownUntil = Date.now() + boundedCooldownMs;
        const retryAfterIso = new Date(cooldownUntil).toISOString();
        const retryAfterSeconds = Math.max(1, Math.ceil(boundedCooldownMs / 1000));
        const friendlyMessage = `Google PageSpeed Insights temporary rate limit reached. Live checks are paused for ${retryAfterSeconds}s while cached snapshots remain available.`;

        psiRateLimitCooldownByKey.set(keyCfg.fingerprint, {
          until: cooldownUntil,
          message: friendlyMessage,
          consumerProject,
          keySource: keyCfg.source,
        });

        throw new PageSpeedApiError(friendlyMessage, {
          status: 429,
          code: 'PAGESPEED_RATE_LIMITED',
          errorCategory: 'provider_rate_limit',
          quotaExceeded: false,
          consumerProject: consumerProject || undefined,
          keySource: keyCfg.source,
          retryAfter: retryAfterIso,
          retryAfterSeconds,
          upstreamStatus: psiRes.status,
          durationMs: totalDurationMs,
          attempts: attemptsMade,
          timeoutMs: attemptTimeoutMs,
        });
      }

      // Bounded retry ONLY for eligible transient upstream failures (408/500/502/503) when budget remains
      const retryDelayMs =
        parsedRetryAfterMs !== null
          ? Math.min(4_000, Math.max(200, parsedRetryAfterMs))
          : isShortTestBudget
          ? 25
          : 1_200;
      const remainingAfterError = hardBudgetEnd - Date.now() - retryDelayMs;
      if (
        isTransientHttpStatus(psiRes.status) &&
        attempt < maxAttempts &&
        remainingAfterError >= minRetryThresholdMs
      ) {
        console.warn(
          '[PageSpeed]',
          JSON.stringify({
            url: normalizedUrl,
            strategy,
            attempt,
            upstreamStatus: psiRes.status,
            durationMs: totalDurationMs,
            retrying: true,
          })
        );
        await sleepImpl(retryDelayMs, internalController.signal);
        continue;
      }

      console.error(
        '[PageSpeed]',
        JSON.stringify({
          url: normalizedUrl,
          strategy,
          attempt,
          upstreamStatus: psiRes.status,
          durationMs: totalDurationMs,
          retrying: false,
        })
      );

      const is503 = psiRes.status === 503;
      const retryAfterSecOut =
        parsedRetryAfterMs !== null && parsedRetryAfterMs > 0
          ? Math.min(300, Math.ceil(parsedRetryAfterMs / 1000))
          : undefined;
      throw new PageSpeedApiError(
        is503
          ? `Google PageSpeed Insights service is temporarily unavailable (503). Existing saved audits remain preserved — please try again shortly.`
          : rawMessage,
        {
          status: psiRes.status >= 400 && psiRes.status < 600 ? psiRes.status : 502,
          code: is503 ? 'PAGESPEED_PROVIDER_UNAVAILABLE' : 'PAGESPEED_API_ERROR',
          errorCategory: is503 ? 'provider_unavailable' : psiRes.status === 504 ? 'timeout' : 'api_error',
          keySource: keyCfg.source,
          upstreamStatus: psiRes.status,
          retryAfter: retryAfterSecOut ? new Date(Date.now() + retryAfterSecOut * 1000).toISOString() : undefined,
          retryAfterSeconds: retryAfterSecOut,
          durationMs: totalDurationMs,
          attempts: attemptsMade,
          timeoutMs: attemptTimeoutMs,
        }
      );
    }

    const totalDurationMs = Date.now() - startedAt;
    const robotsMeta = await robotsPromise;
    const { robotsStatus, sitemapStatus, crawlChecksIncomplete } = formatRobotsAndSitemapStatus(robotsMeta);

    const { payload, metricAvailability, fieldMetrics } = extractLighthouseAndCruxMetrics(
      psiJson,
      normalizedUrl,
      strategy,
      robotsStatus,
      sitemapStatus,
      keyCfg.source,
      finalUpstreamStatus,
      totalDurationMs,
      attemptsMade,
      timeoutMs
    );

    const measuredTimeMs = Date.now();
    let measuredAtIso = new Date(measuredTimeMs).toISOString();
    let snapshotId: string | undefined;

    if (options?.persistFn) {
      const persisted = await options.persistFn({
        metrics: payload,
        durationMs: totalDurationMs,
        measuredAt: measuredAtIso,
        metricAvailability,
        crawlChecksIncomplete,
      });
      snapshotId = persisted.id;
      if (persisted.measuredAt) {
        measuredAtIso = persisted.measuredAt;
      }
    }

    const cachedAtMs = Date.parse(measuredAtIso) || measuredTimeMs;
    psiMemoryCache.set(cacheKey, {
      cachedAt: cachedAtMs,
      expiresAt: cachedAtMs + PSI_CACHE_TTL_MS,
      snapshotId,
      crawlChecksIncomplete,
      metricAvailability,
      fieldMetrics,
      payload,
    });
    if (cooldownMs > 0) {
      psiForceRefreshCooldown.set(cacheKey, cachedAtMs + cooldownMs);
    }
    pruneCacheIfNeeded();

    console.info(
      '[PageSpeed]',
      JSON.stringify({
        url: normalizedUrl,
        strategy,
        upstreamStatus: finalUpstreamStatus,
        durationMs: totalDurationMs,
        attempts: attemptsMade,
        performanceScore: payload.performanceScore,
        seoScore: payload.seoScore,
        forceRefresh,
      })
    );

    return {
      snapshotId,
      metrics: payload,
      measuredAt: measuredAtIso,
      durationMs: totalDurationMs,
      upstreamStatus: finalUpstreamStatus,
      attempts: attemptsMade,
      timeoutMs,
      crawlChecksIncomplete,
      metricAvailability,
      fieldMetrics,
    };
  };

  const entry: InFlightEntry = {
    subscribers: 1,
    internalController,
    promise: Promise.resolve().then(runLiveRequest),
  };
  entry.promise = entry.promise.finally(() => {
    if (psiInFlight.get(cacheKey) === entry) {
      psiInFlight.delete(cacheKey);
    }
  });
  psiInFlight.set(cacheKey, entry);

  const liveRes = await waitForInFlightWithCallerSignal(entry, options?.signal);
  const saved = psiMemoryCache.get(cacheKey);
  const measuredAtIso = liveRes.measuredAt || new Date(saved?.cachedAt || Date.now()).toISOString();
  const measuredMs = Date.parse(measuredAtIso) || Date.now();
  return {
    snapshotId: liveRes.snapshotId || saved?.snapshotId,
    metrics: liveRes.metrics,
    cached: false,
    cacheSource: 'live',
    cachedAt: measuredAtIso,
    measuredAt: measuredAtIso,
    retrievedAt: new Date().toISOString(),
    cacheExpiresAt: new Date(saved?.expiresAt || measuredMs + PSI_CACHE_TTL_MS).toISOString(),
    keySource: keyCfg.source,
    durationMs: liveRes.durationMs,
    upstreamStatus: liveRes.upstreamStatus,
    attempts: liveRes.attempts,
    timeoutMs: liveRes.timeoutMs,
    crawlChecksIncomplete: liveRes.crawlChecksIncomplete,
    metricAvailability: liveRes.metricAvailability,
    fieldMetrics: liveRes.fieldMetrics,
    forceRefreshed: forceRefresh,
  };
}

import crypto from 'node:crypto';
import express from 'express';
import {
  HTML_PARSE_MAX_BYTES,
  loadSafeHtml,
} from './safeHtml.ts';
import { type GoogleGenAI, Type } from '@google/genai';
import {
  GeminiClassifiedError,
  extractGeminiError,
  generateGeminiContentWithFallback,
  getConfiguredGeminiModels,
  parseAndValidateGeminiJson,
} from './gemini.ts';
import {
  listAvailableGenerateContentModels,
  requireDiagnosticAdmin,
  runGeminiAvailabilityDiagnostic,
} from './geminiDiagnostic.ts';
import {
  FirestoreRestError,
  fsCreateDoc,
  fsDeleteDoc,
  fsGetDoc,
  fsGetDocWithMeta,
  fsQueryByOwner,
  fsQueryByOwnerPaginated,
  fsUpdateDoc,
  fsWriteSyncLog,
  getFirebaseConfig,
  getPublicFirebaseClientConfig,
  isFirestoreConcurrencyMetadataError,
  isFirestoreConflictError,
  isValidFirestoreTimestamp,
  requireFirebaseAuth,
} from './firebaseAuth.ts';
import {
  FirebaseAdminError,
  getFirebaseAdminStatus,
  type FirebaseAdminRuntimeOptions,
} from './firebaseAdmin.ts';
import {
  VaultError,
  type VaultAadContext,
  type VaultRuntimeOptions,
  decryptSecrets,
  decryptSecretsWithMeta,
  encryptSecrets,
  getCiphertextVersion,
  hasDedicatedEncryptionKey,
  isVaultConfigurationValid,
  isVaultV2WritesFlagEnabled,
} from './cryptoVault.ts';
import {
  WpCredentialStoreError,
  type WpCredentialStorageRuntimeOptions,
  deleteWebsiteServerAuthoritative,
  disconnectAuthorizedConnection,
  getWpCredentialStorageStatus,
  preflightAuthoritativeMaintenanceForWrite,
  readAuthorizedConnection,
  resolveWpCredentialStorageMode,
  saveAuthorizedConnection,
  updateConnectionStatusAfterImport,
} from './wpCredentialStore.ts';
import {
  CredentialMaintenanceError,
  assertConfiguredMaintenanceAllowsWrites,
  getCredentialMaintenanceStatus,
  type CredentialMaintenanceOptions,
} from './credentialMaintenance.ts';
import {
  crawlEntireSite,
  inspectPageRaw,
  inspectRobotsAndSitemap,
  validatePublicHttpUrl,
} from './crawler.ts';
import {
  PSI_CACHE_TTL_MS,
  PageSpeedApiError,
  computeStoredSnapshotMetricAvailability,
  fetchPageSpeedWithCache,
  formatRobotsAndSitemapStatus,
  getPageSpeedKeyConfig,
  getPsiQuotaStatus,
  isRobotsOrSitemapStatusIncomplete,
  normalizePsiUrl,
} from './pagespeed.ts';
import {
  type DetectedSeoPlugin,
  type RemoteEntitySnapshot,
  type WpEntityType,
  type WpSecrets,
  fetchRemoteEntitySnapshot,
  importWordPressCatalog,
  pushChangeToWordPress,
  verifyWordPressConnection,
} from './wordpress.ts';
import {
  COUNTRY_TARGETS,
  LANGUAGE_TARGETS,
  fetchVerifiedKeywordMetrics,
  getKeywordProvidersStatus,
} from './keywordProviders.ts';
import {
  getDraftFieldValue,
  getEligibleWritableApplyFields,
  getWritableFieldsForTarget,
  isFieldNoChangeRequired,
  isLegacyDraftWithoutFieldApprovals,
} from '../src/lib/onpageSeo.ts';
import type {
  FieldDecision,
  OptimizationDraftFields,
  OptimizationFieldKey,
  OriginalValueSource,
  WritableOptimizationFieldKey,
} from '../src/types/index.ts';
import {
  type ArticleWriterDeps,
  registerArticleWriterRoutes,
} from './articleWriter.ts';
import {
  type ContentCalendarDeps,
  registerContentCalendarRoutes,
} from './contentCalendar.ts';
import {
  type ContentManagementDeps,
  registerContentManagementRoutes,
} from './contentManagement.ts';
import {
  type CopilotDeps,
  registerCopilotRoutes,
} from './copilot.ts';
import {
  type SearchConsoleDeps,
  registerSearchConsoleRoutes,
} from './searchConsole.ts';
import {
  type ContentRefreshDeps,
  registerContentRefreshRoutes,
} from './contentRefresh.ts';
import {
  type InternalLinkingDeps,
  registerInternalLinkingRoutes,
} from './internalLinking.ts';
import {
  type ContentGapDeps,
  registerContentGapRoutes,
} from './contentGap.ts';

// Process-local sliding-window rate limiter.
// LIMITATION (Distributed Serverless / Vercel): Each warm serverless instance maintains its own
// in-memory Map, and cold starts reset counters. For strict global enforcement across instances,
// pair this layer with edge/distributed rate limiting (e.g., Vercel Firewall/WAF rules or
// Upstash Redis / Vercel KV sliding-window counters) once approved for production.
const MAX_RATE_BUCKETS = 3000;

interface RateBucketEntry {
  timestamps: number[];
  expiresAt: number;
}

export function resolveTrustProxySetting(env: NodeJS.ProcessEnv = process.env): number | false {
  const raw = env.TRUST_PROXY_HOPS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (trimmed !== '') {
      if (!/^[0-5]$/.test(trimmed)) {
        return false;
      }
      const parsed = Number(trimmed);
      return parsed === 0 ? false : parsed;
    }
  }
  return env.VERCEL ? 1 : false;
}

export function resolveClientIp(req: express.Request): string {
  // Rely on Express req.ip (derived safely using the configured `trust proxy` hop count)
  // rather than blindly reading the client-controllable leftmost X-Forwarded-For entry.
  const expressIp = typeof req.ip === 'string' ? req.ip.trim() : '';
  if (expressIp) return expressIp;
  const socketIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.trim() : '';
  return socketIp || 'unknown';
}

export function pruneRateBuckets(
  buckets: Map<string, RateBucketEntry>,
  now: number,
  maxBuckets = MAX_RATE_BUCKETS
): void {
  if (buckets.size <= maxBuckets) return;
  for (const [k, entry] of buckets.entries()) {
    if (entry.expiresAt <= now) {
      buckets.delete(k);
    }
  }
  // If still above cap after removing expired entries, evict oldest entries (insertion/LRU order)
  // instead of wiping the entire Map and resetting active limiters globally.
  while (buckets.size > maxBuckets) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

export function createRateLimiter(
  limit: number,
  windowMs: number,
  scope = 'default',
  options?: { buckets?: Map<string, RateBucketEntry>; maxBuckets?: number; nowFn?: () => number }
) {
  const buckets = options?.buckets ?? new Map<string, RateBucketEntry>();
  const maxBuckets = options?.maxBuckets ?? MAX_RATE_BUCKETS;
  const nowFn = options?.nowFn ?? Date.now;

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = resolveClientIp(req);
    const uid = req.firebaseAuth?.uid || ip;
    const key = `${scope}:${req.path}:${uid}`;
    const now = nowFn();
    const existing = buckets.get(key);
    const recent = existing ? existing.timestamps.filter((ts) => now - ts < windowMs) : [];
    if (recent.length >= limit) {
      const oldestRecent = recent[0] ?? now;
      const newestRecent = recent[recent.length - 1] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestRecent + windowMs - now) / 1000));
      // Refresh LRU position while keeping expiresAt anchored to the newest valid timestamp.
      buckets.delete(key);
      buckets.set(key, { timestamps: recent, expiresAt: newestRecent + windowMs });
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'Too many requests. Please wait a moment and try again.',
        code: 'APP_RATE_LIMITED',
        retryAfterSeconds,
      });
      return;
    }
    recent.push(now);
    const newestRecent = recent[recent.length - 1] ?? now;
    buckets.delete(key);
    buckets.set(key, { timestamps: recent, expiresAt: newestRecent + windowMs });
    pruneRateBuckets(buckets, now, maxBuckets);
    next();
  };
}

function makeDocId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function isoDateDaysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function stripAngleBracketTagsLinear(input: string): string {
  const out: string[] = [];
  let inTag = false;
  let tagDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '<') {
      inTag = true;
      tagDepth += 1;
      out.push(' ');
      continue;
    }
    if (ch === '>' && inTag) {
      tagDepth = Math.max(0, tagDepth - 1);
      if (tagDepth === 0) inTag = false;
      out.push(' ');
      continue;
    }
    if (!inTag) {
      out.push(ch);
    }
  }
  return out.join('');
}

export function stripHtmlToText(input: unknown, maxLen: number): string {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (!/[<>]/.test(raw)) {
    return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }
  const boundedInput =
    Buffer.byteLength(raw, 'utf8') > HTML_PARSE_MAX_BYTES.fragmentHtml
      ? raw.slice(0, Math.min(raw.length, HTML_PARSE_MAX_BYTES.fragmentHtml))
      : raw;
  try {
    const $ = loadSafeHtml(boundedInput, {
      maxBytes: HTML_PARSE_MAX_BYTES.fragmentHtml,
      label: 'HTML fragment',
    });
    $('script, style, noscript, svg').remove();
    const text = $.text().replace(/\s+/g, ' ').trim();
    return text.slice(0, maxLen);
  } catch {
    return stripAngleBracketTagsLinear(boundedInput)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }
}

export interface OptimizeOnPageInput {
  entityType?: string;
  targetUrl: string;
  targetKeyword?: string;
  currentTitle?: string;
  currentTitleSource?: OriginalValueSource;
  currentDescription?: string;
  currentDescriptionSource?: OriginalValueSource;
  currentShortDescription?: string;
  currentShortDescriptionSource?: OriginalValueSource;
  currentSeoTitle?: string;
  currentSeoTitleSource?: OriginalValueSource;
  currentSeoDescription?: string;
  currentSeoDescriptionSource?: OriginalValueSource;
  currentFocusKeyword?: string;
  currentFocusKeywordSource?: OriginalValueSource;
  missingAltCount?: number;
  siteInventory?: Array<{ title: string; url: string }>;
}

export const OPTIMIZE_ENDPOINT_DEADLINE_MS = 51_000;
export const PAGESPEED_ENDPOINT_DEADLINE_MS = 110_000;

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export async function runOnPageSeoOptimization(
  input: OptimizeOnPageInput,
  deps: {
    correlationId?: string;
    client?: GoogleGenAI;
    inspectPageFn?: typeof inspectPageRaw;
    deadlineAt?: number;
    deadlineSignal?: AbortSignal;
    totalEndpointBudgetMs?: number;
  } = {}
) {
  const correlationId = deps.correlationId?.trim() || crypto.randomUUID().slice(0, 8);
  const inspectFn = deps.inspectPageFn ?? inspectPageRaw;
  const targetUrl = input.targetUrl;

  if (deps.deadlineSignal?.aborted) {
    throw new GeminiClassifiedError({
      status: 504,
      apiStatus: 'ENDPOINT_DEADLINE_EXCEEDED',
      message: 'On-Page SEO optimization exceeded the overall request deadline (504). Please try again shortly.',
      retryable: false,
      canFallback: false,
      isQuotaExhausted: false,
      correlationId,
    });
  }

  const normalizedEntityType = String(input.entityType || 'page').toLowerCase();
  const isUrlTarget = normalizedEntityType === 'url';

  const providedTitle = String(input.currentTitle || '').trim().slice(0, 300);
  const providedSeoTitle = String(input.currentSeoTitle || '').trim().slice(0, 300);
  const providedSeoDescription = String(input.currentSeoDescription || '').trim().slice(0, 600);
  const providedShortDesc = String(input.currentShortDescription || '').trim().slice(0, 5000);
  const providedDesc = String(input.currentDescription || '').trim().slice(0, 25000);
  const providedFocusKw = String(input.currentFocusKeyword || '').trim().slice(0, 200);

  const cleanTitle = stripHtmlToText(providedTitle, 220);
  const cleanSeoTitle = stripHtmlToText(providedSeoTitle, 220);
  const cleanSeoDescription = stripHtmlToText(providedSeoDescription, 400);
  const cleanShortDesc = stripHtmlToText(providedShortDesc, 400);
  const cleanDesc = stripHtmlToText(providedDesc, 1200);
  const effectiveKeyword = stripHtmlToText(input.targetKeyword || cleanTitle || cleanSeoTitle, 160);

  // Conditionally enrich context only when metadata/body is sparse, with a true 3.5s abort deadline
  let liveTitle = '';
  let liveMetaDesc = '';
  let liveExcerpt = '';
  let liveH1 = '';
  let missingImgSample: string[] = [];
  let crawlMs = 0;
  let liveCrawlOutcome: 'not_needed' | 'succeeded' | 'failed' = 'not_needed';
  const seoTitleExplicitlyKnownEmpty = input.currentSeoTitleSource === 'known_empty';
  const seoDescExplicitlyKnownEmpty = input.currentSeoDescriptionSource === 'known_empty';
  const missingSeoTitle = !cleanSeoTitle && !seoTitleExplicitlyKnownEmpty;
  const missingSeoDesc =
    !cleanSeoDescription &&
    !seoDescExplicitlyKnownEmpty &&
    (input.currentSeoDescription !== undefined ||
      input.currentSeoDescriptionSource === 'unavailable' ||
      isUrlTarget);
  const needsLiveCrawl =
    cleanDesc.length < 120 || !cleanTitle || missingSeoTitle || missingSeoDesc;
  if (needsLiveCrawl) {
    const crawlStart = Date.now();
    const crawlTimeoutMs =
      deps.deadlineAt !== undefined
        ? Math.max(250, Math.min(3500, deps.deadlineAt - Date.now()))
        : 3500;
    try {
      const raw = await raceWithAbort(
        inspectFn(targetUrl, 0, crawlTimeoutMs),
        deps.deadlineSignal
      );
      liveTitle = stripHtmlToText(raw.page.title, 300);
      liveMetaDesc = stripHtmlToText(raw.page.metaDescription, 600);
      liveExcerpt = stripHtmlToText(raw.page.bodyExcerpt, 900);
      liveH1 = stripHtmlToText(raw.page.h1, 300);
      missingImgSample = (raw.page.imageAltsMissingSample || []).slice(0, 3);
      liveCrawlOutcome = 'succeeded';
    } catch {
      if (deps.deadlineSignal?.aborted) {
        throw new GeminiClassifiedError({
          status: 504,
          apiStatus: 'ENDPOINT_DEADLINE_EXCEEDED',
          message: 'On-Page SEO optimization exceeded the overall request deadline (504). Please try again shortly.',
          retryable: false,
          canFallback: false,
          isQuotaExhausted: false,
          correlationId,
        });
      }
      liveCrawlOutcome = 'failed';
      // Fallback cleanly to provided fields when live fetch times out or is blocked
    } finally {
      crawlMs = Date.now() - crawlStart;
    }
  }

  // Resolve exact original values & source attribution without ever substituting <title> for missing H1
  const resolvedTitle = cleanTitle || liveH1 || '';
  const resolvedTitleSource: OriginalValueSource = cleanTitle
    ? input.currentTitleSource || (isUrlTarget ? 'html_h1' : 'wp_entity_title')
    : liveH1
    ? 'html_h1'
    : input.currentTitleSource === 'known_empty' || liveCrawlOutcome === 'succeeded'
    ? 'known_empty'
    : 'unavailable';

  const resolvedSeoTitle = cleanSeoTitle || liveTitle || '';
  const resolvedSeoTitleSource: OriginalValueSource = cleanSeoTitle
    ? input.currentSeoTitleSource || (isUrlTarget ? 'html_title' : 'rank_math_meta')
    : liveTitle
    ? 'html_title'
    : liveCrawlOutcome === 'succeeded'
    ? 'known_empty'
    : input.currentSeoTitleSource === 'known_empty'
    ? 'known_empty'
    : 'unavailable';

  const resolvedSeoDescription = cleanSeoDescription || liveMetaDesc || '';
  const resolvedSeoDescriptionSource: OriginalValueSource = cleanSeoDescription
    ? input.currentSeoDescriptionSource || (isUrlTarget ? 'html_meta_description' : 'rank_math_meta')
    : liveMetaDesc
    ? 'html_meta_description'
    : liveCrawlOutcome === 'succeeded'
    ? 'known_empty'
    : input.currentSeoDescriptionSource === 'known_empty'
    ? 'known_empty'
    : 'unavailable';

  const resolvedShortDescription = providedShortDesc || '';
  const resolvedShortDescriptionSource: OriginalValueSource = providedShortDesc
    ? input.currentShortDescriptionSource || 'wp_entity_excerpt'
    : isUrlTarget
    ? 'unavailable'
    : input.currentShortDescriptionSource || 'known_empty';

  const resolvedDescription = providedDesc || liveExcerpt || '';
  const resolvedDescriptionSource: OriginalValueSource = providedDesc
    ? input.currentDescriptionSource || 'wp_entity_content'
    : liveExcerpt
    ? 'html_body_excerpt'
    : liveCrawlOutcome === 'succeeded'
    ? 'known_empty'
    : 'unavailable';

  const resolvedFocusKeyword = providedFocusKw || '';
  const resolvedFocusKeywordSource: OriginalValueSource = providedFocusKw
    ? input.currentFocusKeywordSource || 'rank_math_meta'
    : isUrlTarget
    ? 'unavailable'
    : input.currentFocusKeywordSource || 'known_empty';

  const bodyContext = cleanDesc || liveExcerpt || 'No body copy provided';
  const inventoryList = (Array.isArray(input.siteInventory) ? input.siteInventory : [])
    .filter((i) => i?.url && i?.title && i.url !== targetUrl)
    .slice(0, 6);

  const includeShortDesc = normalizedEntityType === 'product' || cleanShortDesc.length > 0;
  const configuredModels = getConfiguredGeminiModels();

  const schemaProperties: Record<string, { type: Type; items?: Record<string, unknown> }> = {
    focusKeyword: { type: Type.STRING },
    optimizedTitle: { type: Type.STRING },
    optimizedSeoTitle: { type: Type.STRING },
    optimizedSeoDescription: { type: Type.STRING },
    ...(includeShortDesc ? { optimizedShortDescription: { type: Type.STRING } } : {}),
    optimizedDescription: { type: Type.STRING },
    headingSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
    imageAltSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
    faqs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          question: { type: Type.STRING },
          answer: { type: Type.STRING },
        },
        required: ['question', 'answer'],
      },
    },
    aiNotes: { type: Type.STRING },
  };

  const schemaRequired = [
    'focusKeyword',
    'optimizedTitle',
    'optimizedSeoTitle',
    'optimizedSeoDescription',
    ...(includeShortDesc ? ['optimizedShortDescription'] : []),
    'optimizedDescription',
    'headingSuggestions',
    'imageAltSuggestions',
    'faqs',
    'aiNotes',
  ];

  if (inventoryList.length > 0) {
    schemaProperties.internalLinksSuggested = {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          anchorText: { type: Type.STRING },
          targetUrl: { type: Type.STRING },
          reason: { type: Type.STRING },
        },
        required: ['anchorText', 'targetUrl', 'reason'],
      },
    };
    schemaRequired.push('internalLinksSuggested');
  }

  const allowedUrls = new Set(inventoryList.map((i) => i.url));

  const endpointRemainingMs =
    deps.deadlineAt !== undefined ? deps.deadlineAt - Date.now() : undefined;
  const remainingEndpointBudgetMs =
    endpointRemainingMs !== undefined ? Math.max(0, endpointRemainingMs - 500) : 46_000;
  const geminiBudgetMs = Math.min(46_000, remainingEndpointBudgetMs);
  const enforceMinGeminiBudgetFloor =
    deps.totalEndpointBudgetMs === undefined || deps.totalEndpointBudgetMs >= 10_000;
  if (
    deps.deadlineSignal?.aborted ||
    (endpointRemainingMs !== undefined && endpointRemainingMs <= 0) ||
    (enforceMinGeminiBudgetFloor &&
      endpointRemainingMs !== undefined &&
      remainingEndpointBudgetMs < 10_000)
  ) {
    throw new GeminiClassifiedError({
      status: 504,
      apiStatus: 'ENDPOINT_DEADLINE_EXCEEDED',
      message: 'On-Page SEO optimization exceeded the overall request deadline (504). Please try again shortly.',
      retryable: false,
      canFallback: false,
      isQuotaExhausted: false,
      correlationId,
    });
  }

  const generationResult = await generateGeminiContentWithFallback({
    operation: 'seo_optimize',
    endpoint: '/api/ai/optimize',
    correlationId,
    client: deps.client,
    primaryModel: configuredModels.primaryModel,
    fallbackModels: configuredModels.fallbackModels,
    preferLowThinking: true,
    perCallTimeoutMs: 22_000,
    totalBudgetMs: geminiBudgetMs,
    maxPrimaryAttempts: 1,
    maxFallbackAttempts: 1,
    contents: `Optimize on-page SEO for this ${input.entityType || 'page'}:
URL: ${targetUrl}
Focus Keyword: "${effectiveKeyword}"
Current Page/Product Title: "${resolvedTitle || 'Not set'}"
Current H1: "${liveH1 || (resolvedTitleSource === 'html_h1' ? resolvedTitle : 'Not set')}"
Current SEO Meta Title: "${resolvedSeoTitle || 'Not set'}"
Current SEO Meta Description: "${resolvedSeoDescription || 'Not set'}"${
      includeShortDesc ? `\nShort Summary: "${cleanShortDesc || 'None'}"` : ''
    }
Page Excerpt: "${bodyContext.slice(0, 900)}"
Missing Image Alts: ${Number(input.missingAltCount) || 0}${
      missingImgSample.length ? ` (${missingImgSample.join(', ')})` : ''
    }${
      inventoryList.length > 0
        ? `\nAvailable Internal Pages (suggest up to 3 links using ONLY these exact URLs):\n${inventoryList
            .map((item) => `- ${stripHtmlToText(item.title, 70)}: ${item.url}`)
            .join('\n')}`
        : ''
    }

Rules:
- optimizedSeoTitle: 50-60 chars, high CTR, include focus keyword.
- optimizedSeoDescription: 135-155 chars with clear benefit and CTA.
- optimizedDescription: clean semantic HTML (<p>, <h2>, <ul>, <li>), 600-1,200 chars, natural keyword placement.
- headingSuggestions: 3-4 concise H2/H3 improvements.
- imageAltSuggestions: up to 3 descriptive alt texts (or [] if 0 missing).
- faqs: 2 concise high-intent Q&A items.
- aiNotes: 1-2 concise sentences explaining key improvements.`,
    config: {
      ...(deps.deadlineSignal ? { abortSignal: deps.deadlineSignal } : {}),
      systemInstruction:
        'You are an on-page SEO specialist. Return strictly valid JSON matching the schema. Be concise and never invent internal URLs.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: schemaProperties,
        required: schemaRequired,
      },
    },
    parseResponse: (resp) =>
      parseAndValidateGeminiJson(resp.text, (obj) => {
        const title = String(obj.optimizedTitle || cleanTitle || '').trim();
        const seoTitle = String(obj.optimizedSeoTitle || '').trim();
        const seoDesc = String(obj.optimizedSeoDescription || '').trim();
        const bodyDesc = String(obj.optimizedDescription || '').trim();
        if (!title || !seoTitle || !seoDesc || !bodyDesc) {
          throw new GeminiClassifiedError({
            status: 502,
            apiStatus: 'INVALID_RESPONSE',
            message: 'Gemini AI returned incomplete on-page SEO optimization fields.',
            retryable: true,
            canFallback: true,
            isQuotaExhausted: false,
          });
        }

        const rawLinks = Array.isArray(obj.internalLinksSuggested)
          ? obj.internalLinksSuggested
          : [];
        const internalLinksSuggested = rawLinks
          .filter(
            (l): l is { anchorText: string; targetUrl: string; reason: string } =>
              Boolean(
                l &&
                  typeof l === 'object' &&
                  'targetUrl' in l &&
                  l.targetUrl &&
                  allowedUrls.has(String(l.targetUrl))
              )
          )
          .map((l) => ({
            anchorText: String(l.anchorText || '').trim().slice(0, 140),
            targetUrl: String(l.targetUrl).trim(),
            reason: String(l.reason || '').trim().slice(0, 260),
          }))
          .filter((l) => l.anchorText && l.targetUrl)
          .slice(0, 6);

        const rawFaqs = Array.isArray(obj.faqs) ? obj.faqs : [];
        const faqs = rawFaqs
          .filter(
            (f): f is { question: string; answer: string } =>
              Boolean(
                f &&
                  typeof f === 'object' &&
                  'question' in f &&
                  'answer' in f &&
                  f.question &&
                  f.answer
              )
          )
          .map((f) => ({
            question: String(f.question).trim(),
            answer: String(f.answer).trim(),
          }))
          .slice(0, 5);

        return {
          focusKeyword: String(obj.focusKeyword || effectiveKeyword).trim(),
          optimizedTitle: title,
          optimizedSeoTitle: seoTitle,
          optimizedSeoDescription: seoDesc,
          optimizedShortDescription: String(
            obj.optimizedShortDescription ?? cleanShortDesc ?? ''
          ).trim(),
          optimizedDescription: bodyDesc,
          headingSuggestions: Array.isArray(obj.headingSuggestions)
            ? obj.headingSuggestions.map((h) => String(h || '').trim()).filter(Boolean).slice(0, 8)
            : [],
          imageAltSuggestions: Array.isArray(obj.imageAltSuggestions)
            ? obj.imageAltSuggestions.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 8)
            : [],
          faqs,
          internalLinksSuggested,
          aiNotes: String(obj.aiNotes || '').trim(),
        };
      }),
  });

  const parsed = generationResult.parsed;
  const faqSchemaObj =
    parsed.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: parsed.faqs.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: {
              '@type': 'Answer',
              text: f.answer,
            },
          })),
        }
      : null;

  if (deps.deadlineSignal?.aborted) {
    throw new GeminiClassifiedError({
      status: 504,
      apiStatus: 'ENDPOINT_DEADLINE_EXCEEDED',
      message: 'On-Page SEO optimization exceeded the overall request deadline (504). Please try again shortly.',
      retryable: false,
      canFallback: false,
      isQuotaExhausted: false,
      correlationId,
    });
  }

  return {
    focusKeyword: parsed.focusKeyword.slice(0, 200),
    optimizedDraft: {
      title: parsed.optimizedTitle.slice(0, 300),
      seoTitle: parsed.optimizedSeoTitle.slice(0, 300),
      seoDescription: parsed.optimizedSeoDescription.slice(0, 600),
      shortDescription: parsed.optimizedShortDescription.slice(0, 5000),
      description: parsed.optimizedDescription.slice(0, 20000),
      headingSuggestions: parsed.headingSuggestions,
      imageAltSuggestions: parsed.imageAltSuggestions,
    },
    internalLinksSuggested: parsed.internalLinksSuggested,
    faqSchemaJson: faqSchemaObj ? JSON.stringify(faqSchemaObj, null, 2).slice(0, 12000) : '',
    aiNotes: parsed.aiNotes.slice(0, 2000),
    resolvedOriginals: {
      title: resolvedTitle,
      seoTitle: resolvedSeoTitle,
      seoDescription: resolvedSeoDescription,
      shortDescription: resolvedShortDescription,
      description: resolvedDescription,
      focusKeyword: resolvedFocusKeyword,
    },
    originalSources: {
      title: resolvedTitleSource,
      seoTitle: resolvedSeoTitleSource,
      seoDescription: resolvedSeoDescriptionSource,
      shortDescription: resolvedShortDescriptionSource,
      description: resolvedDescriptionSource,
      focusKeyword: resolvedFocusKeywordSource,
    },
    correlationId: generationResult.correlationId,
    meta: {
      modelUsed: generationResult.modelUsed,
      step1Model: generationResult.modelUsed,
      step2Model: generationResult.modelUsed,
      fallbackUsed: generationResult.fallbackUsed,
      correlationId: generationResult.correlationId,
      durationMs: generationResult.durationMs,
      crawlMs,
      attemptsSummary: generationResult.attemptsSummary,
    },
  };
}

export interface WpApplyDeps {
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsDeleteDoc?: typeof fsDeleteDoc;
  fsWriteSyncLog?: typeof fsWriteSyncLog;
  decryptSecrets?: typeof decryptSecrets;
  decryptSecretsWithMeta?: typeof decryptSecretsWithMeta;
  encryptSecrets?: typeof encryptSecrets;
  verifyWordPressConnection?: typeof verifyWordPressConnection;
  importWordPressCatalog?: typeof importWordPressCatalog;
  getFirebaseConfig?: typeof getFirebaseConfig;
  fetchRemoteEntitySnapshot?: typeof fetchRemoteEntitySnapshot;
  pushChangeToWordPress?: typeof pushChangeToWordPress;
  inspectPageRaw?: typeof inspectPageRaw;
}

export interface CreateAppOptions {
  optimizeEndpointDeadlineMs?: number;
  pagespeedEndpointDeadlineMs?: number;
  pagespeedForceRefreshCooldownMs?: number;
  pagespeedFetchFn?: typeof fetch;
  pagespeedRobotsFn?: typeof inspectRobotsAndSitemap;
  wpApplyDeps?: WpApplyDeps;
  /**
   * Fail-closed default is `false` until server-authoritative audit storage
   * (e.g., Firebase Admin SDK service account + server-only operation log)
   * replaces user-token Firestore writes. Enabled only in isolated tests.
   */
  wpLivePublishingEnabled?: boolean;
  /**
   * Fail-closed migration activation gate. Default is `false` (or from
   * VAULT_V2_WRITES_ENABLED env). Even when true, v2 writes remain gated
   * behind valid CREDENTIALS_ENCRYPTION_KEY and server-authoritative storage prerequisites.
   */
  vaultV2WritesEnabled?: boolean;
  /**
   * Indicates whether server-authoritative credential storage prerequisites
   * (Admin SDK + client write lock) are verified active. Remains false in
   * production in Phase B; overridable only in isolated tests.
   */
  vaultServerAuthoritativeReady?: boolean;
  /** Isolated test overrides for vault key configuration without mutating process.env. */
  vaultRuntimeOptions?: VaultRuntimeOptions;
  /** Isolated test overrides for Firebase Admin SDK status/config without mutating process.env. */
  firebaseAdminRuntimeOptions?: FirebaseAdminRuntimeOptions;
  /** Isolated test overrides for WordPress server-authoritative credential storage. */
  wpCredentialStorageOptions?: WpCredentialStorageRuntimeOptions;
  /** Isolated test overrides for durable credential maintenance state reporting/gating. */
  maintenanceOptions?: CredentialMaintenanceOptions;
  /** Isolated test overrides for AI Article Writer endpoints. */
  articleDeps?: ArticleWriterDeps;
  /** Isolated test overrides for SEO Content Calendar endpoints. */
  calendarDeps?: ContentCalendarDeps;
  /** Isolated test overrides for Content Management & Publishing Workflow endpoints. */
  contentManagementDeps?: ContentManagementDeps;
  /** Isolated test overrides for AI SEO Copilot endpoints. */
  copilotDeps?: CopilotDeps;
  /** Isolated test overrides for Phase 2.2 Search Console monitoring endpoints. */
  searchConsoleDeps?: SearchConsoleDeps;
  /** Isolated test overrides for Phase 3.1 Content Refresh Automation endpoints. */
  contentRefreshDeps?: ContentRefreshDeps;
  /** Isolated test overrides for Phase 3.2 Internal Linking Automation endpoints. */
  internalLinkingDeps?: InternalLinkingDeps;
  /** Isolated test overrides for Phase 3.3 Content Gap & Topical Authority endpoints. */
  contentGapDeps?: ContentGapDeps;
}

export function isWpLivePublishingEnabled(options?: CreateAppOptions): boolean {
  return options?.wpLivePublishingEnabled === true;
}

function hasRemoteFieldDrifted(params: {
  field: WritableOptimizationFieldKey;
  remoteValue: string;
  originalValue: string;
  originalSource?: OriginalValueSource;
}): boolean {
  const { field, remoteValue, originalValue, originalSource } = params;
  if (originalSource === 'unavailable') {
    return true;
  }
  if (
    (field === 'seoTitle' && originalSource === 'html_title') ||
    (field === 'seoDescription' && originalSource === 'html_meta_description')
  ) {
    // Original was read from rendered HTML because no custom plugin meta existed;
    // drift occurs if someone later wrote a custom plugin override on WP.
    return remoteValue.trim().length > 0;
  }
  if (!remoteValue.trim() && !originalValue.trim()) {
    return false;
  }
  if (
    (field === 'description' || field === 'shortDescription') &&
    !/<[a-z][^>]*>/i.test(originalValue) &&
    /<[a-z][^>]*>/i.test(remoteValue)
  ) {
    // Catalog importer strips HTML into plain summary while live WP returns raw HTML.
    // Compare normalized plain text in that cross-representation case.
    return (
      stripHtmlToText(remoteValue, 25000) !== stripHtmlToText(originalValue, 25000)
    );
  }
  return !isFieldNoChangeRequired({
    field,
    originalValue: remoteValue,
    recommendedValue: originalValue,
    originalSource: 'wp_entity_title',
  });
}

export function createApp(appOptions: CreateAppOptions = {}) {
  const app = express();
  app.set('trust proxy', resolveTrustProxySetting());
  app.use(express.json({ limit: '2mb' }));

  const optimizeEndpointDeadlineMs = Math.max(
    50,
    appOptions.optimizeEndpointDeadlineMs ?? OPTIMIZE_ENDPOINT_DEADLINE_MS
  );
  const pagespeedEndpointDeadlineMs = Math.max(
    50,
    appOptions.pagespeedEndpointDeadlineMs ?? PAGESPEED_ENDPOINT_DEADLINE_MS
  );
  const wpLivePublishingEnabled = isWpLivePublishingEnabled(appOptions);
  const aiLimiter = createRateLimiter(25, 60_000, 'ai');
  const optimizeInFlight = new Set<string>();
  const applyInFlight = new Set<string>();
  const rollbackInFlight = new Set<string>();
  const reconciliationRequired = new Map<
    string,
    {
      operation: 'apply' | 'rollback';
      fields: WritableOptimizationFieldKey[];
      failedAt: string;
      reason: string;
    }
  >();
  const diagnosticStatusLimiter = createRateLimiter(20, 60_000, 'diag_status');
  const diagnosticBurstLimiter = createRateLimiter(2, 60_000, 'diag_burst');
  const diagnosticHourlyLimiter = createRateLimiter(8, 60 * 60_000, 'diag_hourly');

  const wpFsGetDoc = appOptions.wpApplyDeps?.fsGetDoc ?? fsGetDoc;
  const wpFsGetDocWithMeta =
    appOptions.wpApplyDeps?.fsGetDocWithMeta ??
    (appOptions.wpApplyDeps?.fsGetDoc
      ? async <T>(
          idToken: string,
          collectionPath: string,
          docId: string,
          signal?: AbortSignal
        ) => {
          const data = await wpFsGetDoc<T>(idToken, collectionPath, docId, signal);
          return data ? { data, updateTime: '' } : null;
        }
      : fsGetDocWithMeta);
  const wpFsCreateDoc = appOptions.wpApplyDeps?.fsCreateDoc ?? fsCreateDoc;
  const wpFsUpdateDoc = appOptions.wpApplyDeps?.fsUpdateDoc ?? fsUpdateDoc;
  const wpFsDeleteDoc = appOptions.wpApplyDeps?.fsDeleteDoc ?? fsDeleteDoc;
  const wpFsWriteSyncLog = appOptions.wpApplyDeps?.fsWriteSyncLog ?? fsWriteSyncLog;
  const wpDecryptSecrets = appOptions.wpApplyDeps?.decryptSecrets ?? decryptSecrets;
  const wpDecryptSecretsWithMeta =
    appOptions.wpApplyDeps?.decryptSecretsWithMeta ??
    (appOptions.wpApplyDeps?.decryptSecrets
      ? <T>(payload: string, context?: VaultAadContext, opts?: VaultRuntimeOptions) => ({
          secrets: appOptions.wpApplyDeps!.decryptSecrets!<T>(payload, context, opts),
          version: (getCiphertextVersion(payload) === 'v2' ? 'v2' : 'v1') as 'v1' | 'v2',
          matchedSource: 'gemini_v1' as const,
        })
      : decryptSecretsWithMeta);
  const wpEncryptSecrets = appOptions.wpApplyDeps?.encryptSecrets ?? encryptSecrets;
  const wpVerifyConnection =
    appOptions.wpApplyDeps?.verifyWordPressConnection ?? verifyWordPressConnection;
  const wpImportCatalog = appOptions.wpApplyDeps?.importWordPressCatalog ?? importWordPressCatalog;
  const wpGetFirebaseConfig = appOptions.wpApplyDeps?.getFirebaseConfig ?? getFirebaseConfig;
  const wpFetchRemoteSnapshot =
    appOptions.wpApplyDeps?.fetchRemoteEntitySnapshot ?? fetchRemoteEntitySnapshot;
  const wpPushChange = appOptions.wpApplyDeps?.pushChangeToWordPress ?? pushChangeToWordPress;
  const wpInspectPageRaw = appOptions.wpApplyDeps?.inspectPageRaw ?? inspectPageRaw;

  const isValidFirestoreDocId = (id: unknown): id is string =>
    typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

  const getWpStorageOptions = (): WpCredentialStorageRuntimeOptions => ({
    ...(appOptions.vaultRuntimeOptions
      ? { vaultRuntimeOptions: appOptions.vaultRuntimeOptions }
      : {}),
    ...(appOptions.vaultV2WritesEnabled !== undefined
      ? { vaultV2WritesEnabled: appOptions.vaultV2WritesEnabled }
      : {}),
    ...(appOptions.vaultServerAuthoritativeReady !== undefined
      ? { vaultServerAuthoritativeReady: appOptions.vaultServerAuthoritativeReady }
      : {}),
    ...(appOptions.firebaseAdminRuntimeOptions
      ? { adminRuntimeOptions: appOptions.firebaseAdminRuntimeOptions }
      : {}),
    ...(appOptions.wpApplyDeps?.getFirebaseConfig
      ? { getFirebaseConfig: appOptions.wpApplyDeps.getFirebaseConfig }
      : {}),
    ...(appOptions.maintenanceOptions
      ? { maintenanceOptions: appOptions.maintenanceOptions }
      : {}),
    ...(appOptions.wpCredentialStorageOptions || {}),
  });

  const getVaultState = () => {
    const vaultOpts = appOptions.vaultRuntimeOptions;
    const requested = appOptions.vaultV2WritesEnabled ?? isVaultV2WritesFlagEnabled();
    const wpStorageOpts = getWpStorageOptions();
    const isProdRuntime =
      typeof wpStorageOpts.isProduction === 'boolean'
        ? wpStorageOpts.isProduction
        : process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
    const wpStorageStatus = getWpCredentialStorageStatus(wpStorageOpts);
    const serverReady =
      !isProdRuntime && appOptions.vaultServerAuthoritativeReady !== undefined
        ? appOptions.vaultServerAuthoritativeReady === true
        : wpStorageStatus.authoritativeReady;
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
  };

  const buildWpVaultContext = (websiteId: string, ownerId: string): VaultAadContext => {
    const cfg = wpGetFirebaseConfig();
    return {
      projectId: cfg.projectId,
      databaseId: cfg.firestoreDatabaseId,
      collection: 'wpConnections',
      documentId: websiteId,
      ownerId,
    };
  };

  // ---------------------------------------------------------------------------
  // 0. Health Endpoint (public, read-only, zero secrets)
  // ---------------------------------------------------------------------------
  app.get('/api/health', (_req, res) => {
    let firebaseMeta: { projectId: string; firestoreDatabaseId: string } | null = null;
    try {
      const cfg = wpGetFirebaseConfig();
      firebaseMeta = {
        projectId: cfg.projectId,
        firestoreDatabaseId: cfg.firestoreDatabaseId,
      };
    } catch {
      firebaseMeta = null;
    }
    const psiKeyCfg = getPageSpeedKeyConfig();
    const psiQuota = getPsiQuotaStatus();
    const geminiModels = getConfiguredGeminiModels();
    const wpStorageOpts = getWpStorageOptions();
    const wpStorageStatus = getWpCredentialStorageStatus(wpStorageOpts);
    const vaultState = getVaultState();
    const sharedReadinessEngine =
      wpStorageOpts.readinessEngine ?? wpStorageOpts.adminRuntimeOptions?.readinessEngine;
    const sharedReadinessConfig = wpStorageOpts.readinessOptions
      ? {
          ttlMs: wpStorageOpts.readinessOptions.ttlMs,
          probeTimeoutMs: wpStorageOpts.readinessOptions.probeTimeoutMs,
          backoffBaseMs: wpStorageOpts.readinessOptions.backoffBaseMs,
          backoffMaxMs: wpStorageOpts.readinessOptions.backoffMaxMs,
          now: wpStorageOpts.readinessOptions.now,
          expectedProjectId: wpStorageOpts.readinessOptions.expectedProjectId,
          expectedDatabaseId: wpStorageOpts.readinessOptions.expectedDatabaseId,
        }
      : wpStorageOpts.adminRuntimeOptions?.readinessConfig;
    const adminOpts: FirebaseAdminRuntimeOptions | undefined =
      appOptions.firebaseAdminRuntimeOptions
        ? {
            ...(firebaseMeta && !('projectId' in appOptions.firebaseAdminRuntimeOptions)
              ? { projectId: firebaseMeta.projectId }
              : {}),
            ...(firebaseMeta && !('databaseId' in appOptions.firebaseAdminRuntimeOptions)
              ? { databaseId: firebaseMeta.firestoreDatabaseId }
              : {}),
            ...appOptions.firebaseAdminRuntimeOptions,
            ...(sharedReadinessEngine && !appOptions.firebaseAdminRuntimeOptions.readinessEngine
              ? { readinessEngine: sharedReadinessEngine }
              : {}),
            ...(sharedReadinessConfig && !appOptions.firebaseAdminRuntimeOptions.readinessConfig
              ? { readinessConfig: sharedReadinessConfig }
              : {}),
            ...(typeof wpStorageOpts.isProduction === 'boolean' &&
            appOptions.firebaseAdminRuntimeOptions.isProduction === undefined
              ? { isProduction: wpStorageOpts.isProduction }
              : {}),
          }
        : firebaseMeta || sharedReadinessEngine || sharedReadinessConfig
          ? {
              ...(firebaseMeta
                ? {
                    projectId: firebaseMeta.projectId,
                    databaseId: firebaseMeta.firestoreDatabaseId,
                  }
                : {}),
              ...(sharedReadinessEngine ? { readinessEngine: sharedReadinessEngine } : {}),
              ...(sharedReadinessConfig ? { readinessConfig: sharedReadinessConfig } : {}),
              ...(typeof wpStorageOpts.isProduction === 'boolean'
                ? { isProduction: wpStorageOpts.isProduction }
                : {}),
            }
          : undefined;
    const adminStatus = getFirebaseAdminStatus(adminOpts);
    const maintenanceStatus = getCredentialMaintenanceStatus(
      wpStorageOpts.maintenanceOptions
    );
    res.json({
      ok: true,
      service: 'RankPilot AI',
      timestamp: new Date().toISOString(),
      firebase: firebaseMeta,
      firebaseAdmin: {
        configured: adminStatus.configured,
        configValid: adminStatus.configValid,
        connectivityVerified: adminStatus.connectivityVerified,
        authMode: adminStatus.authMode,
        namedDatabaseEnforced: adminStatus.namedDatabaseEnforced,
        statusCode: adminStatus.statusCode,
      },
      maintenance: {
        state: maintenanceStatus.state,
        generation: maintenanceStatus.generation,
        writeFrozen: maintenanceStatus.writeFrozen,
        durableStateVerified: maintenanceStatus.durableStateVerified,
        statusCode: maintenanceStatus.statusCode,
      },
      wpCredentialStorage: {
        mode: wpStorageStatus.mode,
        readinessState: wpStorageStatus.readinessState,
        authoritativeModeRequested: wpStorageStatus.authoritativeModeRequested,
        adminConfigured: wpStorageStatus.adminConfigured,
        adminConfigValid: wpStorageStatus.adminConfigValid,
        adminNamedDatabaseEnforced: wpStorageStatus.adminNamedDatabaseEnforced,
        adminConnectivityVerified: wpStorageStatus.adminConnectivityVerified,
        securityRulesCutoverVerified: wpStorageStatus.securityRulesCutoverVerified,
        clientRuleVerifierConfigured: wpStorageStatus.clientRuleVerifierConfigured,
        clientRuleVerifierId: wpStorageStatus.clientRuleVerifierId,
        readinessFresh: wpStorageStatus.readinessFresh,
        readinessTtlMs: wpStorageStatus.readinessTtlMs,
        readinessExpiresAt: wpStorageStatus.readinessExpiresAt,
        connectivityStatus: wpStorageStatus.connectivityStatus,
        clientRulesStatus: wpStorageStatus.clientRulesStatus,
        authoritativeReady: wpStorageStatus.authoritativeReady,
        statusCode: wpStorageStatus.statusCode,
      },
      capabilities: {
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        geminiPrimaryModel: geminiModels.primaryModel,
        geminiFallbackModels: geminiModels.fallbackModels,
        dedicatedVaultKey: vaultState.dedicatedValid,
        vaultV2WritesEnabled: vaultState.effectiveV2WritesEnabled,
        vaultServerAuthoritativeReady: vaultState.serverReady,
        vaultConfigurationValid: vaultState.configValid,
        firebaseAdminConfigured: adminStatus.configured,
        firebaseAdminConfigValid: adminStatus.configValid,
        firebaseAdminConnectivityVerified: adminStatus.connectivityVerified,
        firebaseAdminAuthMode: adminStatus.authMode,
        wpCredentialStorageMode: wpStorageStatus.mode,
        wpCredentialStorageReadinessState: wpStorageStatus.readinessState,
        wpCredentialStorageAuthoritativeModeRequested:
          wpStorageStatus.authoritativeModeRequested,
        wpCredentialStorageRulesCutoverVerified:
          wpStorageStatus.securityRulesCutoverVerified,
        wpCredentialStorageFresh: wpStorageStatus.readinessFresh,
        wpClientRuleVerifierConfigured: wpStorageStatus.clientRuleVerifierConfigured,
        wpCredentialStorageReady: wpStorageStatus.authoritativeReady,
        wpCredentialMaintenanceState: maintenanceStatus.state,
        wpCredentialWriteFrozen: maintenanceStatus.writeFrozen,
        wpLivePublishingEnabled,
        pageSpeedKeyConfigured: Boolean(psiKeyCfg.apiKey),
        pageSpeedKeySource: psiKeyCfg.source,
        pageSpeedQuotaExhausted: psiQuota.quotaExhausted,
        pageSpeedQuotaRetryAfter: psiQuota.retryAfter,
        pageSpeedRateLimited: psiQuota.rateLimited,
        pageSpeedRateLimitRetryAfter: psiQuota.rateLimitRetryAfter,
        serpApiConfigured: Boolean(process.env.SERP_API_KEY),
      },
      keywordProviders: getKeywordProvidersStatus().map((p) => ({
        id: p.id,
        name: p.name,
        connected: p.connected,
      })),
    });
  });

  app.get(['/__/firebase/init.json', '/api/firebase-init'], (req, res) => {
    try {
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const payload = getPublicFirebaseClientConfig(host || undefined);
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Firebase configuration unavailable.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/keywords/providers', requireFirebaseAuth, (_req, res) => {
    res.json({
      providers: getKeywordProvidersStatus(),
      countries: Object.values(COUNTRY_TARGETS).map((c) => ({ code: c.code, label: c.label })),
      languages: Object.values(LANGUAGE_TARGETS).map((l) => ({ code: l.code, label: l.label })),
    });
  });

  // Temporary, admin-only Gemini model availability diagnostic (disabled by default)
  app.get(
    '/api/admin/gemini-diagnostic',
    requireFirebaseAuth,
    requireDiagnosticAdmin,
    diagnosticStatusLimiter,
    async (req, res) => {
      try {
        const configured = getConfiguredGeminiModels();
        const includeCatalog =
          req.query.includeCatalog === '1' || req.query.includeCatalog === 'true';
        const catalog = includeCatalog
          ? await listAvailableGenerateContentModels()
          : undefined;
        res.json({
          enabled: true,
          authorized: true,
          configured: {
            primaryModel: configured.primaryModel,
            fallbackModels: configured.fallbackModels,
          },
          ...(catalog ? { catalog } : {}),
        });
      } catch (err) {
        const { status, message } = extractGeminiError(err);
        res.status(status).json({ error: message });
      }
    }
  );

  app.post(
    '/api/admin/gemini-diagnostic',
    requireFirebaseAuth,
    requireDiagnosticAdmin,
    diagnosticBurstLimiter,
    diagnosticHourlyLimiter,
    async (req, res) => {
      try {
        const rawModels = (req.body as { models?: unknown } | undefined)?.models;
        let requestedModels: string[] | undefined;
        if (rawModels !== undefined) {
          if (
            !Array.isArray(rawModels) ||
            rawModels.length === 0 ||
            rawModels.some(
              (m) =>
                typeof m !== 'string' ||
                !/^[a-zA-Z0-9._-]{2,80}$/.test(m.trim().replace(/^models\//, ''))
            )
          ) {
            res.status(400).json({
              error: 'Optional "models" field must be an array of 1 to 4 valid Gemini model IDs.',
            });
            return;
          }
          const deduped = Array.from(
            new Set(rawModels.map((m) => String(m).trim().replace(/^models\//, '')))
          );
          if (deduped.length === 0 || deduped.length > 4) {
            res.status(400).json({
              error: 'Optional "models" field must contain between 1 and 4 unique Gemini model IDs.',
            });
            return;
          }
          requestedModels = deduped;
        }

        const report = await runGeminiAvailabilityDiagnostic({ requestedModels });
        console.info(
          '[GeminiDiagnostic]',
          JSON.stringify({
            uid: req.firebaseAuth?.uid || 'unknown',
            modelsListSuccess: report.modelsList.success,
            testedCount: report.modelTests.length,
            workingStructuredJsonModels: report.summary.workingStructuredJsonModels,
            unavailable503Models: report.summary.unavailable503Models,
          })
        );
        res.json(report);
      } catch (err) {
        const { status, message } = extractGeminiError(err);
        res.status(status).json({ error: message });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 1. Protected Single-Page Technical Audit + AI Recommendations
  // ---------------------------------------------------------------------------
  app.post('/api/seo/analyze', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { url } = req.body as { url?: string };
      if (!url || typeof url !== 'string' || url.trim().length > 500) {
        res.status(400).json({ error: 'A valid website URL (max 500 chars) is required.' });
        return;
      }

      let inspected;
      try {
        inspected = await inspectPageRaw(url, 8);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error';
        const isClientErr =
          msg.includes('Private or loopback') ||
          msg.includes('restricted internal') ||
          msg.includes('Only http and https') ||
          msg.includes('Invalid URL');
        res.status(isClientErr ? 400 : 502).json({
          error: isClientErr ? msg : `Could not reach ${url}. Ensure the URL is publicly accessible (${msg}).`,
        });
        return;
      }

      const p = inspected.page;
      const issues: Array<{
        severity: 'critical' | 'warning' | 'passed';
        category: string;
        title: string;
        detail: string;
      }> = [];

      if (p.httpStatus >= 400 || p.httpStatus === 0) {
        issues.push({ severity: 'critical', category: 'Availability', title: `HTTP ${p.httpStatus} response`, detail: 'The page returned an HTTP error status code.' });
      } else {
        issues.push({ severity: 'passed', category: 'Availability', title: `HTTP ${p.httpStatus} OK`, detail: 'Page responded with a valid success status.' });
      }
      if (!p.title) {
        issues.push({ severity: 'critical', category: 'Meta Tags', title: 'Missing <title> tag', detail: 'Every indexable page requires a unique descriptive title tag.' });
      } else if (p.title.length < 20 || p.title.length > 65) {
        issues.push({ severity: 'warning', category: 'Meta Tags', title: `Title length (${p.title.length} chars)`, detail: 'Recommended page title length is between 30 and 60 characters.' });
      } else {
        issues.push({ severity: 'passed', category: 'Meta Tags', title: 'Title tag length optimal', detail: `Title is ${p.title.length} characters.` });
      }
      if (!p.metaDescription) {
        issues.push({ severity: 'critical', category: 'Meta Tags', title: 'Missing meta description', detail: 'Add a 120–155 character meta description to improve search CTR.' });
      } else if (p.metaDescription.length < 70 || p.metaDescription.length > 165) {
        issues.push({ severity: 'warning', category: 'Meta Tags', title: `Meta description length (${p.metaDescription.length} chars)`, detail: 'Aim for 120–160 characters so search snippets do not truncate.' });
      } else {
        issues.push({ severity: 'passed', category: 'Meta Tags', title: 'Meta description present', detail: `Length is ${p.metaDescription.length} characters.` });
      }
      if (p.h1Count === 0) {
        issues.push({ severity: 'critical', category: 'Headings', title: 'Missing H1 heading', detail: 'Include one primary H1 tag clearly describing the page topic.' });
      } else if (p.h1Count > 1) {
        issues.push({ severity: 'warning', category: 'Headings', title: `Multiple H1 tags detected (${p.h1Count})`, detail: 'Consolidate into a single primary H1 heading for clearer hierarchy.' });
      } else {
        issues.push({ severity: 'passed', category: 'Headings', title: 'Single H1 structure', detail: `Detected 1 H1, ${p.h2Count} H2, and ${p.h3Count} H3 headings.` });
      }
      if (p.missingAltCount > 0) {
        issues.push({ severity: 'warning', category: 'Accessibility & Images', title: `${p.missingAltCount} of ${p.totalImages} images missing alt text`, detail: 'Descriptive alt attributes help image search rankings and screen readers.' });
      } else if (p.totalImages > 0) {
        issues.push({ severity: 'passed', category: 'Accessibility & Images', title: 'All images have alt attributes', detail: `Checked ${p.totalImages} image elements.` });
      }
      issues.push(
        p.mobileFriendly
          ? { severity: 'passed', category: 'Mobile Readiness', title: 'Mobile viewport configured', detail: 'Responsive viewport meta tag detected.' }
          : { severity: 'critical', category: 'Mobile Readiness', title: 'Missing viewport meta tag', detail: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' }
      );
      issues.push(
        p.hasCanonical
          ? { severity: 'passed', category: 'Technical SEO', title: 'Canonical tag configured', detail: p.canonicalUrl }
          : { severity: 'warning', category: 'Technical SEO', title: 'Missing canonical link tag', detail: 'Set a rel="canonical" link to prevent duplicate URL indexing.' }
      );
      if (p.noindex) {
        issues.push({ severity: 'critical', category: 'Indexing', title: 'Robots noindex directive detected', detail: p.xRobotsTag ? `Blocked via meta/header (${p.metaRobots || p.xRobotsTag}).` : 'Search engines are instructed not to index this URL.' });
      }
      if (p.redirectCount > 0) {
        issues.push({ severity: 'warning', category: 'Technical SEO', title: `${p.redirectCount} HTTP redirect hop(s) before final URL`, detail: `Redirect chain: ${p.redirectChain.join(' -> ')}` });
      }
      if (p.schemaTypes.length > 0) {
        issues.push({ severity: 'passed', category: 'Structured Data', title: `JSON-LD Schema (${p.schemaTypes.join(', ')})`, detail: 'Structured data found on page.' });
      } else {
        issues.push({ severity: 'warning', category: 'Structured Data', title: 'No JSON-LD schema detected', detail: 'Add Product, FAQPage, or Article schema for rich search snippets.' });
      }
      if (p.brokenLinksCount > 0) {
        issues.push({ severity: 'critical', category: 'Links', title: `${p.brokenLinksCount} broken sampled link(s)`, detail: 'Fix or redirect dead outbound/internal links.' });
      }

      let recommendations: Array<{ priority: string; title: string; impact: string; actionSteps: string }> = [];
      let summary = `Technical scan completed for ${new URL(p.url).hostname} with a score of ${p.score}/100.`;

      try {
        const prompt = `Analyze these real crawled technical SEO metrics for ${p.url} and produce prioritized, concrete recommendations:
- Page Type: ${p.pageType}
- HTTP Status: ${p.httpStatus}
- HTML Load Time: ${p.loadTimeMs}ms
- Title: "${p.title}"
- Meta Description: "${p.metaDescription}"
- Primary H1: "${p.h1}" (H1=${p.h1Count}, H2=${p.h2Count}, H3=${p.h3Count})
- Word Count: ${p.wordCount}
- Images: ${p.totalImages} total, ${p.missingAltCount} missing alt
- Links: ${p.internalLinks} internal, ${p.externalLinks} external, ${p.brokenLinksCount} broken sampled
- Canonical: ${p.canonicalUrl || 'none'}, Noindex: ${p.noindex}, Schemas: ${p.schemaTypes.join(', ') || 'none'}
- Computed Score: ${p.score}/100

Provide a concise executive summary (max 2 sentences) and 4-6 specific actionable recommendations ordered by impact.`;

        const { response: aiResponse } = await generateGeminiContentWithFallback({
          operation: 'seo_analyze',
          contents: prompt,
          config: {
            systemInstruction: 'You are a principal technical SEO engineer. Give specific, grounded advice based strictly on the provided crawl metrics.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summary: { type: Type.STRING },
                recommendations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      priority: { type: Type.STRING },
                      title: { type: Type.STRING },
                      impact: { type: Type.STRING },
                      actionSteps: { type: Type.STRING },
                    },
                    required: ['priority', 'title', 'impact', 'actionSteps'],
                  },
                },
              },
              required: ['summary', 'recommendations'],
            },
          },
        });

        const parsed = JSON.parse(aiResponse.text || '{}');
        if (parsed.summary) summary = String(parsed.summary).slice(0, 1900);
        if (Array.isArray(parsed.recommendations)) {
          recommendations = parsed.recommendations.slice(0, 10);
        }
      } catch (aiErr) {
        const classified = extractGeminiError(aiErr);
        console.warn('Gemini SEO recommendation fallback:', classified.status, classified.message);
        recommendations = [
          {
            priority: 'High',
            title: 'Address flagged technical SEO items',
            impact: 'Improves crawlability and search snippet CTR',
            actionSteps: 'Review missing meta tags, heading hierarchy, schema markup, and alt attributes in the technical audit table.',
          },
        ];
      }

      res.json({
        url: p.url,
        domain: new URL(p.url).hostname,
        score: p.score,
        loadTimeMs: p.loadTimeMs,
        httpStatus: p.httpStatus,
        title: p.title,
        metaDescription: p.metaDescription,
        h1Count: p.h1Count,
        h2Count: p.h2Count,
        h3Count: p.h3Count,
        wordCount: p.wordCount,
        totalImages: p.totalImages,
        missingAltCount: p.missingAltCount,
        internalLinks: p.internalLinks,
        externalLinks: p.externalLinks,
        brokenLinksCount: p.brokenLinksCount,
        brokenLinks: [],
        hasViewport: p.mobileFriendly,
        hasCanonical: p.hasCanonical,
        hasOpenGraph: true,
        mobileFriendly: p.mobileFriendly,
        redirectChain: p.redirectChain,
        redirectCount: p.redirectCount,
        metaRobots: p.metaRobots,
        xRobotsTag: p.xRobotsTag,
        issues: issues.slice(0, 30),
        recommendations: recommendations.slice(0, 20),
        summary,
      });
    } catch (err) {
      const { status, message } = extractGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Phase 1: Full-Site Multi-Page SEO Crawler
  // ---------------------------------------------------------------------------
  app.post('/api/seo/crawl-site', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { websiteId, rootUrl, maxPages = 15 } = req.body as {
        websiteId?: string;
        rootUrl?: string;
        maxPages?: number;
      };
      if (!websiteId || !rootUrl) {
        res.status(400).json({ error: 'websiteId and rootUrl are required.' });
        return;
      }

      const auth = req.firebaseAuth!;
      const siteCrawl = await crawlEntireSite({ rootUrl, maxPages });
      const crawlId = makeDocId('crawl');

      await fsCreateDoc(
        auth.idToken,
        'siteCrawls',
        crawlId,
        {
          ownerId: auth.uid,
          websiteId,
          rootUrl: siteCrawl.rootUrl,
          pagesCrawled: siteCrawl.pagesCrawled,
          overallScore: siteCrawl.overallScore,
          robotsTxtFound: siteCrawl.robotsTxtFound,
          robotsBlockingAll: siteCrawl.robotsBlockingAll,
          sitemapFound: siteCrawl.sitemapFound,
          sitemapUrlsCount: siteCrawl.sitemapUrlsCount,
          duplicateTitlesCount: siteCrawl.duplicateTitlesCount,
          duplicateMetaCount: siteCrawl.duplicateMetaCount,
          noindexCount: siteCrawl.noindexCount,
          brokenLinksCount: siteCrawl.brokenLinksCount,
          pages: siteCrawl.pages,
          siteIssues: siteCrawl.siteIssues,
          summary: siteCrawl.summary,
        },
        ['createdAt']
      );

      await fsUpdateDoc(
        auth.idToken,
        'websites',
        websiteId,
        {
          seoScore: siteCrawl.overallScore,
          pagesScanned: siteCrawl.pagesCrawled,
          lastScannedAt: new Date().toISOString().slice(0, 64),
        },
        true
      ).catch(() => {});

      await fsWriteSyncLog(auth, {
        websiteId,
        channel: 'crawler',
        action: `Full-site crawl (${siteCrawl.pagesCrawled} pages)`,
        status: 'success',
        detail: siteCrawl.summary,
      });

      res.json({ id: crawlId, ...siteCrawl });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Full-site crawl failed.';
      const status = msg.includes('Private or loopback') || msg.includes('restricted') || msg.includes('Only http') ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Advanced Keyword Research + Modular Verified Metrics Enrichment (Protected)
  // ---------------------------------------------------------------------------
  app.post('/api/ai/keywords', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const {
        seedKeyword,
        sourceType = 'keyword',
        targetUrl = '',
        country = 'US',
        language = 'en',
        intentFilter = 'All',
        targetMarket = '',
        websiteUrl = '',
      } = req.body as {
        seedKeyword?: string;
        sourceType?: 'keyword' | 'product' | 'url' | 'category';
        targetUrl?: string;
        country?: string;
        language?: string;
        intentFilter?: string;
        targetMarket?: string;
        websiteUrl?: string;
      };

      const cleanCountry = COUNTRY_TARGETS[String(country).toUpperCase()]
        ? String(country).toUpperCase()
        : 'US';
      const cleanLanguage = LANGUAGE_TARGETS[String(language).toLowerCase()]
        ? String(language).toLowerCase()
        : 'en';
      const countryInfo = COUNTRY_TARGETS[cleanCountry];
      const langInfo = LANGUAGE_TARGETS[cleanLanguage];
      const resolvedMarket =
        targetMarket?.trim() || `${countryInfo.label} / ${langInfo.label}`;

      let cleanSeed = typeof seedKeyword === 'string' ? seedKeyword.trim() : '';
      let crawledUrlContext = '';
      const inspectTarget =
        (targetUrl && targetUrl.trim()) ||
        (sourceType === 'url' && /^https?:\/\//i.test(cleanSeed) ? cleanSeed : '');

      if (inspectTarget) {
        try {
          const inspected = await inspectPageRaw(inspectTarget, 0);
          const p = inspected.page;
          crawledUrlContext = `\nLive Crawled Page Context (${p.url}):
- Title: "${p.title}"
- H1: "${p.h1}"
- Meta Description: "${p.metaDescription}"
- Excerpt: "${p.bodyExcerpt.slice(0, 900)}"`;
          if (!cleanSeed || /^https?:\/\//i.test(cleanSeed)) {
            cleanSeed = (p.title || p.h1 || new URL(p.url).hostname).slice(0, 150);
          }
        } catch (crawlErr) {
          const msg = crawlErr instanceof Error ? crawlErr.message : 'Unable to crawl target URL';
          if (sourceType === 'url') {
            res.status(400).json({ error: `Could not inspect target URL: ${msg}` });
            return;
          }
        }
      }

      if (!cleanSeed || cleanSeed.length < 2 || cleanSeed.length > 160) {
        res.status(400).json({ error: 'Please provide a seed keyword, product name, or public URL (2–160 chars).' });
        return;
      }

      const { response } = await generateGeminiContentWithFallback({
        operation: 'keyword_discover',
        contents: `Perform comprehensive SEO keyword discovery for:
Seed / Topic (${sourceType}): "${cleanSeed}"
Target Country: ${countryInfo.label} (${cleanCountry})
Language: ${langInfo.label} (${cleanLanguage})
Requested Intent Focus: ${String(intentFilter || 'All').slice(0, 40)}
${websiteUrl ? `Website Context: ${String(websiteUrl).slice(0, 300)}` : ''}
${crawledUrlContext}

Requirements:
1. Generate 6-8 core related keywords, 6-8 specific long-tail keywords, 5 question keywords (how/what/best/why/which), 5 commercial/buying-intent keywords (buy/price/review/near me/best), and 5 variations/synonyms tailored to ${countryInfo.label} (${langInfo.label}).
2. Classify each term's Search Intent accurately (Commercial, Transactional, Informational, Navigational), funnel stage (TOFU/MOFU/BOFU), AI Competition Estimate (Low (AI Est.) / Medium (AI Est.) / High (AI Est.)), and Opportunity Tier (AI High Opportunity / AI Medium Opportunity / AI Niche Opportunity).
3. Group into 3-5 topical Keyword Clusters with recommendedPrimaryKeyword, suggestedAssetType (product | category | blog | landing), and cannibalizationRisk (Low | Medium | High).
4. Provide 4-6 strategic keyword opportunities categorized strictly as bucket: "low_competition_candidate" | "commercial_buying" | "ecommerce_priority" | "informational_blog".
5. CRITICAL: NEVER invent fake monthly search volumes, fake CPC values, or fake numeric difficulty scores.`,
          config: {
            systemInstruction:
              'You are a principal international SEO strategist specializing in ecommerce, SaaS, and regional search intent. Return structured keyword intelligence and never fabricate numeric volumes or rankings.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                relatedKeywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      competitionEstimate: { type: Type.STRING },
                      opportunityTier: { type: Type.STRING },
                      rationale: { type: Type.STRING },
                    },
                    required: ['keyword', 'intent', 'competitionEstimate', 'opportunityTier', 'rationale'],
                  },
                },
                longTailKeywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      funnelStage: { type: Type.STRING },
                      competitionEstimate: { type: Type.STRING },
                      opportunityTier: { type: Type.STRING },
                    },
                    required: ['keyword', 'intent', 'funnelStage', 'competitionEstimate', 'opportunityTier'],
                  },
                },
                questionKeywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      rationale: { type: Type.STRING },
                    },
                    required: ['keyword', 'intent', 'rationale'],
                  },
                },
                commercialKeywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      competitionEstimate: { type: Type.STRING },
                      rationale: { type: Type.STRING },
                    },
                    required: ['keyword', 'intent', 'competitionEstimate', 'rationale'],
                  },
                },
                synonyms: { type: Type.ARRAY, items: { type: Type.STRING } },
                clusters: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      clusterName: { type: Type.STRING },
                      pillarTopic: { type: Type.STRING },
                      recommendedPrimaryKeyword: { type: Type.STRING },
                      suggestedAssetType: { type: Type.STRING },
                      cannibalizationRisk: { type: Type.STRING },
                      keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                    },
                    required: [
                      'clusterName',
                      'pillarTopic',
                      'recommendedPrimaryKeyword',
                      'suggestedAssetType',
                      'cannibalizationRisk',
                      'keywords',
                    ],
                  },
                },
                opportunities: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      bucket: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      whyItWins: { type: Type.STRING },
                      recommendedAssetType: { type: Type.STRING },
                    },
                    required: ['keyword', 'bucket', 'intent', 'whyItWins', 'recommendedAssetType'],
                  },
                },
                contentIdeas: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      format: { type: Type.STRING },
                      targetKeyword: { type: Type.STRING },
                      angle: { type: Type.STRING },
                    },
                    required: ['title', 'format', 'targetKeyword', 'angle'],
                  },
                },
                suggestedTitles: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'relatedKeywords',
                'longTailKeywords',
                'questionKeywords',
                'commercialKeywords',
                'synonyms',
                'clusters',
                'opportunities',
                'contentIdeas',
                'suggestedTitles',
              ],
            },
          },
      });

      const parsed = JSON.parse(response.text || '{}');

      // Normalize into unified keywordItems list (deduplicated)
      const itemMap = new Map<
        string,
        {
          keyword: string;
          category: 'related' | 'long_tail' | 'question' | 'commercial' | 'synonym';
          intent: string;
          competitionEstimate: string;
          opportunityTier: string;
          funnelStage?: string;
          rationale: string;
        }
      >();

      const pushCandidate = (
        kw: string,
        category: 'related' | 'long_tail' | 'question' | 'commercial' | 'synonym',
        intent: string,
        competitionEstimate: string,
        opportunityTier: string,
        rationale: string,
        funnelStage?: string
      ) => {
        const cleanKw = String(kw || '').trim();
        if (!cleanKw) return;
        const norm = cleanKw.toLowerCase();
        if (!itemMap.has(norm)) {
          itemMap.set(norm, {
            keyword: cleanKw.slice(0, 180),
            category,
            intent: String(intent || 'Commercial').slice(0, 40),
            competitionEstimate: String(competitionEstimate || 'Medium (AI Est.)').slice(0, 40),
            opportunityTier: String(opportunityTier || 'AI Medium Opportunity').slice(0, 40),
            funnelStage: funnelStage ? String(funnelStage).slice(0, 20) : undefined,
            rationale: String(rationale || '').slice(0, 260),
          });
        }
      };

      (parsed.relatedKeywords || []).forEach(
        (r: { keyword: string; intent: string; competitionEstimate: string; opportunityTier?: string; rationale: string }) =>
          pushCandidate(
            r.keyword,
            'related',
            r.intent,
            r.competitionEstimate,
            r.opportunityTier || 'AI Medium Opportunity',
            r.rationale,
            'MOFU'
          )
      );
      (parsed.longTailKeywords || []).forEach(
        (lt: { keyword: string; intent: string; funnelStage: string; competitionEstimate?: string; opportunityTier?: string }) =>
          pushCandidate(
            lt.keyword,
            'long_tail',
            lt.intent,
            lt.competitionEstimate || 'Low (AI Est.)',
            lt.opportunityTier || 'AI High Opportunity',
            `Long-tail ${lt.funnelStage || 'MOFU'} search query`,
            lt.funnelStage
          )
      );
      (parsed.questionKeywords || []).forEach(
        (q: { keyword: string; intent: string; rationale: string }) =>
          pushCandidate(
            q.keyword,
            'question',
            q.intent || 'Informational',
            'Low (AI Est.)',
            'AI High Opportunity',
            q.rationale || 'High-clarity buyer question query',
            'TOFU'
          )
      );
      (parsed.commercialKeywords || []).forEach(
        (c: { keyword: string; intent: string; competitionEstimate?: string; rationale: string }) =>
          pushCandidate(
            c.keyword,
            'commercial',
            c.intent || 'Transactional',
            c.competitionEstimate || 'Medium (AI Est.)',
            'AI High Opportunity',
            c.rationale || 'Commercial buying-intent query',
            'BOFU'
          )
      );
      (parsed.synonyms || []).forEach((s: string) =>
        pushCandidate(
          s,
          'synonym',
          'Commercial',
          'Medium (AI Est.)',
          'AI Medium Opportunity',
          'Semantic keyword variation & synonym',
          'MOFU'
        )
      );

      const candidateList = Array.from(itemMap.values()).slice(0, 50);
      const verifiedLookup = await fetchVerifiedKeywordMetrics(
        candidateList.map((c) => c.keyword),
        cleanCountry,
        cleanLanguage
      );

      const keywordItems = candidateList.map((item) => {
        const verified = verifiedLookup.metrics[item.keyword.toLowerCase()];
        const searchVolume = verified ? verified.searchVolume : null;
        const cpc = verified ? verified.cpc : null;
        const competition = verified ? verified.competition : null;
        const keywordDifficulty = verified ? verified.keywordDifficulty : null;

        // Compute Opportunity Score ONLY from verified numerical volume & competition index
        let opportunityScore: number | null = null;
        if (verified && typeof verified.searchVolume === 'number' && verified.searchVolume > 0) {
          const compPenalty =
            typeof verified.competitionIndex === 'number'
              ? verified.competitionIndex * 0.55
              : competition === 'High'
              ? 60
              : competition === 'Medium'
              ? 35
              : 15;
          const volScore = Math.min(100, Math.round(Math.log10(verified.searchVolume + 1) * 20));
          opportunityScore = Math.max(5, Math.min(99, Math.round(volScore * 0.65 + (100 - compPenalty) * 0.35)));
        }

        return {
          keyword: item.keyword,
          category: item.category,
          intent: item.intent,
          country: cleanCountry,
          language: cleanLanguage,
          searchVolume,
          keywordDifficulty,
          cpc,
          competition,
          competitionEstimate: item.competitionEstimate,
          opportunityScore,
          opportunityTier: verified && opportunityScore !== null ? 'Verified' : item.opportunityTier,
          funnelStage: item.funnelStage || 'MOFU',
          rationale: item.rationale,
          dataSource: verified ? verified.dataSource : ('ai_estimate' as const),
        };
      });

      const allowedBuckets = new Set([
        'low_competition_candidate',
        'commercial_buying',
        'ecommerce_priority',
        'informational_blog',
      ]);
      const cleanOpportunities = (Array.isArray(parsed.opportunities) ? parsed.opportunities : [])
        .slice(0, 15)
        .map((o: { keyword?: string; bucket?: string; intent?: string; whyItWins?: string; recommendedAssetType?: string }) => ({
          keyword: String(o.keyword || '').slice(0, 160),
          bucket: (allowedBuckets.has(String(o.bucket)) ? o.bucket : 'commercial_buying') as
            | 'low_competition_candidate'
            | 'commercial_buying'
            | 'ecommerce_priority'
            | 'informational_blog',
          intent: String(o.intent || 'Commercial').slice(0, 40),
          whyItWins: String(o.whyItWins || '').slice(0, 320),
          recommendedAssetType: String(o.recommendedAssetType || 'landing').slice(0, 40),
          isVerifiedMetric: verifiedLookup.provider !== 'none',
        }));

      res.json({
        seedKeyword: cleanSeed,
        targetMarket: resolvedMarket.slice(0, 80),
        country: cleanCountry,
        language: cleanLanguage,
        sourceType,
        targetUrl: inspectTarget.slice(0, 500),
        relatedKeywords: (parsed.relatedKeywords || []).slice(0, 20),
        longTailKeywords: (parsed.longTailKeywords || []).slice(0, 20),
        keywordItems,
        synonyms: (Array.isArray(parsed.synonyms) ? parsed.synonyms : []).slice(0, 20),
        opportunities: cleanOpportunities,
        dataNotice: verifiedLookup.notice,
        clusters: (parsed.clusters || []).slice(0, 12),
        contentIdeas: (parsed.contentIdeas || []).slice(0, 12),
        suggestedTitles: (parsed.suggestedTitles || []).slice(0, 12),
      });
    } catch (err) {
      const { status, message, retryAfterSeconds, attemptsSummary } = extractGeminiError(err);
      if (retryAfterSeconds) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      res.status(status).json({
        error: message,
        ...(attemptsSummary ? { modelAttempts: attemptsSummary } : {}),
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Phase 2: Page/Product/WooCommerce Keyword Mapping + Cannibalization Analysis
  // ---------------------------------------------------------------------------
  app.post('/api/ai/keyword-map', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { websiteDomain, targetMarket = 'United States / English', pages } = req.body as {
        websiteDomain?: string;
        targetMarket?: string;
        pages?: Array<{
          url: string;
          title: string;
          pageType: string;
          existingKeyword?: string;
          shortDescription?: string;
        }>;
      };

      if (!Array.isArray(pages) || pages.length === 0) {
        res.status(400).json({ error: 'Provide at least 1 crawled page or WordPress/WooCommerce entity to map keywords.' });
        return;
      }

      const slice = pages.slice(0, 25);
      const { response } = await generateGeminiContentWithFallback({
        operation: 'keyword_map',
        contents: `Analyze this inventory of pages, WooCommerce products, and categories on ${String(websiteDomain || 'the website').slice(0, 200)} (Market: ${targetMarket}).
For each item:
1. Recommend 1 unique primary target keyword and 2-3 secondary/long-tail supporting keywords tailored to its product name, description, and category.
2. Classify search intent (Transactional, Commercial, Informational, Navigational).
3. Estimate AI competition tier (Low / Medium / High — AI estimate only, DO NOT invent monthly search volume or exact rank numbers).
4. Detect duplicate keyword targeting and keyword cannibalization where multiple URLs compete for the same primary topic/intent, and advise how to differentiate canonical targets or reassign keywords.

Pages / Catalog Items:
${slice
  .map(
    (p, i) =>
      `${i + 1}. [${p.pageType}] URL: ${p.url} | Title: "${p.title}" | Focus Keyword: "${p.existingKeyword || 'none'}"${
        p.shortDescription ? ` | Summary: "${String(p.shortDescription).replace(/<[^>]+>/g, ' ').slice(0, 160)}"` : ''
      }`
  )
  .join('\n')}`,
          config: {
            systemInstruction:
              'You are an enterprise e-commerce & WooCommerce SEO architect. Assign non-overlapping primary keywords per product/category/page and detect cannibalization without inventing search volume or ranking figures.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                mappings: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      url: { type: Type.STRING },
                      pageType: { type: Type.STRING },
                      primaryKeyword: { type: Type.STRING },
                      longTailKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                      searchIntent: { type: Type.STRING },
                      competitionEstimate: { type: Type.STRING },
                      opportunityNote: { type: Type.STRING },
                    },
                    required: [
                      'url',
                      'pageType',
                      'primaryKeyword',
                      'longTailKeywords',
                      'searchIntent',
                      'competitionEstimate',
                      'opportunityNote',
                    ],
                  },
                },
                cannibalizationAlerts: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      competingTopic: { type: Type.STRING },
                      urls: { type: Type.ARRAY, items: { type: Type.STRING } },
                      severity: { type: Type.STRING },
                      resolutionAdvice: { type: Type.STRING },
                    },
                    required: ['competingTopic', 'urls', 'severity', 'resolutionAdvice'],
                  },
                },
              },
              required: ['mappings', 'cannibalizationAlerts'],
            },
          },
      });

      const parsed = JSON.parse(response.text || '{}');
      res.json({
        mappings: Array.isArray(parsed.mappings) ? parsed.mappings : [],
        cannibalizationAlerts: Array.isArray(parsed.cannibalizationAlerts)
          ? parsed.cannibalizationAlerts
          : [],
        dataNotice:
          'Intent & competition tiers are AI-estimated. Connect Google Search Console or a verified volume provider for live metrics.',
      });
    } catch (err) {
      const { status, message, retryAfterSeconds, attemptsSummary } = extractGeminiError(err);
      if (retryAfterSeconds) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      res.status(status).json({
        error: message,
        ...(attemptsSummary ? { modelAttempts: attemptsSummary } : {}),
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 4b. Competitor URL Keyword Extraction & Content Gap Analysis (Protected, SSRF-Safe)
  // ---------------------------------------------------------------------------
  app.post('/api/ai/keyword-competitor', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { urls, country = 'US', language = 'en', ownDomain = '' } = req.body as {
        urls?: string[];
        country?: string;
        language?: string;
        ownDomain?: string;
      };

      if (!Array.isArray(urls) || urls.length === 0) {
        res.status(400).json({ error: 'Provide 1 to 3 public competitor URLs to inspect.' });
        return;
      }

      const targetUrls = urls
        .map((u) => String(u || '').trim())
        .filter((u) => u.length > 0)
        .slice(0, 3);

      const crawledPages: Array<{
        url: string;
        title: string;
        metaDescription: string;
        h1: string;
        wordCount: number;
        excerpt: string;
        error?: string;
      }> = [];

      for (const rawUrl of targetUrls) {
        try {
          const inspected = await inspectPageRaw(rawUrl, 0);
          const p = inspected.page;
          crawledPages.push({
            url: p.url,
            title: p.title,
            metaDescription: p.metaDescription,
            h1: p.h1,
            wordCount: p.wordCount,
            excerpt: p.bodyExcerpt.slice(0, 1200),
          });
        } catch (err) {
          crawledPages.push({
            url: rawUrl,
            title: '',
            metaDescription: '',
            h1: '',
            wordCount: 0,
            excerpt: '',
            error: err instanceof Error ? err.message : 'Unable to crawl competitor URL.',
          });
        }
      }

      const reachable = crawledPages.filter((c) => !c.error);
      if (reachable.length === 0) {
        res.status(400).json({
          error:
            crawledPages[0]?.error ||
            'Could not reach any supplied competitor URLs. Ensure they are public http/https pages.',
        });
        return;
      }

      const countryLabel = COUNTRY_TARGETS[country.toUpperCase()]?.label || country;
      const langLabel = LANGUAGE_TARGETS[language.toLowerCase()]?.label || language;

      const { response } = await generateGeminiContentWithFallback({
        operation: 'keyword_competitor',
        contents: `Analyze these publicly crawled competitor pages (Market: ${countryLabel} / ${langLabel}${
            ownDomain ? `, Comparing for website: ${ownDomain}` : ''
          }):

${reachable
  .map(
    (c, i) => `Competitor ${i + 1}: ${c.url}
- Title: "${c.title}"
- H1: "${c.h1}"
- Meta Description: "${c.metaDescription}"
- Word Count: ${c.wordCount}
- Copy Excerpt: "${c.excerpt}"`
  )
  .join('\n\n')}

Extract:
1. 10-15 concrete target keywords and buyer phrases clearly evidenced in these competitor titles, headings, and copy (categorize opportunityType as "Product/Service" | "Category" | "Comparison" | "Informational Guide" and recommendedTargetAsset as "product" | "category" | "blog" | "landing").
2. 4-6 content gap angles we can build stronger pages around.
CRITICAL: NEVER claim or guess the competitor's Google ranking positions, organic traffic, or monthly search volume.`,
          config: {
            systemInstruction:
              'You are a competitive SEO researcher. Extract keyword themes strictly from actual crawled page text; never fabricate competitor traffic or Google rank positions.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                discoveredKeywords: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      keyword: { type: Type.STRING },
                      intent: { type: Type.STRING },
                      foundOnUrl: { type: Type.STRING },
                      opportunityType: { type: Type.STRING },
                      recommendedTargetAsset: { type: Type.STRING },
                      rationale: { type: Type.STRING },
                    },
                    required: [
                      'keyword',
                      'intent',
                      'foundOnUrl',
                      'opportunityType',
                      'recommendedTargetAsset',
                      'rationale',
                    ],
                  },
                },
                contentGaps: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      topic: { type: Type.STRING },
                      competitorAngle: { type: Type.STRING },
                      suggestedTitle: { type: Type.STRING },
                      targetKeyword: { type: Type.STRING },
                    },
                    required: ['topic', 'competitorAngle', 'suggestedTitle', 'targetKeyword'],
                  },
                },
              },
              required: ['discoveredKeywords', 'contentGaps'],
            },
          },
      });

      const parsed = JSON.parse(response.text || '{}');
      res.json({
        crawledPages: crawledPages.map(({ excerpt: _ex, ...rest }) => rest),
        discoveredKeywords: (Array.isArray(parsed.discoveredKeywords) ? parsed.discoveredKeywords : []).slice(0, 20),
        contentGaps: (Array.isArray(parsed.contentGaps) ? parsed.contentGaps : []).slice(0, 10),
        dataNotice:
          'Competitor headings and on-page text were crawled live. Actual Google ranking positions, search volumes, and organic traffic are unavailable without a connected SEO/SERP data provider.',
      });
    } catch (err) {
      const { status, message, retryAfterSeconds, attemptsSummary } = extractGeminiError(err);
      if (retryAfterSeconds) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      res.status(status).json({
        error: message,
        ...(attemptsSummary ? { modelAttempts: attemptsSummary } : {}),
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Phase 3: AI Optimization Center Draft Generator (Approval Required!)
  // ---------------------------------------------------------------------------
  interface OptimizeRequestDeadlineState {
    correlationId: string;
    startedAt: number;
    deadlineAt: number;
    deadlineController: AbortController;
    timedOut: boolean;
    inFlightKey?: string;
  }

  const optimizeDeadlineMiddleware: express.RequestHandler = (_req, res, next) => {
    const correlationId = crypto.randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const deadlineAt = startedAt + optimizeEndpointDeadlineMs;
    const deadlineController = new AbortController();
    const state: OptimizeRequestDeadlineState = {
      correlationId,
      startedAt,
      deadlineAt,
      deadlineController,
      timedOut: false,
    };
    res.locals.optimizeDeadline = state;

    const origStatus = res.status.bind(res);
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    res.status = ((code: number) => (res.headersSent ? res : origStatus(code))) as typeof res.status;
    res.json = ((body?: unknown) => (res.headersSent ? res : origJson(body))) as typeof res.json;
    res.send = ((body?: unknown) => (res.headersSent ? res : origSend(body))) as typeof res.send;

    const deadlineTimer = setTimeout(() => {
      state.timedOut = true;
      deadlineController.abort(
        new DOMException('Overall optimization endpoint deadline exceeded', 'TimeoutError')
      );
      if (state.inFlightKey) {
        optimizeInFlight.delete(state.inFlightKey);
        state.inFlightKey = undefined;
      }
      if (!res.headersSent && !res.writableEnded) {
        console.warn(
          '[OptimizeRoute]',
          JSON.stringify({
            correlationId,
            endpoint: '/api/ai/optimize',
            status: 504,
            stage: 'endpoint_deadline',
            totalDurationMs: Date.now() - startedAt,
          })
        );
        origStatus(504);
        origJson({
          error:
            'On-Page SEO optimization exceeded the overall request deadline (504). Existing saved drafts remain intact — please try again shortly.',
          correlationId,
          stage: 'endpoint_deadline',
        });
      }
    }, optimizeEndpointDeadlineMs);

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (!res.writableEnded && !deadlineController.signal.aborted) {
        deadlineController.abort(new DOMException('Client disconnected', 'AbortError'));
      }
      if (state.inFlightKey) {
        optimizeInFlight.delete(state.inFlightKey);
        state.inFlightKey = undefined;
      }
    };

    res.once('finish', () => clearTimeout(deadlineTimer));
    res.once('close', cleanup);
    next();
  };

  app.post(
    '/api/ai/optimize',
    optimizeDeadlineMiddleware,
    requireFirebaseAuth,
    aiLimiter,
    async (req, res) => {
      const state = res.locals.optimizeDeadline as OptimizeRequestDeadlineState;
      if (state.timedOut || state.deadlineController.signal.aborted || res.headersSent) {
        return;
      }

      const correlationId = state.correlationId;
      const body = (req.body || {}) as Partial<OptimizeOnPageInput>;
      if (!body.targetUrl || typeof body.targetUrl !== 'string' || !body.targetUrl.trim()) {
        res.status(400).json({ error: 'targetUrl is required.', correlationId });
        return;
      }

      const auth = req.firebaseAuth!;
      const inFlightKey = `${auth.uid}:${body.targetUrl.trim().toLowerCase().slice(0, 300)}`;
      if (optimizeInFlight.has(inFlightKey)) {
        res.status(429).json({
          error:
            'An On-Page SEO optimization for this page is already in progress. Please wait for it to finish.',
          code: 'OPTIMIZE_IN_PROGRESS',
          correlationId,
        });
        return;
      }

      optimizeInFlight.add(inFlightKey);
      state.inFlightKey = inFlightKey;
      try {
        const result = await runOnPageSeoOptimization(
          {
            ...body,
            targetUrl: body.targetUrl.trim(),
          },
          {
            correlationId,
            deadlineAt: state.deadlineAt,
            deadlineSignal: state.deadlineController.signal,
            totalEndpointBudgetMs: optimizeEndpointDeadlineMs,
          }
        );
        if (state.timedOut || state.deadlineController.signal.aborted || res.headersSent) {
          return;
        }
        res.json(result);
      } catch (err) {
        if (state.timedOut || res.headersSent) {
          return;
        }
        const isEndpointDeadline =
          state.deadlineController.signal.aborted ||
          (err instanceof GeminiClassifiedError && err.apiStatus === 'ENDPOINT_DEADLINE_EXCEEDED');
        const routeStage = isEndpointDeadline ? 'endpoint_deadline' : 'optimize';
        const {
          status,
          message,
          retryAfterSeconds,
          correlationId: errCorrelationId,
          attemptsSummary,
        } = extractGeminiError(err);
        if (retryAfterSeconds) {
          res.setHeader('Retry-After', String(retryAfterSeconds));
        }
        console.warn(
          '[OptimizeRoute]',
          JSON.stringify({
            correlationId: errCorrelationId || correlationId,
            endpoint: '/api/ai/optimize',
            status,
            stage: routeStage,
            totalDurationMs: Date.now() - state.startedAt,
            attemptsSummary: attemptsSummary ?? [],
          })
        );
        res.status(status).json({
          error: message,
          correlationId: errCorrelationId || correlationId,
          stage: routeStage,
          ...(attemptsSummary ? { modelAttempts: attemptsSummary } : {}),
        });
      } finally {
        optimizeInFlight.delete(inFlightKey);
        if (state.inFlightKey === inFlightKey) {
          state.inFlightKey = undefined;
        }
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 7. Phase 4: WordPress & WooCommerce Secure REST Integration
  // ---------------------------------------------------------------------------
  app.post('/api/wordpress/connect', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const {
        websiteId,
        siteUrl,
        wpUsername = '',
        wpAppPassword = '',
        wcConsumerKey = '',
        wcConsumerSecret = '',
      } = req.body as {
        websiteId?: string;
        siteUrl?: string;
        wpUsername?: string;
        wpAppPassword?: string;
        wcConsumerKey?: string;
        wcConsumerSecret?: string;
      };

      if (!isValidFirestoreDocId(websiteId) || !siteUrl || typeof siteUrl !== 'string') {
        res.status(400).json({ error: 'Valid websiteId and siteUrl are required.' });
        return;
      }

      const auth = req.firebaseAuth;
      if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim() || auth.uid.trim() !== auth.uid) {
        res.status(401).json({ error: 'Authenticated Firebase user ID is required.' });
        return;
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      if (storageMode === 'authoritative') {
        const result = await saveAuthorizedConnection({
          uid: auth.uid,
          websiteId,
          siteUrl,
          wpUsername,
          wpAppPassword,
          wcConsumerKey,
          wcConsumerSecret,
          verifyWordPressConnection: wpVerifyConnection,
          options: storageOpts,
        });

        await wpFsWriteSyncLog(auth, {
          websiteId,
          channel: result.wcVerified ? 'woocommerce' : 'wordpress',
          action: 'Verify & save connection',
          status: 'success',
          detail: result.message,
        });

        res.json({
          connected: true,
          siteUrl: result.siteUrl,
          seoPlugin: result.seoPlugin,
          wpVerified: result.wpVerified,
          wcVerified: result.wcVerified,
          message: result.message,
        });
        return;
      }

      assertConfiguredMaintenanceAllowsWrites(storageOpts.maintenanceOptions);

      const website = await wpFsGetDoc<{ ownerId?: string }>(
        auth.idToken,
        'websites',
        websiteId
      );
      if (
        !website ||
        typeof website.ownerId !== 'string' ||
        !website.ownerId.trim() ||
        website.ownerId !== auth.uid
      ) {
        res.status(403).json({
          error: 'You do not have permission to manage WordPress credentials for this website.',
        });
        return;
      }

      const existingMeta = await wpFsGetDocWithMeta<{
        ownerId?: string;
        websiteId?: string;
        encryptedSecrets?: unknown;
        wpUsername?: string;
      }>(auth.idToken, 'wpConnections', websiteId);

      if (existingMeta) {
        if (
          typeof existingMeta.data.ownerId !== 'string' ||
          !existingMeta.data.ownerId.trim() ||
          existingMeta.data.ownerId !== auth.uid ||
          typeof existingMeta.data.websiteId !== 'string' ||
          !existingMeta.data.websiteId.trim() ||
          existingMeta.data.websiteId !== websiteId
        ) {
          res.status(403).json({
            error: 'Connection ownership verification failed for this website.',
          });
          return;
        }
        if (!isValidFirestoreTimestamp(existingMeta.updateTime)) {
          res.status(409).json({
            error:
              'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
            code: 'CONCURRENCY_METADATA_REQUIRED',
          });
          return;
        }
      }

      const vaultState = getVaultState();
      const vaultContext = buildWpVaultContext(websiteId, auth.uid);

      let prevSecrets: WpSecrets = {
        wpUsername: '',
        wpAppPassword: '',
        wcConsumerKey: '',
        wcConsumerSecret: '',
      };
      let existingVersion: 'v1' | 'v2' | 'unknown' | null = null;
      let preferredV1KeySource: 'gemini' | 'dedicated' = 'gemini';

      if (existingMeta) {
        const rawEncrypted = existingMeta.data.encryptedSecrets;
        if (typeof rawEncrypted !== 'string' || !rawEncrypted.trim()) {
          throw new VaultError(
            'VAULT_MALFORMED_CIPHERTEXT',
            'Existing WordPress connection has missing or invalid encrypted credentials and cannot be overwritten.',
            409
          );
        }
        existingVersion = getCiphertextVersion(rawEncrypted);
        // Fail closed if existing credentials cannot be decrypted — never overwrite or clear stored secrets
        const decryptedMeta = wpDecryptSecretsWithMeta<WpSecrets>(
          rawEncrypted,
          vaultContext,
          vaultState.vaultOpts
        );
        prevSecrets = decryptedMeta.secrets;
        if (
          decryptedMeta.matchedSource === 'dedicated_v1' ||
          decryptedMeta.matchedSource === 'legacy_dedicated_v1'
        ) {
          preferredV1KeySource = 'dedicated';
        }
      }

      if (vaultState.requested && !vaultState.effectiveV2WritesEnabled) {
        const code = !vaultState.dedicatedValid
          ? 'VAULT_INVALID_CONFIG'
          : 'VAULT_V2_PREREQUISITES_UNAVAILABLE';
        res.status(503).json({
          error:
            'v2 credential encryption cannot be activated until a valid canonical 256-bit CREDENTIALS_ENCRYPTION_KEY and server-authoritative storage prerequisites are ready.',
          code,
        });
        return;
      }

      if (existingVersion === 'v2' && !vaultState.effectiveV2WritesEnabled) {
        res.status(503).json({
          error:
            'Existing v2 encrypted credentials cannot be downgraded to v1 while v2 vault writes are disabled.',
          code: 'VAULT_V2_DOWNGRADE_BLOCKED',
        });
        return;
      }

      if (!vaultState.configValid) {
        throw new VaultError(
          'VAULT_INVALID_CONFIG',
          'Vault encryption key configuration is invalid or unavailable for credential storage.',
          500
        );
      }

      const mergedSecrets: WpSecrets = {
        wpUsername: (wpUsername || prevSecrets.wpUsername || '').trim(),
        wpAppPassword: (wpAppPassword || prevSecrets.wpAppPassword || '').trim(),
        wcConsumerKey: (wcConsumerKey || prevSecrets.wcConsumerKey || '').trim(),
        wcConsumerSecret: (wcConsumerSecret || prevSecrets.wcConsumerSecret || '').trim(),
      };

      const check = await wpVerifyConnection({
        siteUrl,
        secrets: mergedSecrets,
      });

      const encrypted = vaultState.effectiveV2WritesEnabled
        ? wpEncryptSecrets(mergedSecrets as unknown as Record<string, string>, {
            ...vaultState.vaultOpts,
            mode: 'v2',
            context: vaultContext,
          })
        : wpEncryptSecrets(mergedSecrets as unknown as Record<string, string>, {
            ...vaultState.vaultOpts,
            mode: 'v1',
            preferredKeySource: preferredV1KeySource,
          });
      const nowIso = new Date().toISOString().slice(0, 64);

      const connPayload = {
        ownerId: auth.uid,
        websiteId,
        siteUrl: check.normalizedSiteUrl.slice(0, 500),
        wpUsername: mergedSecrets.wpUsername.slice(0, 120),
        seoPlugin: check.seoPlugin,
        hasWpAppPassword: Boolean(mergedSecrets.wpUsername && mergedSecrets.wpAppPassword),
        hasWcKeys: Boolean(mergedSecrets.wcConsumerKey && mergedSecrets.wcConsumerSecret),
        encryptedSecrets: encrypted,
        status: 'connected',
        lastSyncAt: nowIso,
        syncMessage: check.message.slice(0, 500),
      };

      if (existingMeta) {
        await wpFsUpdateDoc(
          auth.idToken,
          'wpConnections',
          websiteId,
          {
            siteUrl: connPayload.siteUrl,
            wpUsername: connPayload.wpUsername,
            seoPlugin: connPayload.seoPlugin,
            hasWpAppPassword: connPayload.hasWpAppPassword,
            hasWcKeys: connPayload.hasWcKeys,
            encryptedSecrets: connPayload.encryptedSecrets,
            status: connPayload.status,
            lastSyncAt: connPayload.lastSyncAt,
            syncMessage: connPayload.syncMessage,
          },
          {
            setUpdatedAt: true,
            expectedUpdateTime: existingMeta.updateTime,
            requireUpdateTime: true,
          }
        );
      } else {
        await wpFsCreateDoc(auth.idToken, 'wpConnections', websiteId, connPayload, [
          'createdAt',
          'updatedAt',
        ]);
      }

      await wpFsWriteSyncLog(auth, {
        websiteId,
        channel: check.wcVerified ? 'woocommerce' : 'wordpress',
        action: 'Verify & save connection',
        status: 'success',
        detail: check.message,
      });

      res.json({
        connected: true,
        siteUrl: connPayload.siteUrl,
        seoPlugin: check.seoPlugin,
        wpVerified: check.wpVerified,
        wcVerified: check.wcVerified,
        message: check.message,
      });
    } catch (err) {
      if (
        err instanceof CredentialMaintenanceError ||
        err instanceof WpCredentialStoreError ||
        err instanceof FirebaseAdminError
      ) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof VaultError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      if (isFirestoreConcurrencyMetadataError(err)) {
        res.status(409).json({
          error:
            'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
          code: 'CONCURRENCY_METADATA_REQUIRED',
        });
        return;
      }
      if (isFirestoreConflictError(err)) {
        res.status(409).json({
          error:
            'WordPress connection credentials were modified concurrently. Reload the connection and try again.',
          code: 'CONCURRENT_MODIFICATION',
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'WordPress connection failed.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/wordpress/import', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { websiteId } = req.body as { websiteId?: string };
      if (!isValidFirestoreDocId(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }

      const auth = req.firebaseAuth;
      if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim() || auth.uid.trim() !== auth.uid) {
        res.status(401).json({ error: 'Authenticated Firebase user ID is required.' });
        return;
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      if (storageMode === 'authoritative') {
        await preflightAuthoritativeMaintenanceForWrite(storageOpts);
        const connRead = await readAuthorizedConnection({
          uid: auth.uid,
          websiteId,
          options: storageOpts,
        });

        const { entities, warnings } = await wpImportCatalog({
          siteUrl: connRead.connection.siteUrl,
          secrets: connRead.secrets,
          preferredPlugin: connRead.connection.seoPlugin || 'none',
        });

        const nowIso = new Date().toISOString().slice(0, 64);
        let importedCount = 0;

        for (const entity of entities.slice(0, 60)) {
          const docId = `wpe_${websiteId}_${entity.entityType}_${entity.remoteId}`.slice(0, 128);
          const existing = await wpFsGetDoc(auth.idToken, 'wpEntities', docId);
          const mutableFields = {
            title: entity.title,
            slug: entity.slug,
            url: entity.url,
            status: entity.status,
            description: entity.description,
            shortDescription: entity.shortDescription,
            seoTitle: entity.seoTitle,
            seoDescription: entity.seoDescription,
            focusKeyword: entity.focusKeyword,
            seoPlugin: entity.seoPlugin,
            imagesCount: Math.trunc(entity.imagesCount),
            missingAltCount: Math.trunc(entity.missingAltCount),
            lastImportedAt: nowIso,
          };

          if (existing) {
            await wpFsUpdateDoc(auth.idToken, 'wpEntities', docId, mutableFields, true);
          } else {
            await wpFsCreateDoc(
              auth.idToken,
              'wpEntities',
              docId,
              {
                ownerId: auth.uid,
                websiteId,
                remoteId: Math.trunc(entity.remoteId),
                entityType: entity.entityType,
                ...mutableFields,
              },
              ['createdAt', 'updatedAt']
            );
          }
          importedCount++;
        }

        const detectedPlugin =
          entities.find((e) => e.seoPlugin !== 'none')?.seoPlugin ||
          connRead.connection.seoPlugin ||
          'none';

        await updateConnectionStatusAfterImport({
          uid: auth.uid,
          websiteId,
          expectedWebsiteUpdateTime: connRead.websiteUpdateTime,
          expectedConnUpdateTime: connRead.connUpdateTime,
          lastSyncAt: nowIso,
          seoPlugin: detectedPlugin,
          syncMessage: `Imported ${importedCount} catalog item(s)${warnings.length ? ` (${warnings.length} warnings)` : ''}.`.slice(
            0,
            500
          ),
          options: storageOpts,
        });

        await wpFsWriteSyncLog(auth, {
          websiteId,
          channel: 'wordpress',
          action: `Import catalog (${importedCount} items)`,
          status: warnings.length ? 'warning' : 'success',
          detail: warnings.length
            ? `Imported ${importedCount} items. Warnings: ${warnings.join('; ')}`
            : `Successfully imported ${importedCount} products, categories, posts, and pages.`,
        });

        res.json({ importedCount, warnings, seoPlugin: detectedPlugin });
        return;
      }

      assertConfiguredMaintenanceAllowsWrites(storageOpts.maintenanceOptions);

      const website = await wpFsGetDoc<{ ownerId?: string }>(
        auth.idToken,
        'websites',
        websiteId
      );
      if (
        !website ||
        typeof website.ownerId !== 'string' ||
        !website.ownerId.trim() ||
        website.ownerId !== auth.uid
      ) {
        res.status(403).json({
          error: 'You do not have permission to import WordPress catalog data for this website.',
        });
        return;
      }

      const connMeta = await wpFsGetDocWithMeta<{
        ownerId?: string;
        websiteId?: string;
        siteUrl: string;
        encryptedSecrets?: unknown;
        seoPlugin: DetectedSeoPlugin;
      }>(auth.idToken, 'wpConnections', websiteId);

      if (!connMeta) {
        res.status(404).json({ error: 'WordPress/WooCommerce connection not configured for this website.' });
        return;
      }
      if (
        typeof connMeta.data.ownerId !== 'string' ||
        !connMeta.data.ownerId.trim() ||
        connMeta.data.ownerId !== auth.uid ||
        typeof connMeta.data.websiteId !== 'string' ||
        !connMeta.data.websiteId.trim() ||
        connMeta.data.websiteId !== websiteId
      ) {
        res.status(403).json({ error: 'Connection ownership verification failed for this website.' });
        return;
      }
      if (!isValidFirestoreTimestamp(connMeta.updateTime)) {
        res.status(409).json({
          error:
            'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
          code: 'CONCURRENCY_METADATA_REQUIRED',
        });
        return;
      }
      if (typeof connMeta.data.encryptedSecrets !== 'string' || !connMeta.data.encryptedSecrets.trim()) {
        throw new VaultError(
          'VAULT_MALFORMED_CIPHERTEXT',
          'Stored WordPress connection credentials are missing or invalid.',
          409
        );
      }

      const vaultState = getVaultState();
      const vaultContext = buildWpVaultContext(websiteId, auth.uid);
      const secrets = wpDecryptSecrets<WpSecrets>(
        connMeta.data.encryptedSecrets,
        vaultContext,
        vaultState.vaultOpts
      );
      const { entities, warnings } = await wpImportCatalog({
        siteUrl: connMeta.data.siteUrl,
        secrets,
        preferredPlugin: connMeta.data.seoPlugin || 'none',
      });

      const nowIso = new Date().toISOString().slice(0, 64);
      let importedCount = 0;

      for (const entity of entities.slice(0, 60)) {
        const docId = `wpe_${websiteId}_${entity.entityType}_${entity.remoteId}`.slice(0, 128);
        const existing = await wpFsGetDoc(auth.idToken, 'wpEntities', docId);
        const mutableFields = {
          title: entity.title,
          slug: entity.slug,
          url: entity.url,
          status: entity.status,
          description: entity.description,
          shortDescription: entity.shortDescription,
          seoTitle: entity.seoTitle,
          seoDescription: entity.seoDescription,
          focusKeyword: entity.focusKeyword,
          seoPlugin: entity.seoPlugin,
          imagesCount: Math.trunc(entity.imagesCount),
          missingAltCount: Math.trunc(entity.missingAltCount),
          lastImportedAt: nowIso,
        };

        if (existing) {
          await wpFsUpdateDoc(auth.idToken, 'wpEntities', docId, mutableFields, true);
        } else {
          await wpFsCreateDoc(
            auth.idToken,
            'wpEntities',
            docId,
            {
              ownerId: auth.uid,
              websiteId,
              remoteId: Math.trunc(entity.remoteId),
              entityType: entity.entityType,
              ...mutableFields,
            },
            ['createdAt', 'updatedAt']
          );
        }
        importedCount++;
      }

      const detectedPlugin =
        entities.find((e) => e.seoPlugin !== 'none')?.seoPlugin || connMeta.data.seoPlugin || 'none';

      // Status-only metadata update — never triggers lazy v1 -> v2 migration or overwrites encryptedSecrets
      await wpFsUpdateDoc(
        auth.idToken,
        'wpConnections',
        websiteId,
        {
          status: 'connected',
          lastSyncAt: nowIso,
          seoPlugin: detectedPlugin,
          syncMessage: `Imported ${importedCount} catalog item(s)${warnings.length ? ` (${warnings.length} warnings)` : ''}.`.slice(0, 500),
        },
        {
          setUpdatedAt: true,
          expectedUpdateTime: connMeta.updateTime,
          requireUpdateTime: true,
        }
      );

      await wpFsWriteSyncLog(auth, {
        websiteId,
        channel: 'wordpress',
        action: `Import catalog (${importedCount} items)`,
        status: warnings.length ? 'warning' : 'success',
        detail: warnings.length
          ? `Imported ${importedCount} items. Warnings: ${warnings.join('; ')}`
          : `Successfully imported ${importedCount} products, categories, posts, and pages.`,
      });

      res.json({ importedCount, warnings, seoPlugin: detectedPlugin });
    } catch (err) {
      if (
        err instanceof CredentialMaintenanceError ||
        err instanceof WpCredentialStoreError ||
        err instanceof FirebaseAdminError
      ) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof VaultError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      if (isFirestoreConcurrencyMetadataError(err)) {
        res.status(409).json({
          error:
            'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
          code: 'CONCURRENCY_METADATA_REQUIRED',
        });
        return;
      }
      if (isFirestoreConflictError(err)) {
        res.status(409).json({
          error: 'Connection state changed concurrently during catalog sync. Please retry.',
          code: 'CONCURRENT_MODIFICATION',
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'WordPress catalog import failed.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/wordpress/apply', requireFirebaseAuth, aiLimiter, async (req, res) => {
    if (!wpLivePublishingEnabled) {
      res.status(503).json({
        error:
          'Live WordPress publishing is temporarily disabled until server-authoritative audit storage is configured. Generating, editing, per-field approval decisions, and advisory recommendations remain active.',
        code: 'LIVE_PUBLISHING_DISABLED',
      });
      return;
    }

    let appliedOptForLog: { websiteId: string; remoteId: number; entityType: string } | null = null;
    const auth = req.firebaseAuth;
    if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim()) {
      res.status(401).json({ error: 'Authenticated user verification failed.' });
      return;
    }
    const { optimizationId, expectedApprovalRevision, expectedApprovedValues, recheckLive = true } =
      (req.body || {}) as {
        optimizationId?: string;
        expectedApprovalRevision?: number;
        expectedApprovedValues?: Partial<Record<WritableOptimizationFieldKey, string>>;
        recheckLive?: boolean;
      };
    if (!optimizationId || typeof optimizationId !== 'string' || !isValidFirestoreDocId(optimizationId)) {
      res.status(400).json({ error: 'Valid optimizationId is required.' });
      return;
    }

    const inFlightKey = `${auth.uid}:${optimizationId}`;
    const pendingRecon = reconciliationRequired.get(inFlightKey);
    if (pendingRecon) {
      res.status(409).json({
        error: `This draft had a partial remote ${pendingRecon.operation} (${pendingRecon.fields.join(', ')}) at ${pendingRecon.failedAt} and requires live reconciliation (re-import entity or create a fresh draft) before retrying.`,
        code: 'RECONCILIATION_REQUIRED',
        reconciliationRequired: true,
        appliedFields: pendingRecon.fields,
      });
      return;
    }

    if (applyInFlight.has(inFlightKey)) {
      res.status(409).json({
        error: 'A live publish request for this optimization is already in progress. Please wait for it to finish.',
        code: 'APPLY_IN_PROGRESS',
      });
      return;
    }

    applyInFlight.add(inFlightKey);
    try {
      const opt = await wpFsGetDoc<{
        ownerId: string;
        websiteId: string;
        entityId?: string;
        remoteId: number;
        entityType: WpEntityType | 'url';
        targetUrl: string;
        targetKeyword?: string;
        status: string;
        approvalRevision?: number;
        fieldApprovals?: Partial<Record<OptimizationFieldKey, FieldDecision>>;
        originalSnapshot: OptimizationDraftFields & { focusKeyword?: string };
        originalSnapshotSources?: Partial<Record<WritableOptimizationFieldKey, OriginalValueSource>>;
        optimizedDraft: OptimizationDraftFields;
      }>(auth.idToken, 'seoOptimizations', optimizationId);

      if (!opt) {
        res.status(404).json({ error: 'Optimization record not found.' });
        return;
      }
      if (typeof opt.ownerId !== 'string' || !opt.ownerId.trim() || opt.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to publish this optimization.' });
        return;
      }
      if (
        typeof opt.websiteId !== 'string' ||
        !opt.websiteId.trim() ||
        opt.websiteId !== opt.websiteId.trim() ||
        !isValidFirestoreDocId(opt.websiteId)
      ) {
        res.status(403).json({ error: 'Optimization website association is missing or invalid.' });
        return;
      }
      appliedOptForLog = {
        websiteId: opt.websiteId,
        remoteId: opt.remoteId,
        entityType: opt.entityType,
      };

      const website = await wpFsGetDoc<{ ownerId: string; url: string }>(
        auth.idToken,
        'websites',
        opt.websiteId
      );
      if (
        !website ||
        typeof website.ownerId !== 'string' ||
        !website.ownerId.trim() ||
        website.ownerId !== auth.uid
      ) {
        res.status(403).json({ error: 'Website ownership verification failed for this optimization.' });
        return;
      }

      if (opt.entityId !== undefined) {
        if (
          typeof opt.entityId !== 'string' ||
          !opt.entityId.trim() ||
          opt.entityId !== opt.entityId.trim() ||
          !isValidFirestoreDocId(opt.entityId)
        ) {
          res.status(409).json({
            error: 'Linked WordPress entity identifier is malformed.',
          });
          return;
        }
        const linkedEntity = await wpFsGetDoc<{
          ownerId: string;
          websiteId: string;
          remoteId: number;
          entityType: string;
        }>(auth.idToken, 'wpEntities', opt.entityId);
        if (
          !linkedEntity ||
          typeof linkedEntity.ownerId !== 'string' ||
          !linkedEntity.ownerId.trim() ||
          linkedEntity.ownerId !== auth.uid ||
          typeof linkedEntity.websiteId !== 'string' ||
          !linkedEntity.websiteId.trim() ||
          linkedEntity.websiteId !== opt.websiteId ||
          Number(linkedEntity.remoteId) !== Number(opt.remoteId) ||
          linkedEntity.entityType !== opt.entityType
        ) {
          res.status(409).json({
            error: 'Linked WordPress entity verification failed or no longer matches this website/entity.',
          });
          return;
        }
      }

      if (opt.status !== 'approved') {
        res.status(400).json({
          error: `Safety gate: Optimization must be approved before modifying live WordPress data (current status: ${opt.status}).`,
        });
        return;
      }
      if (opt.entityType === 'url' || !opt.remoteId || opt.remoteId <= 0) {
        res.status(400).json({
          error: 'This optimization targets a crawled URL without a linked WordPress/WooCommerce post or product ID. Import the entity via WordPress & WooCommerce first.',
        });
        return;
      }

      if (isLegacyDraftWithoutFieldApprovals(opt)) {
        res.status(400).json({
          error: 'Legacy approved drafts without persisted per-field approvals cannot be pushed automatically. Review and approve individual fields first.',
          code: 'LEGACY_APPROVAL_REQUIRED',
        });
        return;
      }

      if (
        typeof opt.approvalRevision !== 'number' ||
        !Number.isInteger(opt.approvalRevision) ||
        opt.approvalRevision < 1
      ) {
        res.status(400).json({
          error: 'Draft is missing a valid approvalRevision. Save field decisions first before publishing.',
          code: 'APPROVAL_REVISION_REQUIRED',
        });
        return;
      }

      if (
        typeof expectedApprovalRevision !== 'number' ||
        !Number.isInteger(expectedApprovalRevision) ||
        expectedApprovalRevision < 1
      ) {
        res.status(400).json({
          error: 'expectedApprovalRevision is required to confirm you are publishing the latest saved revision.',
          code: 'APPROVAL_REVISION_REQUIRED',
        });
        return;
      }

      if (expectedApprovalRevision !== opt.approvalRevision) {
        res.status(409).json({
          error: 'This draft was modified or reviewed concurrently (stale approval revision). Reload the latest draft and confirm again before publishing.',
          code: 'STALE_APPROVAL_REVISION',
        });
        return;
      }

      if (
        !expectedApprovedValues ||
        typeof expectedApprovedValues !== 'object' ||
        Array.isArray(expectedApprovedValues)
      ) {
        res.status(400).json({
          error: 'expectedApprovedValues snapshot is required so exact reviewed field text is verified before publishing.',
          code: 'EXPECTED_APPROVED_VALUES_REQUIRED',
        });
        return;
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      let connSiteUrl = '';
      let seoPlugin: DetectedSeoPlugin = 'none';
      let legacyEncryptedSecrets = '';

      if (storageMode === 'authoritative') {
        const authRead = await readAuthorizedConnection({
          uid: auth.uid,
          websiteId: opt.websiteId,
          options: storageOpts,
        });
        connSiteUrl = authRead.connection.siteUrl;
        seoPlugin = authRead.connection.seoPlugin || 'none';
        // Resolved secrets passed later without re-decrypting legacy fields
        var authoritativeApplySecrets: WpSecrets | null = authRead.secrets;
      } else {
        var authoritativeApplySecrets: WpSecrets | null = null;
        const conn = await wpFsGetDoc<{
          ownerId?: string;
          websiteId?: string;
          siteUrl: string;
          encryptedSecrets?: unknown;
          seoPlugin: DetectedSeoPlugin;
        }>(auth.idToken, 'wpConnections', opt.websiteId);

        if (!conn) {
          res.status(404).json({ error: 'No active WordPress/WooCommerce connection found for this website.' });
          return;
        }
        if (
          typeof conn.ownerId !== 'string' ||
          !conn.ownerId.trim() ||
          conn.ownerId !== auth.uid ||
          typeof conn.websiteId !== 'string' ||
          !conn.websiteId.trim() ||
          conn.websiteId !== conn.websiteId.trim() ||
          !isValidFirestoreDocId(conn.websiteId) ||
          conn.websiteId !== opt.websiteId
        ) {
          res.status(403).json({ error: 'Connection ownership verification failed for this website.' });
          return;
        }
        if (typeof conn.encryptedSecrets !== 'string' || !conn.encryptedSecrets.trim()) {
          throw new VaultError(
            'VAULT_MALFORMED_CIPHERTEXT',
            'Stored WordPress connection credentials are missing or invalid.',
            409
          );
        }
        connSiteUrl = conn.siteUrl;
        seoPlugin = conn.seoPlugin || 'none';
        legacyEncryptedSecrets = conn.encryptedSecrets;
      }

      const supportedWritable = getWritableFieldsForTarget(opt.entityType, seoPlugin, opt.remoteId);

      // Fail closed if any approved writable field is empty (never clear live WP content silently)
      for (const field of supportedWritable) {
        if (opt.fieldApprovals?.[field] === 'approved') {
          const val = getDraftFieldValue(field, opt.optimizedDraft, opt.targetKeyword);
          if (!val.trim()) {
            res.status(400).json({
              error: `Safety gate: Approved field "${field}" cannot push empty text to overwrite live WordPress content. Reset or reject "${field}" or enter non-empty content first.`,
            });
            return;
          }
        }
      }

      const eligibleFields = getEligibleWritableApplyFields({
        entityType: opt.entityType,
        remoteId: opt.remoteId,
        seoPlugin,
        fieldApprovals: opt.fieldApprovals,
        originalSnapshot: opt.originalSnapshot,
        originalSnapshotSources: opt.originalSnapshotSources,
        optimizedDraft: opt.optimizedDraft,
        targetKeyword: opt.targetKeyword,
      });

      if (eligibleFields.length === 0) {
        res.status(400).json({
          error:
            'No eligible changed writable fields are approved for live WordPress publishing (pending, rejected, unchanged "No Change Required", and advisory-only fields are excluded).',
          code: 'NO_ELIGIBLE_FIELDS',
        });
        return;
      }

      const eligibleFieldSet = new Set(eligibleFields.map((e) => e.field));
      for (const expectedKey of Object.keys(expectedApprovedValues)) {
        if (!eligibleFieldSet.has(expectedKey as WritableOptimizationFieldKey)) {
          res.status(409).json({
            error: `Confirmed field "${expectedKey}" is no longer eligible or approved for publishing. Review and re-confirm before publishing.`,
            code: 'STALE_APPROVED_VALUES',
          });
          return;
        }
      }

      for (const item of eligibleFields) {
        const expectedVal = expectedApprovedValues[item.field];
        if (typeof expectedVal !== 'string') {
          res.status(400).json({
            error: `Confirmed value for approved field "${item.field}" is missing. Reload confirmation before publishing.`,
            code: 'EXPECTED_APPROVED_VALUES_REQUIRED',
          });
          return;
        }
        if (expectedVal !== item.nextValue) {
          res.status(409).json({
            error: `Approved value for "${item.field}" changed after confirmation was opened. Please review and re-confirm before publishing.`,
            code: 'STALE_APPROVED_VALUES',
          });
          return;
        }
      }

      const vaultState = getVaultState();
      const secrets =
        authoritativeApplySecrets ??
        wpDecryptSecrets<WpSecrets>(
          legacyEncryptedSecrets,
          buildWpVaultContext(opt.websiteId, auth.uid),
          vaultState.vaultOpts
        );

      // Verify current live entity on WordPress/WooCommerce before mutating anything
      const remoteSnap: RemoteEntitySnapshot = await wpFetchRemoteSnapshot({
        siteUrl: connSiteUrl,
        secrets,
        seoPlugin,
        entityType: opt.entityType,
        remoteId: opt.remoteId,
        expectedTargetUrl: opt.targetUrl,
      });

      const toPush: typeof eligibleFields = [];
      for (const item of eligibleFields) {
        if (!remoteSnap.known[item.field]) {
          res.status(409).json({
            error: `Cannot verify current live WordPress value for "${item.field}". Refusing to overwrite unverified remote data.`,
            code: 'REMOTE_VALUE_UNVERIFIED',
          });
          return;
        }
        const liveVal = remoteSnap.values[item.field] ?? '';
        const originalBaseline =
          opt.originalSnapshot?.[item.field] ?? '';

        if (
          hasRemoteFieldDrifted({
            field: item.field,
            remoteValue: liveVal,
            originalValue: originalBaseline,
            originalSource: opt.originalSnapshotSources?.[item.field],
          })
        ) {
          res.status(409).json({
            error: `Live WordPress content for "${item.field}" changed after this draft was generated (or original could not be verified). Generate a fresh draft and review before publishing.`,
            code: 'REMOTE_CONTENT_DRIFT',
          });
          return;
        }

        // Skip if live remote already matches the approved target value
        if (
          isFieldNoChangeRequired({
            field: item.field,
            originalValue: liveVal,
            recommendedValue: item.nextValue,
            originalSource: 'wp_entity_title',
          })
        ) {
          continue;
        }

        toPush.push(item);
      }

      if (toPush.length === 0) {
        res.status(400).json({
          error: 'All approved writable fields already match the live WordPress site. No remote changes were made.',
          code: 'NO_LIVE_CHANGES_NEEDED',
        });
        return;
      }

      const partialDraft: {
        title?: string;
        description?: string;
        shortDescription?: string;
        seoTitle?: string;
        seoDescription?: string;
        focusKeyword?: string;
      } = {};
      const appliedFields: WritableOptimizationFieldKey[] = [];
      const appliedSnapshot: Partial<Record<WritableOptimizationFieldKey, string>> = {};

      for (const item of toPush) {
        partialDraft[item.field] = item.nextValue;
        appliedFields.push(item.field);
        appliedSnapshot[item.field] = remoteSnap.values[item.field] ?? '';
      }

      const pushRes = await wpPushChange({
        siteUrl: connSiteUrl,
        secrets,
        seoPlugin,
        entityType: opt.entityType,
        remoteId: opt.remoteId,
        draft: partialDraft,
      });

      const unverifiedFields = appliedFields.filter((f) => !pushRes.updatedKeys.includes(f));
      if (!pushRes.updated || unverifiedFields.length > 0) {
        reconciliationRequired.set(inFlightKey, {
          operation: 'apply',
          fields: pushRes.updatedKeys,
          failedAt: new Date().toISOString(),
          reason: `Unverified remote update response for: ${unverifiedFields.join(', ') || 'all fields'}.`,
        });
        res.status(502).json({
          error: `WordPress response did not verify updates for (${unverifiedFields.join(', ') || appliedFields.join(', ')}). Reconcile live WordPress state before retrying.`,
          code: 'REMOTE_RESPONSE_UNVERIFIED',
          reconciliationRequired: true,
        });
        return;
      }

      const appliedAt = new Date().toISOString().slice(0, 64);
      try {
        await wpFsUpdateDoc(auth.idToken, 'seoOptimizations', optimizationId, {
          status: 'applied',
          appliedAt,
          appliedFields,
          appliedSnapshot,
        });
      } catch (persistErr) {
        const persistMsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
        const failedAt = new Date().toISOString();
        reconciliationRequired.set(inFlightKey, {
          operation: 'apply',
          fields: appliedFields,
          failedAt,
          reason: persistMsg.slice(0, 200),
        });
        await wpFsWriteSyncLog(auth, {
          websiteId: opt.websiteId,
          channel: opt.entityType === 'product' || opt.entityType === 'category' ? 'woocommerce' : 'wordpress',
          action: `Partial outcome: WP updated #${opt.remoteId}, audit save failed`,
          status: 'error',
          detail: `Remote fields updated (${appliedFields.join(', ')}), but Firestore audit save failed: ${persistMsg.slice(0, 350)}`,
        }).catch(() => {});
        res.status(500).json({
          error:
            'WordPress accepted the approved update, but saving the applied audit snapshot to Firestore failed. Live reconciliation is required before retrying.',
          code: 'PARTIAL_REMOTE_UPDATE_RECONCILIATION_REQUIRED',
          partialRemoteUpdate: true,
          reconciliationRequired: true,
          appliedFields,
        });
        return;
      }

      // Optionally re-crawl live page after applying change
      let verifiedScore: number | undefined;
      if (recheckLive && opt.targetUrl) {
        try {
          const live = await wpInspectPageRaw(opt.targetUrl, 4);
          verifiedScore = Math.trunc(live.page.score);
          await wpFsUpdateDoc(auth.idToken, 'seoOptimizations', optimizationId, {
            verifiedScore,
          });
        } catch {
          // ignore non-fatal re-scan failure
        }
      }

      await wpFsWriteSyncLog(auth, {
        websiteId: opt.websiteId,
        channel: opt.entityType === 'product' || opt.entityType === 'category' ? 'woocommerce' : 'wordpress',
        action: `Apply approved fields (${appliedFields.join(', ')}) #${opt.remoteId}`,
        status: 'success',
        detail: `${pushRes.detail}${verifiedScore !== undefined ? ` Post-apply live SEO score: ${verifiedScore}/100.` : ''}`,
      });

      res.json({
        ok: true,
        detail: pushRes.detail,
        appliedAt,
        appliedFields,
        verifiedScore,
      });
    } catch (err) {
      if (err instanceof WpCredentialStoreError || err instanceof FirebaseAdminError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof VaultError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed applying optimization to WordPress.';
      if (appliedOptForLog) {
        await wpFsWriteSyncLog(auth, {
          websiteId: appliedOptForLog.websiteId,
          channel:
            appliedOptForLog.entityType === 'product' ||
            appliedOptForLog.entityType === 'category'
              ? 'woocommerce'
              : 'wordpress',
          action: `Apply approved optimization #${appliedOptForLog.remoteId}`,
          status: 'error',
          detail: msg.slice(0, 500),
        }).catch(() => {});
      }
      res.status(500).json({ error: msg });
    } finally {
      applyInFlight.delete(inFlightKey);
    }
  });

  app.post('/api/wordpress/rollback', requireFirebaseAuth, aiLimiter, async (req, res) => {
    if (!wpLivePublishingEnabled) {
      res.status(503).json({
        error:
          'Live WordPress rollback is temporarily disabled until server-authoritative audit storage is configured. Generating, editing, per-field approval decisions, and advisory recommendations remain active.',
        code: 'LIVE_PUBLISHING_DISABLED',
      });
      return;
    }

    const auth = req.firebaseAuth;
    if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim()) {
      res.status(401).json({ error: 'Authenticated user verification failed.' });
      return;
    }
    const { optimizationId } = (req.body || {}) as { optimizationId?: string };
    if (!optimizationId || typeof optimizationId !== 'string' || !isValidFirestoreDocId(optimizationId)) {
      res.status(400).json({ error: 'Valid optimizationId is required.' });
      return;
    }

    const inFlightKey = `${auth.uid}:${optimizationId}`;
    const pendingRecon = reconciliationRequired.get(inFlightKey);
    if (pendingRecon) {
      res.status(409).json({
        error: `This optimization requires live reconciliation after a prior partial ${pendingRecon.operation} before rollback or retry.`,
        code: 'RECONCILIATION_REQUIRED',
        reconciliationRequired: true,
        appliedFields: pendingRecon.fields,
      });
      return;
    }

    if (rollbackInFlight.has(inFlightKey)) {
      res.status(409).json({
        error: 'A rollback request for this optimization is already in progress.',
        code: 'ROLLBACK_IN_PROGRESS',
      });
      return;
    }

    rollbackInFlight.add(inFlightKey);
    try {
      const opt = await wpFsGetDoc<{
        ownerId: string;
        websiteId: string;
        entityId?: string;
        remoteId: number;
        entityType: WpEntityType | 'url';
        targetUrl?: string;
        targetKeyword?: string;
        status: string;
        appliedFields?: WritableOptimizationFieldKey[];
        appliedSnapshot?: Partial<Record<WritableOptimizationFieldKey, string>>;
        optimizedDraft: OptimizationDraftFields;
        originalSnapshot: {
          title?: string;
          seoTitle?: string;
          seoDescription?: string;
          shortDescription?: string;
          description?: string;
          focusKeyword?: string;
        };
      }>(auth.idToken, 'seoOptimizations', optimizationId);

      if (!opt) {
        res.status(404).json({ error: 'Optimization record not found.' });
        return;
      }
      if (typeof opt.ownerId !== 'string' || !opt.ownerId.trim() || opt.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to roll back this optimization.' });
        return;
      }
      if (
        typeof opt.websiteId !== 'string' ||
        !opt.websiteId.trim() ||
        opt.websiteId !== opt.websiteId.trim() ||
        !isValidFirestoreDocId(opt.websiteId)
      ) {
        res.status(403).json({ error: 'Optimization website association is missing or invalid.' });
        return;
      }
      if (opt.status !== 'applied') {
        res.status(400).json({ error: 'Only applied optimizations can be rolled back.' });
        return;
      }
      if (opt.entityType === 'url' || !opt.remoteId || opt.remoteId <= 0) {
        res.status(400).json({ error: 'Cannot roll back URL-only draft without remote WordPress ID.' });
        return;
      }

      if (
        !Array.isArray(opt.appliedFields) ||
        opt.appliedFields.length === 0 ||
        !opt.appliedSnapshot ||
        typeof opt.appliedSnapshot !== 'object'
      ) {
        res.status(400).json({
          error:
            'Rollback blocked: this applied record does not contain verified appliedFields and pre-apply snapshot data.',
          code: 'UNSAFE_LEGACY_ROLLBACK',
        });
        return;
      }

      const restoreDraft: Partial<Record<WritableOptimizationFieldKey, string>> = {};
      const allowEmptyFields: WritableOptimizationFieldKey[] = [];
      for (const field of opt.appliedFields) {
        if (
          !(field in opt.appliedSnapshot) ||
          typeof opt.appliedSnapshot[field] !== 'string'
        ) {
          res.status(400).json({
            error: `Rollback blocked: verified pre-apply value for "${field}" is missing.`,
            code: 'MISSING_PREAPPLY_VALUE',
          });
          return;
        }
        const exactVal = opt.appliedSnapshot[field]!;
        restoreDraft[field] = exactVal;
        if (!exactVal.trim()) {
          allowEmptyFields.push(field);
        }
      }

      const website = await wpFsGetDoc<{ ownerId?: string }>(
        auth.idToken,
        'websites',
        opt.websiteId
      );
      if (
        !website ||
        typeof website.ownerId !== 'string' ||
        !website.ownerId.trim() ||
        website.ownerId !== auth.uid
      ) {
        res.status(403).json({
          error: 'Website ownership verification failed for this optimization.',
        });
        return;
      }

      if (opt.entityId !== undefined) {
        if (
          typeof opt.entityId !== 'string' ||
          !opt.entityId.trim() ||
          opt.entityId !== opt.entityId.trim() ||
          !isValidFirestoreDocId(opt.entityId)
        ) {
          res.status(409).json({
            error: 'Linked WordPress entity identifier is malformed.',
          });
          return;
        }
        const linkedEntity = await wpFsGetDoc<{
          ownerId: string;
          websiteId: string;
          remoteId: number;
          entityType: string;
        }>(auth.idToken, 'wpEntities', opt.entityId);
        if (
          !linkedEntity ||
          typeof linkedEntity.ownerId !== 'string' ||
          !linkedEntity.ownerId.trim() ||
          linkedEntity.ownerId !== auth.uid ||
          typeof linkedEntity.websiteId !== 'string' ||
          !linkedEntity.websiteId.trim() ||
          linkedEntity.websiteId !== opt.websiteId ||
          Number(linkedEntity.remoteId) !== Number(opt.remoteId) ||
          linkedEntity.entityType !== opt.entityType
        ) {
          res.status(409).json({
            error: 'Linked WordPress entity verification failed or no longer matches this website/entity.',
          });
          return;
        }
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      let connSiteUrl = '';
      let seoPlugin: DetectedSeoPlugin = 'none';
      let secrets: WpSecrets;

      if (storageMode === 'authoritative') {
        const authRead = await readAuthorizedConnection({
          uid: auth.uid,
          websiteId: opt.websiteId,
          options: storageOpts,
        });
        connSiteUrl = authRead.connection.siteUrl;
        seoPlugin = authRead.connection.seoPlugin || 'none';
        secrets = authRead.secrets;
      } else {
        const conn = await wpFsGetDoc<{
          ownerId?: string;
          websiteId?: string;
          siteUrl: string;
          encryptedSecrets?: unknown;
          seoPlugin: DetectedSeoPlugin;
        }>(auth.idToken, 'wpConnections', opt.websiteId);

        if (!conn) {
          res.status(404).json({ error: 'WordPress connection not found.' });
          return;
        }
        if (
          typeof conn.ownerId !== 'string' ||
          !conn.ownerId.trim() ||
          conn.ownerId !== auth.uid ||
          typeof conn.websiteId !== 'string' ||
          !conn.websiteId.trim() ||
          conn.websiteId !== conn.websiteId.trim() ||
          !isValidFirestoreDocId(conn.websiteId) ||
          conn.websiteId !== opt.websiteId
        ) {
          res.status(403).json({ error: 'Connection ownership verification failed for this website.' });
          return;
        }
        if (typeof conn.encryptedSecrets !== 'string' || !conn.encryptedSecrets.trim()) {
          throw new VaultError(
            'VAULT_MALFORMED_CIPHERTEXT',
            'Stored WordPress connection credentials are missing or invalid.',
            409
          );
        }

        connSiteUrl = conn.siteUrl;
        seoPlugin = conn.seoPlugin || 'none';
        const vaultState = getVaultState();
        secrets = wpDecryptSecrets<WpSecrets>(
          conn.encryptedSecrets,
          buildWpVaultContext(opt.websiteId, auth.uid),
          vaultState.vaultOpts
        );
      }

      // Verify current live WordPress values still match the applied draft values (never overwrite newer edits)
      const remoteSnap = await wpFetchRemoteSnapshot({
        siteUrl: connSiteUrl,
        secrets,
        seoPlugin,
        entityType: opt.entityType,
        remoteId: opt.remoteId,
        expectedTargetUrl: opt.targetUrl,
      });

      for (const field of opt.appliedFields) {
        if (!remoteSnap.known[field]) {
          res.status(409).json({
            error: `Rollback blocked: cannot verify current live WordPress value for "${field}" before restoring.`,
            code: 'REMOTE_VALUE_UNVERIFIED',
          });
          return;
        }
        const liveVal = remoteSnap.values[field] ?? '';
        const expectedAppliedVal = getDraftFieldValue(field, opt.optimizedDraft, opt.targetKeyword);
        const stillMatchesApplied =
          expectedAppliedVal.trim().length > 0 &&
          isFieldNoChangeRequired({
            field,
            originalValue: liveVal,
            recommendedValue: expectedAppliedVal,
            originalSource: 'wp_entity_title',
          });
        if (!stillMatchesApplied) {
          res.status(409).json({
            error: `Rollback blocked: live WordPress value for "${field}" was modified after the original apply. Reconcile manually on WordPress before restoring.`,
            code: 'REMOTE_CONTENT_DRIFT',
          });
          return;
        }
      }

      const rollbackRes = await wpPushChange({
        siteUrl: connSiteUrl,
        secrets,
        seoPlugin,
        entityType: opt.entityType,
        remoteId: opt.remoteId,
        allowEmptyFields,
        draft: restoreDraft,
      });

      const unverifiedRestore = opt.appliedFields.filter(
        (f) => !rollbackRes.updatedKeys.includes(f)
      );
      if (!rollbackRes.updated || unverifiedRestore.length > 0) {
        reconciliationRequired.set(inFlightKey, {
          operation: 'rollback',
          fields: rollbackRes.updatedKeys,
          failedAt: new Date().toISOString(),
          reason: `Unverified remote rollback response for: ${unverifiedRestore.join(', ') || 'all fields'}.`,
        });
        res.status(502).json({
          error: `WordPress rollback response could not be verified for (${unverifiedRestore.join(', ') || opt.appliedFields.join(', ')}). Reconcile live WordPress state before retrying.`,
          code: 'REMOTE_RESPONSE_UNVERIFIED',
          reconciliationRequired: true,
        });
        return;
      }

      try {
        await wpFsUpdateDoc(auth.idToken, 'seoOptimizations', optimizationId, {
          status: 'rolled_back',
        });
      } catch (persistErr) {
        const persistMsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
        const failedAt = new Date().toISOString();
        reconciliationRequired.set(inFlightKey, {
          operation: 'rollback',
          fields: opt.appliedFields,
          failedAt,
          reason: persistMsg.slice(0, 200),
        });
        await wpFsWriteSyncLog(auth, {
          websiteId: opt.websiteId,
          channel: 'wordpress',
          action: `Partial rollback outcome #${opt.remoteId}`,
          status: 'error',
          detail: `Remote rollback succeeded (${opt.appliedFields.join(', ')}), but Firestore status update failed: ${persistMsg.slice(0, 350)}`,
        }).catch(() => {});
        res.status(500).json({
          error:
            'WordPress restored the original values, but updating the optimization status in Firestore failed. Reconcile before retrying.',
          code: 'PARTIAL_REMOTE_ROLLBACK_RECONCILIATION_REQUIRED',
          partialRemoteRollback: true,
          reconciliationRequired: true,
          restoredFields: opt.appliedFields,
        });
        return;
      }

      await wpFsWriteSyncLog(auth, {
        websiteId: opt.websiteId,
        channel: 'wordpress',
        action: `Rollback fields (${opt.appliedFields.join(', ')}) #${opt.remoteId}`,
        status: 'warning',
        detail: `Restored verified pre-apply snapshot: ${rollbackRes.detail}`,
      });

      res.json({
        ok: true,
        detail: rollbackRes.detail,
        restoredFields: opt.appliedFields,
      });
    } catch (err) {
      if (err instanceof WpCredentialStoreError || err instanceof FirebaseAdminError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof VaultError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Rollback failed.';
      res.status(500).json({ error: msg });
    } finally {
      rollbackInFlight.delete(inFlightKey);
    }
  });

  app.delete('/api/wordpress/disconnect', requireFirebaseAuth, async (req, res) => {
    try {
      const websiteId = String(req.query.websiteId || req.body?.websiteId || '').trim();
      if (!isValidFirestoreDocId(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }
      const auth = req.firebaseAuth;
      if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim() || auth.uid.trim() !== auth.uid) {
        res.status(401).json({ error: 'Authenticated Firebase user ID is required.' });
        return;
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      if (storageMode === 'authoritative') {
        const result = await disconnectAuthorizedConnection({
          uid: auth.uid,
          websiteId,
          options: storageOpts,
        });
        if (result.deleted) {
          await wpFsWriteSyncLog(auth, {
            websiteId,
            channel: 'wordpress',
            action: 'Disconnect store credentials',
            status: 'warning',
            detail: 'Removed encrypted WordPress/WooCommerce credentials from server vault.',
          });
        }
        res.json({ ok: true });
        return;
      }

      assertConfiguredMaintenanceAllowsWrites(storageOpts.maintenanceOptions);

      const website = await wpFsGetDoc<{ ownerId?: string }>(
        auth.idToken,
        'websites',
        websiteId
      );
      if (
        !website ||
        typeof website.ownerId !== 'string' ||
        !website.ownerId.trim() ||
        website.ownerId !== auth.uid
      ) {
        res.status(403).json({
          error: 'You do not have permission to disconnect this website.',
        });
        return;
      }

      const existingMeta = await wpFsGetDocWithMeta<{ ownerId?: string; websiteId?: string }>(
        auth.idToken,
        'wpConnections',
        websiteId
      );
      if (!existingMeta) {
        res.json({ ok: true });
        return;
      }
      if (
        typeof existingMeta.data.ownerId !== 'string' ||
        !existingMeta.data.ownerId.trim() ||
        existingMeta.data.ownerId !== auth.uid ||
        typeof existingMeta.data.websiteId !== 'string' ||
        !existingMeta.data.websiteId.trim() ||
        existingMeta.data.websiteId !== websiteId
      ) {
        res.status(403).json({
          error: 'Connection ownership verification failed for disconnect.',
        });
        return;
      }
      if (!isValidFirestoreTimestamp(existingMeta.updateTime)) {
        res.status(409).json({
          error:
            'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
          code: 'CONCURRENCY_METADATA_REQUIRED',
        });
        return;
      }

      await wpFsDeleteDoc(auth.idToken, 'wpConnections', websiteId, {
        expectedUpdateTime: existingMeta.updateTime,
        requireUpdateTime: true,
      });
      await wpFsWriteSyncLog(auth, {
        websiteId,
        channel: 'wordpress',
        action: 'Disconnect store credentials',
        status: 'warning',
        detail: 'Removed encrypted WordPress/WooCommerce credentials from vault.',
      });
      res.json({ ok: true });
    } catch (err) {
      if (
        err instanceof CredentialMaintenanceError ||
        err instanceof WpCredentialStoreError ||
        err instanceof FirebaseAdminError
      ) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (isFirestoreConcurrencyMetadataError(err)) {
        res.status(409).json({
          error:
            'Could not verify connection concurrency metadata (missing or invalid updateTime). Reload and retry.',
          code: 'CONCURRENCY_METADATA_REQUIRED',
        });
        return;
      }
      if (isFirestoreConflictError(err)) {
        res.status(409).json({
          error: 'Connection changed concurrently during disconnect. Reload and retry.',
          code: 'CONCURRENT_MODIFICATION',
        });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Disconnect failed.' });
    }
  });

  app.delete('/api/websites/:websiteId', requireFirebaseAuth, async (req, res) => {
    try {
      const websiteId = String(req.params.websiteId || '').trim();
      if (!isValidFirestoreDocId(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }

      const auth = req.firebaseAuth;
      if (!auth || typeof auth.uid !== 'string' || !auth.uid.trim() || auth.uid.trim() !== auth.uid) {
        res.status(401).json({ error: 'Authenticated Firebase user ID is required.' });
        return;
      }

      const storageOpts = getWpStorageOptions();
      const storageMode = resolveWpCredentialStorageMode(storageOpts);

      if (storageMode !== 'authoritative') {
        res.status(503).json({
          error:
            'Server-authoritative website deletion is only active when WP_CREDENTIAL_STORAGE_MODE=authoritative.',
          code: 'WP_AUTHORITATIVE_STORAGE_REQUIRED',
        });
        return;
      }

      const result = await deleteWebsiteServerAuthoritative({
        uid: auth.uid,
        websiteId,
        options: storageOpts,
      });
      res.json(result);
    } catch (err) {
      if (
        err instanceof CredentialMaintenanceError ||
        err instanceof WpCredentialStoreError ||
        err instanceof FirebaseAdminError
      ) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Website deletion failed.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 8. Phase 5: Google Search Console Live OAuth API Integration
  // ---------------------------------------------------------------------------
  app.post('/api/gsc/sites', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gscToken) {
        res.status(401).json({ error: 'Google Search Console OAuth access token is required.' });
        return;
      }
      const gscRes = await fetch('https://www.googleapis.com/webmasters/v3/sites', {
        headers: { Authorization: `Bearer ${gscToken}` },
      });
      const data = await gscRes.json();
      if (!gscRes.ok) {
        res.status(gscRes.status).json({
          error: data?.error?.message || `Google Search Console API error (${gscRes.status}).`,
        });
        return;
      }
      res.json({ siteEntry: data.siteEntry || [] });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed fetching GSC sites.' });
    }
  });

  app.post('/api/gsc/performance', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gscToken) {
        res.status(401).json({ error: 'Connect Google Search Console OAuth first.' });
        return;
      }
      const auth = req.firebaseAuth!;
      const { websiteId, propertyUrl, days = 28 } = req.body as {
        websiteId?: string;
        propertyUrl?: string;
        days?: number;
      };
      if (!websiteId || !propertyUrl || !/^[a-zA-Z0-9_-]{1,128}$/.test(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId and propertyUrl are required.' });
        return;
      }

      const site = await fsGetDoc<{ ownerId: string; domain: string; url: string }>(
        auth.idToken,
        'websites',
        websiteId
      );
      if (!site) {
        res.status(404).json({ error: 'Website not found.' });
        return;
      }
      if (site.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to sync Search Console for this website.' });
        return;
      }

      const periodDays = Math.max(7, Math.min(90, Number(days) || 28));
      // GSC data typically lags 2 days behind current UTC date
      const endDate = isoDateDaysAgo(2);
      const startDate = isoDateDaysAgo(2 + periodDays - 1);
      const prevEndDate = isoDateDaysAgo(2 + periodDays);
      const prevStartDate = isoDateDaysAgo(2 + periodDays * 2 - 1);

      const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
        propertyUrl
      )}/searchAnalytics/query`;

      const queryGsc = async (body: Record<string, unknown>) => {
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gscToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        const json = await r.json();
        if (!r.ok) {
          throw new Error(json?.error?.message || `GSC Search Analytics error (${r.status}).`);
        }
        return (json.rows || []) as Array<{
          keys?: string[];
          clicks?: number;
          impressions?: number;
          ctr?: number;
          position?: number;
        }>;
      };

      const [dailyRows, queryRows, pageRows, countryRows, deviceRows, prevSummaryRows, prevPageRows] = await Promise.all([
        queryGsc({ startDate, endDate, dimensions: ['date'], rowLimit: 90 }),
        queryGsc({ startDate, endDate, dimensions: ['query'], rowLimit: 40 }),
        queryGsc({ startDate, endDate, dimensions: ['page'], rowLimit: 40 }),
        queryGsc({ startDate, endDate, dimensions: ['country'], rowLimit: 25 }),
        queryGsc({ startDate, endDate, dimensions: ['device'], rowLimit: 10 }),
        queryGsc({ startDate: prevStartDate, endDate: prevEndDate, dimensions: ['date'], rowLimit: 90 }),
        queryGsc({ startDate: prevStartDate, endDate: prevEndDate, dimensions: ['page'], rowLimit: 40 }),
      ]);

      const totalClicks = Math.trunc(dailyRows.reduce((s, r) => s + (r.clicks || 0), 0));
      const totalImpressions = Math.trunc(dailyRows.reduce((s, r) => s + (r.impressions || 0), 0));
      const avgCtr =
        totalImpressions > 0 ? Number(((totalClicks / totalImpressions) * 100).toFixed(2)) : 0;
      const weightedRows = dailyRows.filter((r) => (r.impressions || 0) > 0);
      const weightedPosSum = weightedRows.reduce(
        (s, r) => s + (r.position || 0) * (r.impressions || 0),
        0
      );
      const weightDenom = weightedRows.reduce((s, r) => s + (r.impressions || 0), 0);
      const avgPosition =
        weightDenom > 0
          ? Number((weightedPosSum / weightDenom).toFixed(1))
          : dailyRows.length > 0
          ? Number((dailyRows.reduce((s, r) => s + (r.position || 0), 0) / dailyRows.length).toFixed(1))
          : 0;

      const prevClicks = Math.trunc(prevSummaryRows.reduce((s, r) => s + (r.clicks || 0), 0));
      const prevImpressions = Math.trunc(
        prevSummaryRows.reduce((s, r) => s + (r.impressions || 0), 0)
      );

      const prevPageMap = new Map(
        prevPageRows.map((r) => [r.keys?.[0] || '', { clicks: r.clicks || 0, position: r.position || 0 }])
      );

      const dailySeries = dailyRows.slice(0, 90).map((r) => ({
        date: r.keys?.[0] || '',
        clicks: Math.trunc(r.clicks || 0),
        impressions: Math.trunc(r.impressions || 0),
        ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
        position: Number((r.position || 0).toFixed(1)),
      }));

      const topQueries = queryRows.slice(0, 50).map((r) => ({
        query: r.keys?.[0] || '',
        clicks: Math.trunc(r.clicks || 0),
        impressions: Math.trunc(r.impressions || 0),
        ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
        position: Number((r.position || 0).toFixed(1)),
      }));

      const topPages = pageRows.slice(0, 50).map((r) => {
        const url = r.keys?.[0] || '';
        const prev = prevPageMap.get(url);
        const curPos = Number((r.position || 0).toFixed(1));
        const posDelta = prev ? Number((prev.position - curPos).toFixed(1)) : 0; // positive = improved
        return {
          page: url,
          clicks: Math.trunc(r.clicks || 0),
          impressions: Math.trunc(r.impressions || 0),
          ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
          position: curPos,
          positionDelta: posDelta,
        };
      });

      const topCountries = countryRows.slice(0, 25).map((r) => ({
        country: String(r.keys?.[0] || '').toUpperCase(),
        clicks: Math.trunc(r.clicks || 0),
        impressions: Math.trunc(r.impressions || 0),
        ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
        position: Number((r.position || 0).toFixed(1)),
      }));

      const topDevices = deviceRows.slice(0, 10).map((r) => ({
        device: String(r.keys?.[0] || '').toUpperCase(),
        clicks: Math.trunc(r.clicks || 0),
        impressions: Math.trunc(r.impressions || 0),
        ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
        position: Number((r.position || 0).toFixed(1)),
      }));

      const snapshotId = makeDocId('gsc');
      const snapshotPayload = {
        ownerId: auth.uid,
        websiteId,
        propertyUrl: propertyUrl.slice(0, 500),
        dateRangeStart: startDate,
        dateRangeEnd: endDate,
        totalClicks,
        totalImpressions,
        avgCtr,
        avgPosition,
        prevClicks,
        prevImpressions,
        dailySeries,
        topQueries,
        topPages,
        topCountries,
        topDevices,
      };

      await fsCreateDoc(auth.idToken, 'gscSnapshots', snapshotId, snapshotPayload, ['createdAt']);
      await fsWriteSyncLog(auth, {
        websiteId,
        channel: 'gsc',
        action: `Sync Search Console (${periodDays}d)`,
        status: 'success',
        detail: `${propertyUrl}: ${totalClicks} clicks, ${totalImpressions} impressions, avg position ${avgPosition}.`,
      });

      res.json({ id: snapshotId, ...snapshotPayload });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Google Search Console sync failed.',
      });
    }
  });

  app.post('/api/gsc/inspect', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gscToken) {
        res.status(401).json({ error: 'Connect Google Search Console OAuth first.' });
        return;
      }
      const { inspectionUrl, siteUrl } = req.body as {
        inspectionUrl?: string;
        siteUrl?: string;
      };
      if (!inspectionUrl || !siteUrl) {
        res.status(400).json({ error: 'inspectionUrl and siteUrl are required.' });
        return;
      }

      const apiRes = await fetch('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gscToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ inspectionUrl, siteUrl }),
      });
      const json = await apiRes.json();
      if (!apiRes.ok) {
        res.status(apiRes.status).json({
          error: json?.error?.message || `URL Inspection API returned HTTP ${apiRes.status}.`,
        });
        return;
      }

      const idxResult = json?.inspectionResult?.indexStatusResult || {};
      res.json({
        verdict: idxResult.verdict || 'UNKNOWN',
        coverageState: idxResult.coverageState || 'Unknown',
        indexingState: idxResult.indexingState || 'Unknown',
        lastCrawlTime: idxResult.lastCrawlTime || null,
        googleCanonical: idxResult.googleCanonical || null,
        userCanonical: idxResult.userCanonical || null,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'URL inspection failed.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 9. Phase 6: Google Rank Tracker (GSC Verified OR Authorized SERP API Only)
  // ---------------------------------------------------------------------------
  app.post('/api/rank-tracker/check', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { websiteId, keywordIds, gscPropertyUrl } = req.body as {
        websiteId?: string;
        keywordIds?: string[];
        gscPropertyUrl?: string;
      };
      if (!websiteId || !/^[a-zA-Z0-9_-]{1,128}$/.test(websiteId) || !Array.isArray(keywordIds) || keywordIds.length === 0) {
        res.status(400).json({ error: 'Valid websiteId and keywordIds[] are required.' });
        return;
      }

      const gscToken = String(req.headers['x-google-access-token'] || '').trim();
      const serpApiKey = process.env.SERP_API_KEY?.trim() || '';
      const serpProvider = (process.env.SERP_API_PROVIDER || 'serper').toLowerCase();

      if (!gscToken && !serpApiKey) {
        res.status(400).json({
          error: 'No authorized ranking source connected. Connect Google Search Console OAuth (free verified positions) or set SERP_API_KEY on the server. RankPilot never scrapes Google HTML or invents rankings.',
        });
        return;
      }

      const auth = req.firebaseAuth!;
      const site = await fsGetDoc<{ ownerId: string; domain: string; url: string }>(
        auth.idToken,
        'websites',
        websiteId
      );
      if (!site) {
        res.status(404).json({ error: 'Website not found.' });
        return;
      }
      if (site.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to check rankings for this website.' });
        return;
      }
      const targetDomain = site.domain.replace(/^www\./, '').toLowerCase();

      // If GSC token + property URL is available, query Search Analytics for all queries in last 14 days
      const gscQueryMap = new Map<
        string,
        { position: number; clicks: number; impressions: number; page?: string }
      >();
      if (gscToken && gscPropertyUrl) {
        const endDate = isoDateDaysAgo(2);
        const startDate = isoDateDaysAgo(16);
        const gscRes = await fetch(
          `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
            gscPropertyUrl
          )}/searchAnalytics/query`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${gscToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              startDate,
              endDate,
              dimensions: ['query', 'page'],
              rowLimit: 500,
            }),
          }
        );
        if (gscRes.ok) {
          const json = await gscRes.json();
          for (const row of (json.rows || []) as Array<{
            keys?: string[];
            clicks?: number;
            impressions?: number;
            position?: number;
          }>) {
            const q = (row.keys?.[0] || '').toLowerCase().trim();
            const page = row.keys?.[1] || '';
            if (!q) continue;
            const prev = gscQueryMap.get(q);
            if (!prev || (row.impressions || 0) > prev.impressions) {
              gscQueryMap.set(q, {
                position: Number((row.position || 0).toFixed(1)),
                clicks: Math.trunc(row.clicks || 0),
                impressions: Math.trunc(row.impressions || 0),
                page,
              });
            }
          }
        }
      }

      const today = new Date().toISOString().slice(0, 10);
      const updatedResults: Array<{
        id: string;
        keyword: string;
        currentPosition: number;
        sourceType: string;
      }> = [];

      for (const kwId of keywordIds.slice(0, 20)) {
        if (typeof kwId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(kwId)) continue;
        const kwDoc = await fsGetDoc<{
          ownerId: string;
          websiteId: string;
          keyword: string;
          targetUrl?: string;
          country: string;
          language: string;
          device: 'desktop' | 'mobile';
          currentPosition: number;
          bestPosition: number;
          history: Array<{ date: string; position: number; source: string }>;
        }>(auth.idToken, 'trackedKeywords', kwId);
        if (!kwDoc || kwDoc.ownerId !== auth.uid || kwDoc.websiteId !== websiteId) continue;

        let newPos = kwDoc.currentPosition || 0;
        let clicks = 0;
        let impressions = 0;
        let sourceType: 'gsc_verified' | 'serp_api' | 'unverified' = 'unverified';
        let matchedUrl = kwDoc.targetUrl || '';

        const gscHit = gscQueryMap.get(kwDoc.keyword.toLowerCase().trim());
        if (gscHit && gscHit.position > 0) {
          newPos = gscHit.position;
          clicks = gscHit.clicks;
          impressions = gscHit.impressions;
          sourceType = 'gsc_verified';
          if (gscHit.page && !matchedUrl) matchedUrl = gscHit.page;
        } else if (serpApiKey) {
          const glCode =
            COUNTRY_TARGETS[kwDoc.country.toUpperCase()]?.gl ||
            kwDoc.country.toLowerCase().slice(0, 2);
          if (serpProvider === 'serper') {
            const sRes = await fetch('https://google.serper.dev/search', {
              method: 'POST',
              headers: {
                'X-API-KEY': serpApiKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                q: kwDoc.keyword,
                gl: glCode,
                hl: kwDoc.language.toLowerCase().slice(0, 2),
                num: 50,
              }),
            });
            if (sRes.ok) {
              const sJson = (await sRes.json()) as {
                organic?: Array<{ link?: string; position?: number }>;
              };
              const match = (sJson.organic || []).find((r) =>
                String(r.link || '').toLowerCase().includes(targetDomain)
              );
              newPos = match?.position ? Number(match.position) : 0;
              sourceType = 'serp_api';
              if (match?.link && !matchedUrl) matchedUrl = match.link;
            }
          } else if (serpProvider === 'serpapi') {
            const url = new URL('https://serpapi.com/search.json');
            url.searchParams.set('q', kwDoc.keyword);
            url.searchParams.set('gl', glCode);
            url.searchParams.set('hl', kwDoc.language.toLowerCase().slice(0, 2));
            url.searchParams.set('device', kwDoc.device);
            url.searchParams.set('num', '50');
            url.searchParams.set('api_key', serpApiKey);
            const sRes = await fetch(url.toString());
            if (sRes.ok) {
              const sJson = (await sRes.json()) as {
                organic_results?: Array<{ link?: string; position?: number }>;
              };
              const match = (sJson.organic_results || []).find((r) =>
                String(r.link || '').toLowerCase().includes(targetDomain)
              );
              newPos = match?.position ? Number(match.position) : 0;
              sourceType = 'serp_api';
              if (match?.link && !matchedUrl) matchedUrl = match.link;
            }
          }
        }

        const prevPos = kwDoc.currentPosition || 0;
        const bestPos =
          newPos > 0
            ? kwDoc.bestPosition > 0
              ? Math.min(kwDoc.bestPosition, newPos)
              : newPos
            : kwDoc.bestPosition || 0;

        const nextHistory = [
          ...(Array.isArray(kwDoc.history) ? kwDoc.history.filter((h) => h.date !== today) : []),
          { date: today, position: newPos, source: sourceType },
        ].slice(-55);

        await fsUpdateDoc(auth.idToken, 'trackedKeywords', kwId, {
          targetUrl: matchedUrl.slice(0, 500),
          previousPosition: prevPos,
          currentPosition: newPos,
          bestPosition: bestPos,
          sourceType,
          clicks: Math.trunc(clicks),
          impressions: Math.trunc(impressions),
          history: nextHistory,
          lastCheckedAt: new Date().toISOString().slice(0, 64),
        });

        updatedResults.push({
          id: kwId,
          keyword: kwDoc.keyword,
          currentPosition: newPos,
          sourceType,
        });
      }

      await fsWriteSyncLog(auth, {
        websiteId,
        channel: 'rank_tracker',
        action: `Synced ${updatedResults.length} tracked keyword(s)`,
        status: 'success',
        detail: `Checked positions via ${gscToken ? 'Google Search Console' : 'Authorized SERP API'}.`,
      });

      res.json({ updated: updatedResults });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Rank sync failed.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 10. Phase 7: Google PageSpeed Insights v5 + Technical Monitor
  // ---------------------------------------------------------------------------
  interface PagespeedRequestDeadlineState {
    correlationId: string;
    startedAt: number;
    deadlineAt: number;
    deadlineController: AbortController;
    timedOut: boolean;
  }

  const pagespeedDeadlineMiddleware: express.RequestHandler = (_req, res, next) => {
    const correlationId = crypto.randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const deadlineAt = startedAt + pagespeedEndpointDeadlineMs;
    const deadlineController = new AbortController();
    const state: PagespeedRequestDeadlineState = {
      correlationId,
      startedAt,
      deadlineAt,
      deadlineController,
      timedOut: false,
    };
    res.locals.pagespeedDeadline = state;

    const origStatus = res.status.bind(res);
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    res.status = ((code: number) => (res.headersSent ? res : origStatus(code))) as typeof res.status;
    res.json = ((body?: unknown) => (res.headersSent ? res : origJson(body))) as typeof res.json;
    res.send = ((body?: unknown) => (res.headersSent ? res : origSend(body))) as typeof res.send;

    const deadlineTimer = setTimeout(() => {
      state.timedOut = true;
      deadlineController.abort(
        new DOMException('Overall PageSpeed endpoint deadline exceeded', 'TimeoutError')
      );
      if (!res.headersSent && !res.writableEnded) {
        console.warn(
          '[PageSpeedRoute]',
          JSON.stringify({
            correlationId,
            endpoint: '/api/pagespeed/analyze',
            status: 504,
            stage: 'endpoint_deadline',
            totalDurationMs: Date.now() - startedAt,
          })
        );
        origStatus(504);
        origJson({
          error:
            'PageSpeed Insights audit exceeded the overall request deadline (504). Existing saved snapshots remain intact — please try again shortly.',
          code: 'PAGESPEED_API_ERROR',
          errorCategory: 'timeout',
          correlationId,
          stage: 'endpoint_deadline',
        });
      }
    }, pagespeedEndpointDeadlineMs);

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (!res.writableEnded && !deadlineController.signal.aborted) {
        deadlineController.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };

    res.once('finish', () => clearTimeout(deadlineTimer));
    res.once('close', cleanup);
    next();
  };

  app.post(
    '/api/pagespeed/analyze',
    pagespeedDeadlineMiddleware,
    requireFirebaseAuth,
    aiLimiter,
    async (req, res) => {
      const state = res.locals.pagespeedDeadline as PagespeedRequestDeadlineState;
      if (state.timedOut || state.deadlineController.signal.aborted || res.headersSent) {
        return;
      }
      const correlationId = state.correlationId;

      try {
        const {
          websiteId,
          url,
          strategy = 'mobile',
          forceRefresh = false,
        } = (req.body || {}) as {
          websiteId?: string;
          url?: string;
          strategy?: 'mobile' | 'desktop';
          forceRefresh?: boolean;
        };

        const cleanWebsiteId = typeof websiteId === 'string' ? websiteId.trim() : '';
        const cleanUrl = typeof url === 'string' ? url.trim() : '';
        if (!cleanWebsiteId || !cleanUrl || cleanUrl.length > 500) {
          res.status(400).json({ error: 'websiteId and a valid url (max 500 chars) are required.', correlationId });
          return;
        }
        if (!/^[a-zA-Z0-9_-]{2,128}$/.test(cleanWebsiteId)) {
          res.status(400).json({ error: 'Invalid websiteId format.', correlationId });
          return;
        }
        if (strategy !== undefined && strategy !== 'mobile' && strategy !== 'desktop') {
          res.status(400).json({ error: 'strategy must be either "mobile" or "desktop".', correlationId });
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = await raceWithAbort(
            validatePublicHttpUrl(cleanUrl),
            state.deadlineController.signal
          );
        } catch (urlErr) {
          if (state.deadlineController.signal.aborted) {
            throw urlErr;
          }
          res.status(400).json({
            error: urlErr instanceof Error ? urlErr.message : 'Invalid public URL.',
            correlationId,
          });
          return;
        }

        const normalizedUrl = normalizePsiUrl(parsedUrl);
        const cleanStrategy = strategy === 'desktop' ? 'desktop' : 'mobile';
        const isForceRefresh = forceRefresh === true;
        const auth = req.firebaseAuth!;
        const keyCfg = getPageSpeedKeyConfig();

        // 0. Server-side website ownership verification before reading caches or calling Google PSI
        let ownedSite: { ownerId?: string; domain?: string; url?: string } | null = null;
        try {
          ownedSite = await raceWithAbort(
            fsGetDoc<{ ownerId?: string; domain?: string; url?: string }>(
              auth.idToken,
              'websites',
              cleanWebsiteId,
              state.deadlineController.signal
            ),
            state.deadlineController.signal
          );
        } catch (siteErr) {
          if (state.deadlineController.signal.aborted) {
            throw siteErr;
          }
          if (siteErr instanceof FirestoreRestError && siteErr.status === 403) {
            res.status(403).json({
              error: 'You do not have permission to access or audit this website.',
              code: 'FORBIDDEN_WEBSITE',
              correlationId,
            });
            return;
          }
          throw siteErr;
        }

        if (!ownedSite) {
          res.status(404).json({
            error: 'Website not found for the authenticated account.',
            code: 'WEBSITE_NOT_FOUND',
            correlationId,
          });
          return;
        }
        if (ownedSite.ownerId && ownedSite.ownerId !== auth.uid) {
          res.status(403).json({
            error: 'Cross-tenant website access denied.',
            code: 'FORBIDDEN_WEBSITE',
            correlationId,
          });
          return;
        }

        // 1. Paginated owner-scoped Firestore lookup (>100 docs supported without composite indexes)
        let lastMeasuredMs = 0;
        try {
          const existingDocs = await raceWithAbort(
            fsQueryByOwnerPaginated<{
              ownerId?: string;
              websiteId?: string;
              url?: string;
              strategy?: string;
              createdAt?: string;
              performanceScore?: number;
              seoScore?: number;
              accessibilityScore?: number;
              bestPracticesScore?: number;
              lcpMs?: number;
              cls?: number;
              inpMs?: number;
              fcpMs?: number;
              ttfbMs?: number;
              robotsStatus?: string;
              sitemapStatus?: string;
              opportunities?: Array<{ title: string; savings: string; description: string }>;
            }>(auth.idToken, 'technicalSnapshots', auth.uid, {
              pageSize: 200,
              maxPages: 10,
              signal: state.deadlineController.signal,
            }),
            state.deadlineController.signal
          );

          const nowMs = Date.now();
          const matchingDocs = existingDocs
            .filter((doc) => {
              if (doc.ownerId && doc.ownerId !== auth.uid) return false;
              if (doc.websiteId !== cleanWebsiteId || doc.strategy !== cleanStrategy || !doc.url) {
                return false;
              }
              try {
                const docNormalized = normalizePsiUrl(new URL(doc.url));
                return docNormalized === normalizedUrl;
              } catch {
                return false;
              }
            })
            .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

          const latestDoc = matchingDocs[0];
          const latestCreatedMs = latestDoc?.createdAt ? Date.parse(latestDoc.createdAt) : 0;
          if (Number.isFinite(latestCreatedMs) && latestCreatedMs > 0) {
            lastMeasuredMs = latestCreatedMs;
          }

          if (!isForceRefresh && latestDoc && latestCreatedMs > 0 && nowMs - latestCreatedMs < PSI_CACHE_TTL_MS) {
            let robotsStatus = latestDoc.robotsStatus || 'Checked';
            let sitemapStatus = latestDoc.sitemapStatus || 'Checked';
            let crawlChecksIncomplete = isRobotsOrSitemapStatusIncomplete(robotsStatus, sitemapStatus);

            if (crawlChecksIncomplete && state.deadlineAt - Date.now() > 4000) {
              const robotsImpl = appOptions.pagespeedRobotsFn ?? inspectRobotsAndSitemap;
              let robotsCacheTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                const refreshed = await Promise.race([
                  robotsImpl(parsedUrl).catch(() => null),
                  new Promise<null>((resolve) => {
                    robotsCacheTimer = setTimeout(() => resolve(null), 3500);
                  }),
                ]).finally(() => {
                  if (robotsCacheTimer !== undefined) {
                    clearTimeout(robotsCacheTimer);
                    robotsCacheTimer = undefined;
                  }
                });
                if (refreshed) {
                  const formatted = formatRobotsAndSitemapStatus(refreshed);
                  robotsStatus = formatted.robotsStatus;
                  sitemapStatus = formatted.sitemapStatus;
                  crawlChecksIncomplete = formatted.crawlChecksIncomplete;
                }
              } catch {
                // keep incomplete status
              }
            }

            if (state.timedOut || state.deadlineController.signal.aborted || res.headersSent) {
              return;
            }

            res.json({
              ...latestDoc,
              robotsStatus,
              sitemapStatus,
              crawlChecksIncomplete,
              metricAvailability: computeStoredSnapshotMetricAvailability(latestDoc),
              cached: true,
              cacheSource: 'firestore',
              cachedAt: latestDoc.createdAt,
              measuredAt: latestDoc.createdAt,
              retrievedAt: new Date(nowMs).toISOString(),
              cacheExpiresAt: new Date(latestCreatedMs + PSI_CACHE_TTL_MS).toISOString(),
              keySource: keyCfg.source,
              forceRefreshed: false,
              correlationId,
            });
            return;
          }
        } catch (cacheLookupErr) {
          if (state.deadlineController.signal.aborted) {
            throw cacheLookupErr;
          }
          console.warn(
            'Non-fatal Firestore 24h PageSpeed cache check error:',
            cacheLookupErr instanceof Error ? cacheLookupErr.message : cacheLookupErr
          );
        }

        // 2. Fetch via tenant/website/URL/device-isolated 24h memory cache + deduplicated in-flight + single persistence
        const psiResult = await fetchPageSpeedWithCache(parsedUrl, cleanStrategy, {
          ownerId: auth.uid,
          websiteId: cleanWebsiteId,
          forceRefresh: isForceRefresh,
          lastMeasuredMs,
          forceRefreshCooldownMs: appOptions.pagespeedForceRefreshCooldownMs,
          deadlineAt: state.deadlineAt,
          signal: state.deadlineController.signal,
          fetchFn: appOptions.pagespeedFetchFn,
          robotsFn: appOptions.pagespeedRobotsFn,
          persistFn: async ({ metrics, durationMs, measuredAt }) => {
            const techId = makeDocId('tech');
            const snapshotPayload = {
              ownerId: auth.uid,
              websiteId: cleanWebsiteId,
              ...metrics,
            };
            await fsCreateDoc(auth.idToken, 'technicalSnapshots', techId, snapshotPayload, ['createdAt']);
            await fsWriteSyncLog(auth, {
              websiteId: cleanWebsiteId,
              channel: 'pagespeed',
              action: isForceRefresh
                ? `PageSpeed ${cleanStrategy} force re-audit`
                : `PageSpeed ${cleanStrategy} audit`,
              status: metrics.performanceScore >= 75 ? 'success' : 'warning',
              detail: `${parsedUrl.hostname} (${cleanStrategy}): Perf ${metrics.performanceScore}, SEO ${metrics.seoScore}, LCP ${metrics.lcpMs > 0 ? `${(metrics.lcpMs / 1000).toFixed(2)}s` : 'N/A'}, CLS ${metrics.cls} (${Math.round(durationMs / 100) / 10}s).`,
            });
            return { id: techId, measuredAt };
          },
        });

        if (state.timedOut || state.deadlineController.signal.aborted || res.headersSent) {
          return;
        }

        const snapshotId = psiResult.snapshotId || makeDocId('tech');
        res.json({
          id: snapshotId,
          ownerId: auth.uid,
          websiteId: cleanWebsiteId,
          ...psiResult.metrics,
          createdAt: psiResult.measuredAt,
          cached: psiResult.cached,
          cacheSource: psiResult.cacheSource,
          cachedAt: psiResult.cachedAt,
          measuredAt: psiResult.measuredAt,
          retrievedAt: psiResult.retrievedAt,
          cacheExpiresAt: psiResult.cacheExpiresAt,
          keySource: psiResult.keySource,
          durationMs: psiResult.durationMs,
          upstreamStatus: psiResult.upstreamStatus,
          attempts: psiResult.attempts,
          timeoutMs: psiResult.timeoutMs,
          crawlChecksIncomplete: psiResult.crawlChecksIncomplete,
          metricAvailability: psiResult.metricAvailability,
          fieldMetrics: psiResult.fieldMetrics,
          forceRefreshed: psiResult.forceRefreshed,
          correlationId,
        });
      } catch (err) {
        if (state.timedOut || res.headersSent) {
          return;
        }
        const isDeadlineAbort =
          state.deadlineController.signal.aborted ||
          (err instanceof PageSpeedApiError && err.stage === 'endpoint_deadline');

        if (isDeadlineAbort && !(err instanceof PageSpeedApiError)) {
          res.status(504).json({
            error:
              'PageSpeed Insights audit exceeded the overall request deadline (504). Existing saved snapshots remain intact — please try again shortly.',
            code: 'PAGESPEED_API_ERROR',
            errorCategory: 'timeout',
            stage: 'endpoint_deadline',
            correlationId,
          });
          return;
        }

        if (err instanceof PageSpeedApiError) {
          if (err.retryAfterSeconds) {
            res.setHeader('Retry-After', String(err.retryAfterSeconds));
          }
          res.status(err.status).json({
            error: err.message,
            code: err.code,
            errorCategory: err.errorCategory,
            quotaExceeded: err.quotaExceeded,
            consumerProject: err.consumerProject,
            keySource: err.keySource,
            retryAfter: err.retryAfter,
            retryAfterSeconds: err.retryAfterSeconds,
            upstreamStatus: err.upstreamStatus,
            durationMs: err.durationMs,
            attempts: err.attempts,
            timeoutMs: err.timeoutMs,
            stage: isDeadlineAbort ? 'endpoint_deadline' : err.stage || 'pagespeed',
            correlationId,
          });
          return;
        }
        const msg = err instanceof Error ? err.message : 'PageSpeed analysis failed.';
        res.status(500).json({ error: msg, correlationId });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 13. Google Analytics 4 Live OAuth Integration (/api/ga4/*)
  // ---------------------------------------------------------------------------
  app.post('/api/ga4/properties', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const gaToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gaToken) {
        res.status(401).json({ error: 'Google Analytics 4 OAuth access token is required.' });
        return;
      }
      const gaRes = await fetch('https://analyticsadmin.googleapis.com/v1beta/accountSummaries', {
        headers: { Authorization: `Bearer ${gaToken}` },
      });
      const data = await gaRes.json();
      if (!gaRes.ok) {
        res.status(gaRes.status).json({
          error: data?.error?.message || `Google Analytics Admin API error (${gaRes.status}).`,
        });
        return;
      }
      const properties: Array<{ propertyId: string; displayName: string; accountName: string }> = [];
      for (const acct of (data.accountSummaries || []) as Array<{
        displayName?: string;
        propertySummaries?: Array<{ property?: string; displayName?: string }>;
      }>) {
        for (const prop of acct.propertySummaries || []) {
          if (prop.property) {
            properties.push({
              propertyId: prop.property,
              displayName: prop.displayName || prop.property,
              accountName: acct.displayName || 'GA4 Account',
            });
          }
        }
      }
      res.json({ properties });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed loading GA4 properties.' });
    }
  });

  app.post('/api/ga4/report', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const gaToken = String(req.headers['x-google-access-token'] || '').trim();
      if (!gaToken) {
        res.status(401).json({ error: 'Connect Google Analytics 4 OAuth first.' });
        return;
      }
      const { websiteId, propertyId, days = 28 } = req.body as {
        websiteId?: string;
        propertyId?: string;
        days?: number;
      };
      if (!websiteId || !propertyId) {
        res.status(400).json({ error: 'websiteId and propertyId are required.' });
        return;
      }

      const normalizedProp = propertyId.startsWith('properties/') ? propertyId : `properties/${propertyId}`;
      const periodDays = Math.max(7, Math.min(90, Number(days) || 28));
      const endDate = isoDateDaysAgo(0);
      const startDate = isoDateDaysAgo(periodDays - 1);

      const runGaReport = async (body: Record<string, unknown>) => {
        const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/${normalizedProp}:runReport`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gaToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        const json = await r.json();
        if (!r.ok) {
          throw new Error(json?.error?.message || `GA4 Data API returned HTTP ${r.status}.`);
        }
        return (json.rows || []) as Array<{
          dimensionValues?: Array<{ value?: string }>;
          metricValues?: Array<{ value?: string }>;
        }>;
      };

      const dateRanges = [{ startDate, endDate }];
      const [summaryRows, sourceRows, landingRows, campaignRows, dailyRows] = await Promise.all([
        runGaReport({
          dateRanges,
          metrics: [
            { name: 'totalUsers' },
            { name: 'newUsers' },
            { name: 'sessions' },
            { name: 'conversions' },
            { name: 'purchaseRevenue' },
          ],
        }),
        runGaReport({
          dateRanges,
          dimensions: [{ name: 'sessionDefaultChannelGroup' }],
          metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'conversions' }],
          limit: 20,
        }),
        runGaReport({
          dateRanges,
          dimensions: [{ name: 'landingPagePlusQueryString' }],
          metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'conversions' }, { name: 'purchaseRevenue' }],
          limit: 25,
        }),
        runGaReport({
          dateRanges,
          dimensions: [{ name: 'sessionCampaignName' }, { name: 'sessionSourceMedium' }],
          metrics: [{ name: 'sessions' }, { name: 'conversions' }, { name: 'purchaseRevenue' }],
          limit: 25,
        }),
        runGaReport({
          dateRanges,
          dimensions: [{ name: 'date' }],
          metrics: [{ name: 'sessions' }, { name: 'conversions' }, { name: 'purchaseRevenue' }],
          orderBys: [{ dimension: { dimensionName: 'date' } }],
          limit: 90,
        }),
      ]);

      const numVal = (row: { metricValues?: Array<{ value?: string }> } | undefined, idx: number) =>
        Number(row?.metricValues?.[idx]?.value || 0);

      const s0 = summaryRows[0];
      const totalUsers = Math.trunc(numVal(s0, 0));
      const newUsers = Math.trunc(numVal(s0, 1));
      const returningUsers = Math.max(0, totalUsers - newUsers);
      const sessions = Math.trunc(numVal(s0, 2));
      const conversions = Math.trunc(numVal(s0, 3));
      const purchaseRevenue = Number(numVal(s0, 4).toFixed(2));
      const conversionRate = sessions > 0 ? Number(((conversions / sessions) * 100).toFixed(2)) : 0;

      const trafficSources = sourceRows.slice(0, 30).map((r) => ({
        channel: String(r.dimensionValues?.[0]?.value || 'Unassigned').slice(0, 80),
        sessions: Math.trunc(numVal(r, 0)),
        users: Math.trunc(numVal(r, 1)),
        conversions: Math.trunc(numVal(r, 2)),
      }));

      const sumChannel = (kw: string) =>
        trafficSources
          .filter((s) => s.channel.toLowerCase().includes(kw))
          .reduce((acc, s) => acc + s.sessions, 0);

      const organicSessions = sumChannel('organic');
      const directSessions = sumChannel('direct');
      const referralSessions = sumChannel('referral');
      const campaignSessions = campaignRows
        .filter((r) => {
          const c = (r.dimensionValues?.[0]?.value || '').toLowerCase();
          return c && c !== '(not set)' && c !== '(direct)' && c !== '(organic)';
        })
        .reduce((acc, r) => acc + Math.trunc(numVal(r, 0)), 0);

      const topLandingPages = landingRows.slice(0, 40).map((r) => ({
        page: String(r.dimensionValues?.[0]?.value || '/').slice(0, 300),
        sessions: Math.trunc(numVal(r, 0)),
        users: Math.trunc(numVal(r, 1)),
        conversions: Math.trunc(numVal(r, 2)),
        revenue: Number(numVal(r, 3).toFixed(2)),
      }));

      const campaignPerformance = campaignRows.slice(0, 40).map((r) => ({
        campaign: String(r.dimensionValues?.[0]?.value || '(not set)').slice(0, 120),
        sourceMedium: String(r.dimensionValues?.[1]?.value || '(direct) / (none)').slice(0, 120),
        sessions: Math.trunc(numVal(r, 0)),
        conversions: Math.trunc(numVal(r, 1)),
        revenue: Number(numVal(r, 2).toFixed(2)),
      }));

      const dailySeries = dailyRows.slice(0, 90).map((r) => {
        const rawDate = String(r.dimensionValues?.[0]?.value || '');
        const isoDate =
          rawDate.length === 8
            ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
            : rawDate;
        return {
          date: isoDate,
          sessions: Math.trunc(numVal(r, 0)),
          conversions: Math.trunc(numVal(r, 1)),
          revenue: Number(numVal(r, 2).toFixed(2)),
        };
      });

      const auth = req.firebaseAuth!;
      const snapId = makeDocId('ga4');
      const snapPayload = {
        ownerId: auth.uid,
        websiteId,
        propertyId: normalizedProp.slice(0, 128),
        dateRangeStart: startDate,
        dateRangeEnd: endDate,
        totalUsers,
        newUsers,
        returningUsers,
        sessions,
        organicSessions,
        directSessions,
        referralSessions,
        campaignSessions,
        conversions,
        conversionRate,
        purchaseRevenue,
        hasVerifiedRevenue: purchaseRevenue > 0,
        trafficSources,
        topLandingPages,
        campaignPerformance,
        dailySeries,
      };

      await fsCreateDoc(auth.idToken, 'analyticsSnapshots', snapId, snapPayload, ['createdAt']);
      await fsWriteSyncLog(auth, {
        websiteId,
        channel: 'ga4',
        action: `Sync GA4 report (${periodDays}d)`,
        status: 'success',
        detail: `${normalizedProp}: ${sessions} sessions, ${totalUsers} users, ${conversions} conversions.`,
      });

      res.json({ id: snapId, ...snapPayload });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Google Analytics 4 sync failed.',
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 14. AI SEO Recommendations Generator (/api/ai/recommendations)
  // ---------------------------------------------------------------------------
  app.post('/api/ai/recommendations', requireFirebaseAuth, aiLimiter, async (req, res) => {
    try {
      const { websiteId, domain, contextSummary } = req.body as {
        websiteId?: string;
        domain?: string;
        contextSummary?: string;
      };
      if (!websiteId || !domain) {
        res.status(400).json({ error: 'websiteId and domain are required.' });
        return;
      }

      const { response } = await generateGeminiContentWithFallback({
        operation: 'ai_recommendations',
        contents: `Analyze all available SEO telemetry for website ${String(domain).slice(0, 200)} and synthesize 6 to 8 prioritized, high-leverage SEO action items.

REAL WORKSPACE TELEMETRY:
${String(contextSummary || 'No prior audit data supplied; analyze core site fundamentals.').slice(0, 12000)}

Rules:
- Each recommendation must belong to category: "technical" | "on_page" | "keyword" | "content" | "internal_linking"
- Priority must be strictly: "Critical" | "High" | "Medium" | "Low"
- Clearly ground sourceBasis in the metrics actually supplied above (e.g. "Site Crawl Audit", "GSC Performance", "PageSpeed CWV", "GA4 Performance", "Keyword Research").
- Provide crystal-clear, actionable steps specifying exact affected URLs/paths where known.`,
          config: {
            systemInstruction:
              'You are a Principal SEO Growth Architect. Convert verified crawl, Search Console, GA4, and PageSpeed signals into concrete engineering and content action items without hallucinating unseen numbers.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                recommendations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      category: { type: Type.STRING },
                      priority: { type: Type.STRING },
                      affectedPage: { type: Type.STRING },
                      whatIsWrong: { type: Type.STRING },
                      whyItMatters: { type: Type.STRING },
                      howToFix: { type: Type.STRING },
                      expectedBenefit: { type: Type.STRING },
                      sourceBasis: { type: Type.STRING },
                    },
                    required: [
                      'category',
                      'priority',
                      'affectedPage',
                      'whatIsWrong',
                      'whyItMatters',
                      'howToFix',
                      'expectedBenefit',
                      'sourceBasis',
                    ],
                  },
                },
              },
              required: ['recommendations'],
            },
          },
      });

      const parsed = JSON.parse(response.text || '{}');
      const allowedCats = new Set(['technical', 'on_page', 'keyword', 'content', 'internal_linking']);
      const allowedPri = new Set(['Critical', 'High', 'Medium', 'Low']);

      const rawList = Array.isArray(parsed.recommendations) ? parsed.recommendations.slice(0, 10) : [];
      const auth = req.firebaseAuth!;
      const createdIds: string[] = [];

      for (const item of rawList) {
        const recId = makeDocId('rec');
        const category = allowedCats.has(String(item.category)) ? String(item.category) : 'on_page';
        const priority = allowedPri.has(String(item.priority)) ? String(item.priority) : 'High';
        await fsCreateDoc(
          auth.idToken,
          'seoRecommendations',
          recId,
          {
            ownerId: auth.uid,
            websiteId,
            category,
            priority,
            status: 'open',
            affectedPage: String(item.affectedPage || domain).slice(0, 480) || domain,
            whatIsWrong: String(item.whatIsWrong || 'SEO optimization opportunity identified').slice(0, 950),
            whyItMatters: String(item.whyItMatters || 'Improves organic search visibility and relevance.').slice(0, 950),
            howToFix: String(item.howToFix || 'Review affected page and apply updated metadata or structure.').slice(0, 1900),
            expectedBenefit: String(item.expectedBenefit || 'Higher organic click-through and crawl efficiency.').slice(0, 950),
            sourceBasis: String(item.sourceBasis || 'Workspace Telemetry').slice(0, 480),
          },
          ['createdAt', 'updatedAt']
        );
        createdIds.push(recId);
      }

      await fsWriteSyncLog(auth, {
        websiteId,
        channel: 'recommendations',
        action: `Generated ${createdIds.length} AI SEO action(s)`,
        status: 'success',
        detail: `Synthesized prioritized recommendations for ${domain} across technical, on-page, and keyword signals.`,
      });

      res.json({ createdCount: createdIds.length, createdIds });
    } catch (err) {
      const { status, message, retryAfterSeconds, attemptsSummary } = extractGeminiError(err);
      if (retryAfterSeconds) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      res.status(status).json({
        error: message,
        ...(attemptsSummary ? { modelAttempts: attemptsSummary } : {}),
      });
    }
  });

  registerArticleWriterRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.articleDeps?.geminiClient,
      fsGetDoc: appOptions.articleDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.articleDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.articleDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.articleDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsDeleteDoc: appOptions.articleDeps?.fsDeleteDoc ?? wpFsDeleteDoc,
      fsQueryByOwnerPaginated: appOptions.articleDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      endpointDeadlineMs: appOptions.articleDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  registerContentCalendarRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.calendarDeps?.geminiClient,
      fsGetDoc: appOptions.calendarDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.calendarDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.calendarDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.calendarDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsDeleteDoc: appOptions.calendarDeps?.fsDeleteDoc ?? wpFsDeleteDoc,
      fsQueryByOwnerPaginated: appOptions.calendarDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      endpointDeadlineMs: appOptions.calendarDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  registerContentManagementRoutes(app, {
    requireFirebaseAuth,
    deps: {
      fsGetDoc: appOptions.contentManagementDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.contentManagementDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.contentManagementDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.contentManagementDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsDeleteDoc: appOptions.contentManagementDeps?.fsDeleteDoc ?? wpFsDeleteDoc,
      fsQueryByOwnerPaginated:
        appOptions.contentManagementDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      wpLivePublishingEnabled:
        appOptions.contentManagementDeps?.wpLivePublishingEnabled ?? wpLivePublishingEnabled,
    },
  });

  registerCopilotRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.copilotDeps?.geminiClient,
      fsGetDoc: appOptions.copilotDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.copilotDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.copilotDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.copilotDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsDeleteDoc: appOptions.copilotDeps?.fsDeleteDoc ?? wpFsDeleteDoc,
      fsQueryByOwnerPaginated:
        appOptions.copilotDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      endpointDeadlineMs: appOptions.copilotDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  registerSearchConsoleRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      fetchFn: appOptions.searchConsoleDeps?.fetchFn,
      fsGetDoc: appOptions.searchConsoleDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.searchConsoleDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.searchConsoleDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.searchConsoleDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsQueryByOwnerPaginated:
        appOptions.searchConsoleDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      fsWriteSyncLog: appOptions.searchConsoleDeps?.fsWriteSyncLog ?? wpFsWriteSyncLog,
      syncCooldownMs: appOptions.searchConsoleDeps?.syncCooldownMs,
      endpointDeadlineMs:
        appOptions.searchConsoleDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
      perRequestTimeoutMs: appOptions.searchConsoleDeps?.perRequestTimeoutMs,
      maxRetryAttempts: appOptions.searchConsoleDeps?.maxRetryAttempts,
    },
  });

  registerContentRefreshRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.contentRefreshDeps?.geminiClient,
      fsGetDoc: appOptions.contentRefreshDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.contentRefreshDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.contentRefreshDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.contentRefreshDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsQueryByOwnerPaginated:
        appOptions.contentRefreshDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      wpLivePublishingEnabled:
        appOptions.contentRefreshDeps?.wpLivePublishingEnabled ?? wpLivePublishingEnabled,
      endpointDeadlineMs:
        appOptions.contentRefreshDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  registerInternalLinkingRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.internalLinkingDeps?.geminiClient,
      fsGetDoc: appOptions.internalLinkingDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.internalLinkingDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.internalLinkingDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.internalLinkingDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsQueryByOwnerPaginated:
        appOptions.internalLinkingDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      extractSiteLinkGraphFn: appOptions.internalLinkingDeps?.extractSiteLinkGraphFn,
      validatePublicHttpUrlFn: appOptions.internalLinkingDeps?.validatePublicHttpUrlFn,
      wpLivePublishingEnabled:
        appOptions.internalLinkingDeps?.wpLivePublishingEnabled ?? wpLivePublishingEnabled,
      endpointDeadlineMs:
        appOptions.internalLinkingDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  registerContentGapRoutes(app, {
    requireFirebaseAuth,
    aiLimiter,
    deps: {
      geminiClient: appOptions.contentGapDeps?.geminiClient,
      fsGetDoc: appOptions.contentGapDeps?.fsGetDoc ?? wpFsGetDoc,
      fsGetDocWithMeta: appOptions.contentGapDeps?.fsGetDocWithMeta ?? wpFsGetDocWithMeta,
      fsCreateDoc: appOptions.contentGapDeps?.fsCreateDoc ?? wpFsCreateDoc,
      fsUpdateDoc: appOptions.contentGapDeps?.fsUpdateDoc ?? wpFsUpdateDoc,
      fsDeleteDoc: appOptions.contentGapDeps?.fsDeleteDoc ?? fsDeleteDoc,
      fsQueryByOwnerPaginated:
        appOptions.contentGapDeps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated,
      inspectPageRawFn: appOptions.contentGapDeps?.inspectPageRawFn,
      validatePublicHttpUrlFn: appOptions.contentGapDeps?.validatePublicHttpUrlFn,
      endpointDeadlineMs:
        appOptions.contentGapDeps?.endpointDeadlineMs ?? optimizeEndpointDeadlineMs,
    },
  });

  return app;
}

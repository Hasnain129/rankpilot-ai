import {
  analyzeArticleSeo,
  buildWordPressDraftPreview,
  exportArticleCleanHtmlFragment,
  exportArticleFullHtmlDocument,
  exportArticleMarkdown,
  extractContentMetrics,
  markdownToSafeHtml,
  sanitizeArticleHtml,
  sanitizeUrl,
  slugifyText,
} from './articleWriter';
import type {
  AnalyticsSnapshot,
  ArticleSeoAnalysis,
  ContentDecayThresholds,
  ContentRefreshCandidate,
  ContentRefreshDataQuality,
  ContentRefreshDecaySignal,
  ContentRefreshEffortLevel,
  ContentRefreshOriginalSnapshot,
  ContentRefreshPostMetricsWindow,
  ContentRefreshPriorityBreakdown,
  ContentRefreshPriorityTier,
  ContentRefreshProposedDraft,
  ContentRefreshSectionSuggestion,
  ContentRefreshStatus,
  ContentRefreshTask,
  GscHistoricalSnapshot,
  GscPagePerformanceRow,
  GscSnapshot,
  KeywordProject,
  SeoArticle,
  SeoAudit,
  SiteCrawl,
  TrackedKeyword,
  Website,
  WpEntity,
} from '../types';

export const DEFAULT_CONTENT_DECAY_THRESHOLDS: ContentDecayThresholds = {
  minPrevClicksForDrop: 15,
  clickDropPct: 25,
  minPrevImpressionsForDrop: 250,
  impressionDropPct: 25,
  positionDropDelta: 2.0,
  minImpressionsForCtrGap: 300,
  maxCtrPctForGap: 2.0,
  staleAgeDays: 180,
  minPostRefreshDays: 14,
};

export const CONTENT_REFRESH_STATUS_META: Record<
  ContentRefreshStatus,
  { label: string; tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'; description: string }
> = {
  identified: {
    label: 'Identified',
    tone: 'warning',
    description: 'Flagged by deterministic decay/opportunity signals; awaiting editorial planning.',
  },
  planned: {
    label: 'Planned',
    tone: 'info',
    description: 'Queued for content refresh analysis and editing.',
  },
  in_progress: {
    label: 'In Progress',
    tone: 'info',
    description: 'AI refresh suggestions or human draft edits are actively underway.',
  },
  ready_for_review: {
    label: 'Ready for Review',
    tone: 'warning',
    description: 'Proposed refresh draft is ready for human comparison and approval.',
  },
  approved: {
    label: 'Approved',
    tone: 'success',
    description: 'Explicitly approved by a human reviewer; ready to export or apply manually.',
  },
  completed: {
    label: 'Completed',
    tone: 'success',
    description: 'Refresh finalized and marked live/completed for post-refresh GSC monitoring.',
  },
  dismissed: {
    label: 'Dismissed',
    tone: 'neutral',
    description: 'Dismissed from active refresh queue while keeping task history intact.',
  },
};

export const VALID_CONTENT_REFRESH_STATUSES = new Set<ContentRefreshStatus>(
  Object.keys(CONTENT_REFRESH_STATUS_META) as ContentRefreshStatus[]
);

export function normalizeContentDecayThresholds(
  raw?: Partial<ContentDecayThresholds> | null
): ContentDecayThresholds {
  const num = (val: unknown, fallback: number, min: number, max: number) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    minPrevClicksForDrop: Math.round(
      num(raw?.minPrevClicksForDrop, DEFAULT_CONTENT_DECAY_THRESHOLDS.minPrevClicksForDrop, 1, 10000)
    ),
    clickDropPct: Math.round(
      num(raw?.clickDropPct, DEFAULT_CONTENT_DECAY_THRESHOLDS.clickDropPct, 5, 95)
    ),
    minPrevImpressionsForDrop: Math.round(
      num(raw?.minPrevImpressionsForDrop, DEFAULT_CONTENT_DECAY_THRESHOLDS.minPrevImpressionsForDrop, 20, 100000)
    ),
    impressionDropPct: Math.round(
      num(raw?.impressionDropPct, DEFAULT_CONTENT_DECAY_THRESHOLDS.impressionDropPct, 5, 95)
    ),
    positionDropDelta: Number(
      num(raw?.positionDropDelta, DEFAULT_CONTENT_DECAY_THRESHOLDS.positionDropDelta, 0.5, 50).toFixed(1)
    ),
    minImpressionsForCtrGap: Math.round(
      num(raw?.minImpressionsForCtrGap, DEFAULT_CONTENT_DECAY_THRESHOLDS.minImpressionsForCtrGap, 20, 100000)
    ),
    maxCtrPctForGap: Number(
      num(raw?.maxCtrPctForGap, DEFAULT_CONTENT_DECAY_THRESHOLDS.maxCtrPctForGap, 0.1, 20).toFixed(2)
    ),
    staleAgeDays: Math.round(
      num(raw?.staleAgeDays, DEFAULT_CONTENT_DECAY_THRESHOLDS.staleAgeDays, 30, 1825)
    ),
    minPostRefreshDays: Math.round(
      num(raw?.minPostRefreshDays, DEFAULT_CONTENT_DECAY_THRESHOLDS.minPostRefreshDays, 7, 90)
    ),
  };
}

export function getRefreshTimestampMs(val: unknown): number {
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

export function sanitizeRefreshSingleLine(raw: unknown, maxLen = 280): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function stripContentRefreshPromptInjection(raw: unknown, maxLen = 6000): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(
      /(ignore\s+(all\s+)?(previous|above|prior)\s+instructions?|you\s+are\s+now|system\s*prompt|<\s*\/?\s*(system|assistant|tool|untrusted_page_content)\s*>)/gi,
      '[filtered-content]'
    )
    .trim()
    .slice(0, maxLen);
}

export function normalizeComparableUrl(rawUrl: string | null | undefined, websiteUrl?: string): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const base = websiteUrl && /^https?:\/\//i.test(websiteUrl) ? websiteUrl : undefined;
    const u = base && s.startsWith('/') ? new URL(s, base) : new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    const cleanPath = u.pathname === '/' ? '/' : u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${host}${cleanPath}${u.search}`.slice(0, 500);
  } catch {
    return '';
  }
}

export function extractComparablePath(rawUrl: string | null | undefined): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('/')) {
    const clean = s.split('?')[0].replace(/\/+$/, '');
    return clean || '/';
  }
  try {
    const u = new URL(s);
    const clean = u.pathname.replace(/\/+$/, '');
    return clean || '/';
  } catch {
    return '';
  }
}

export function buildCandidateKey(websiteId: string, targetUrl: string): string {
  const norm = normalizeComparableUrl(targetUrl) || targetUrl.trim().toLowerCase();
  return `${websiteId}:${norm}`;
}

export function computeRefreshContentHash(input: {
  title: string;
  seoTitle: string;
  metaDescription: string;
  slug: string;
  contentMarkdown: string;
}): string {
  const canonical = [
    String(input.title || '').trim(),
    String(input.seoTitle || '').trim(),
    String(input.metaDescription || '').trim(),
    String(input.slug || '').trim().toLowerCase(),
    String(input.contentMarkdown || '').replace(/\r\n/g, '\n').trim(),
  ].join('\n---\n');

  // Dual deterministic 32-bit FNV-1a hashes formatted as 16-char hex (runtime-agnostic)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i += 1) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function isUrlAuthorizedForWorkspace(
  rawUrl: string,
  allowedOrigins: Set<string>,
  allowedUrls?: Set<string>
): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  const safe = sanitizeUrl(trimmed);
  if (!safe) return false;
  if (safe.startsWith('/') && !safe.startsWith('//')) {
    return true;
  }
  if (allowedUrls && allowedUrls.has(normalizeComparableUrl(safe))) {
    return true;
  }
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    return allowedOrigins.has(host) || allowedOrigins.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

export function stripUnverifiedUrlsFromMarkdown(
  markdown: string,
  allowedOrigins: Set<string>,
  allowedUrls: Set<string>
): { cleanedMarkdown: string; strippedUrls: string[] } {
  const strippedUrls: string[] = [];
  const cleanedMarkdown = String(markdown || '').replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (full, anchor: string, href: string) => {
      if (isUrlAuthorizedForWorkspace(href, allowedOrigins, allowedUrls)) {
        const safe = sanitizeUrl(href);
        if (safe) return `[${anchor}](${safe})`;
      }
      strippedUrls.push(href);
      return anchor;
    }
  );
  return { cleanedMarkdown, strippedUrls };
}

export function scoreContentRefreshDraft(params: {
  title: string;
  seoTitle: string;
  metaDescription: string;
  slug: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  contentMarkdown: string;
  websiteUrl?: string;
  targetWordCount?: number;
}): { analysis: ArticleSeoAnalysis; wordCount: number; contentHtml: string; headings: string[] } {
  const metrics = extractContentMetrics(params.contentMarkdown, params.websiteUrl);
  const analysis = analyzeArticleSeo({
    title: params.title,
    content: params.contentMarkdown,
    configuration: {
      primaryKeyword: params.primaryKeyword,
      secondaryKeywords: params.secondaryKeywords,
      targetWordCount: Math.max(300, params.targetWordCount || Math.max(800, metrics.wordCount || 1200)),
    },
    seoMetadata: {
      seoTitle: params.seoTitle,
      metaDescription: params.metaDescription,
      slug: params.slug || slugifyText(params.title),
      focusKeyword: params.primaryKeyword,
      relatedKeywords: params.secondaryKeywords,
    },
    outline: null,
    websiteUrl: params.websiteUrl,
  });

  const contentHtml = sanitizeArticleHtml(markdownToSafeHtml(params.contentMarkdown));
  const headings = metrics.headings.map((h) => `${'H' + h.level}: ${h.text}`).slice(0, 40);
  return {
    analysis,
    wordCount: metrics.wordCount,
    contentHtml,
    headings,
  };
}

function deriveEffortLevel(params: {
  wordCount: number | null;
  signals: ContentRefreshDecaySignal[];
  auditScore: number | null;
}): ContentRefreshEffortLevel {
  const hasQualityGap = params.signals.some((s) => s.type === 'onpage_quality_gap');
  const hasFormerWinner = params.signals.some((s) => s.type === 'former_winner_loss');
  const isThin = params.wordCount !== null && params.wordCount > 0 && params.wordCount < 550;
  if (
    params.signals.length >= 4 ||
    (hasFormerWinner && hasQualityGap) ||
    isThin ||
    (params.auditScore !== null && params.auditScore < 55)
  ) {
    return 'High';
  }
  if (
    params.signals.length <= 1 &&
    params.signals[0]?.type === 'ctr_underperformance'
  ) {
    return 'Low';
  }
  return 'Medium';
}

export function computeContentRefreshPriority(params: {
  currentClicks: number | null;
  prevClicks: number | null;
  clickDeltaPct: number | null;
  currentImpressions: number | null;
  prevImpressions: number | null;
  impressionDeltaPct: number | null;
  currentPosition: number | null;
  prevPosition: number | null;
  positionDelta: number | null;
  ga4Sessions: number | null;
  ga4Conversions: number | null;
  auditScore: number | null;
  wordCount: number | null;
  ageDays: number | null;
  signals: ContentRefreshDecaySignal[];
  thresholds: ContentDecayThresholds;
}): ContentRefreshPriorityBreakdown {
  // 1. Traffic decline score (0-35)
  let trafficDeclineScore = 0;
  if (params.clickDeltaPct !== null && params.clickDeltaPct < 0) {
    trafficDeclineScore += Math.min(22, Math.round(Math.abs(params.clickDeltaPct) * 0.35));
  }
  if (params.impressionDeltaPct !== null && params.impressionDeltaPct < 0) {
    trafficDeclineScore += Math.min(8, Math.round(Math.abs(params.impressionDeltaPct) * 0.14));
  }
  if (params.positionDelta !== null && params.positionDelta < 0) {
    trafficDeclineScore += Math.min(10, Math.round(Math.abs(params.positionDelta) * 1.6));
  }
  trafficDeclineScore = Math.min(35, trafficDeclineScore);

  // 2. Impression & CTR upside score (0-20)
  let impressionUpsideScore = 0;
  const imp = params.currentImpressions ?? 0;
  if (imp >= 5000) impressionUpsideScore += 14;
  else if (imp >= 1500) impressionUpsideScore += 11;
  else if (imp >= 500) impressionUpsideScore += 8;
  else if (imp >= 150) impressionUpsideScore += 4;
  if (params.signals.some((s) => s.type === 'ctr_underperformance' || s.type === 'low_engagement_high_impression')) {
    impressionUpsideScore += 6;
  }
  impressionUpsideScore = Math.min(20, impressionUpsideScore);

  // 3. Page strategic importance (0-20)
  let pageImportanceScore = 0;
  const baselineClicks = Math.max(params.currentClicks ?? 0, params.prevClicks ?? 0);
  if (baselineClicks >= 150) pageImportanceScore += 10;
  else if (baselineClicks >= 40) pageImportanceScore += 7;
  else if (baselineClicks >= 10) pageImportanceScore += 4;

  const bestPos =
    params.prevPosition && params.prevPosition > 0
      ? params.prevPosition
      : params.currentPosition && params.currentPosition > 0
      ? params.currentPosition
      : null;
  if (bestPos !== null) {
    if (bestPos <= 5) pageImportanceScore += 7;
    else if (bestPos <= 12) pageImportanceScore += 5;
    else if (bestPos <= 20) pageImportanceScore += 3;
  }
  if ((params.ga4Conversions ?? 0) > 0 || (params.ga4Sessions ?? 0) >= 100) {
    pageImportanceScore += 3;
  }
  pageImportanceScore = Math.min(20, pageImportanceScore);

  // 4. Content quality gap score (0-15)
  let contentQualityScore = 0;
  if (params.auditScore !== null) {
    if (params.auditScore < 55) contentQualityScore += 12;
    else if (params.auditScore < 75) contentQualityScore += 8;
    else if (params.auditScore < 85) contentQualityScore += 3;
  }
  if (params.wordCount !== null && params.wordCount > 0 && params.wordCount < 500) {
    contentQualityScore += 4;
  }
  if (params.signals.some((s) => s.type === 'keyword_gap_opportunity')) {
    contentQualityScore += 3;
  }
  contentQualityScore = Math.min(15, contentQualityScore);

  // 5. Verified freshness risk (0-10) — ONLY scored if verified timestamp exists
  let freshnessRiskScore = 0;
  if (params.ageDays !== null && params.ageDays >= params.thresholds.staleAgeDays) {
    freshnessRiskScore = params.ageDays >= params.thresholds.staleAgeDays * 2 ? 10 : 6;
  }

  const totalScore = Math.max(
    0,
    Math.min(
      100,
      trafficDeclineScore +
        impressionUpsideScore +
        pageImportanceScore +
        contentQualityScore +
        freshnessRiskScore
    )
  );

  const priorityTier: ContentRefreshPriorityTier =
    totalScore >= 72 ? 'Critical' : totalScore >= 50 ? 'High' : totalScore >= 28 ? 'Medium' : 'Low';
  const effortLevel = deriveEffortLevel({
    wordCount: params.wordCount,
    signals: params.signals,
    auditScore: params.auditScore,
  });

  const factorParts: string[] = [];
  if (trafficDeclineScore > 0) factorParts.push(`Traffic/rank decline (${trafficDeclineScore}/35)`);
  if (impressionUpsideScore > 0) factorParts.push(`Impression & CTR upside (${impressionUpsideScore}/20)`);
  if (pageImportanceScore > 0) factorParts.push(`Page importance (${pageImportanceScore}/20)`);
  if (contentQualityScore > 0) factorParts.push(`On-page quality gap (${contentQualityScore}/15)`);
  if (freshnessRiskScore > 0) factorParts.push(`Verified age (${freshnessRiskScore}/10)`);

  return {
    totalScore,
    priorityTier,
    effortLevel,
    trafficDeclineScore,
    impressionUpsideScore,
    pageImportanceScore,
    contentQualityScore,
    freshnessRiskScore,
    rationale: factorParts.length
      ? `${factorParts.join(' · ')}. Estimated effort: ${effortLevel}.`
      : 'Low signal strength based on currently available telemetry.',
    methodologyNote:
      'Deterministic 0–100 priority score computed strictly from observed GSC, GA4, Audit, Crawl, and WordPress metadata. Correlation does not prove content decay—seasonality, search demand shifts, or SERP changes may also contribute.',
  };
}

function resolveCtrFromRow(row: Pick<GscPagePerformanceRow, 'clicks' | 'impressions' | 'ctr'>): number {
  if (row.impressions > 0) {
    return Number(((row.clicks / row.impressions) * 100).toFixed(2));
  }
  const raw = Number(row.ctr) || 0;
  return raw > 0 && raw <= 1 ? Number((raw * 100).toFixed(2)) : Number(raw.toFixed(2));
}

export function detectContentRefreshCandidates(params: {
  websites: Website[];
  gscHistoricalSnapshots: GscHistoricalSnapshot[];
  gscSnapshots?: GscSnapshot[];
  ga4Snapshots?: AnalyticsSnapshot[];
  seoAudits?: SeoAudit[];
  siteCrawls?: SiteCrawl[];
  wpEntities?: WpEntity[];
  articles?: SeoArticle[];
  keywordProjects?: KeywordProject[];
  trackedKeywords?: TrackedKeyword[];
  existingTasks?: ContentRefreshTask[];
  thresholds?: Partial<ContentDecayThresholds> | null;
  websiteIdFilter?: string | null;
  nowIso?: string;
}): {
  candidates: ContentRefreshCandidate[];
  thresholds: ContentDecayThresholds;
  globalNotices: string[];
} {
  const thresholds = normalizeContentDecayThresholds(params.thresholds);
  const nowMs = params.nowIso ? Date.parse(params.nowIso) || Date.now() : Date.now();
  const scopedWebsites =
    params.websiteIdFilter && params.websiteIdFilter !== 'all'
      ? params.websites.filter((w) => w.id === params.websiteIdFilter)
      : params.websites;

  const existingTaskByKey = new Map<string, ContentRefreshTask>();
  for (const task of params.existingTasks || []) {
    if (!existingTaskByKey.has(task.candidateKey)) {
      existingTaskByKey.set(task.candidateKey, task);
    }
  }

  const candidates: ContentRefreshCandidate[] = [];
  const globalNotices: string[] = [];

  for (const site of scopedWebsites) {
    const siteHistSnaps = (params.gscHistoricalSnapshots || [])
      .filter((s) => s.websiteId === site.id)
      .sort(
        (a, b) =>
          getRefreshTimestampMs(b.syncedAt || b.createdAt) -
          getRefreshTimestampMs(a.syncedAt || a.createdAt)
      );
    const latestHistGsc = siteHistSnaps[0] || null;
    const latestLegacyGsc =
      !latestHistGsc
        ? (params.gscSnapshots || [])
            .filter((s) => s.websiteId === site.id)
            .sort(
              (a, b) => getRefreshTimestampMs(b.createdAt) - getRefreshTimestampMs(a.createdAt)
            )[0] || null
        : null;

    const latestGa4 =
      (params.ga4Snapshots || [])
        .filter((g) => g.websiteId === site.id)
        .sort((a, b) => getRefreshTimestampMs(b.createdAt) - getRefreshTimestampMs(a.createdAt))[0] ||
      null;

    const latestCrawl =
      (params.siteCrawls || [])
        .filter((c) => c.websiteId === site.id)
        .sort((a, b) => getRefreshTimestampMs(b.createdAt) - getRefreshTimestampMs(a.createdAt))[0] ||
      null;

    const siteAudits = (params.seoAudits || [])
      .filter((a) => a.websiteId === site.id)
      .sort((a, b) => getRefreshTimestampMs(b.createdAt) - getRefreshTimestampMs(a.createdAt));

    const siteWpEntities = (params.wpEntities || []).filter((e) => e.websiteId === site.id);
    const siteArticles = (params.articles || []).filter((a) => a.websiteId === site.id);
    const siteKwProjects = (params.keywordProjects || []).filter((k) => k.websiteId === site.id);
    const siteTrackedKws = (params.trackedKeywords || []).filter((t) => t.websiteId === site.id);

    // Map GA4 landing pages by normalized path
    const ga4ByPath = new Map<string, { sessions: number; conversions: number }>();
    if (latestGa4) {
      for (const lp of latestGa4.topLandingPages || []) {
        const p = extractComparablePath(lp.page);
        if (p) {
          ga4ByPath.set(p, { sessions: lp.sessions, conversions: lp.conversions });
        }
      }
    }

    // Build unified page inventory map keyed by normalized URL
    type PageBucket = {
      targetUrl: string;
      title: string;
      primaryKeyword: string;
      secondaryKeywords: string[];
      sourceType: ContentRefreshCandidate['sourceType'];
      sourceEntityId: string | null;
      linkedArticleId: string | null;
      lastPublishedOrUpdatedAt: string | null;
      gscPage?: GscPagePerformanceRow;
      legacyGscPage?: { page: string; clicks: number; impressions: number; ctr: number; position: number };
      audit?: SeoAudit;
      crawlPage?: SiteCrawl['pages'][number];
      wpEntity?: WpEntity;
      article?: SeoArticle;
    };

    const pageMap = new Map<string, PageBucket>();
    const ensureBucket = (
      rawUrl: string,
      fallbackSourceType: ContentRefreshCandidate['sourceType']
    ): PageBucket | null => {
      const norm = normalizeComparableUrl(rawUrl, site.url);
      if (!norm) return null;
      const existing = pageMap.get(norm);
      if (existing) return existing;
      const created: PageBucket = {
        targetUrl: norm,
        title: '',
        primaryKeyword: '',
        secondaryKeywords: [],
        sourceType: fallbackSourceType,
        sourceEntityId: null,
        linkedArticleId: null,
        lastPublishedOrUpdatedAt: null,
      };
      pageMap.set(norm, created);
      return created;
    };

    if (latestHistGsc) {
      for (const p of latestHistGsc.topPages || []) {
        const b = ensureBucket(p.page, 'gsc');
        if (!b) continue;
        b.gscPage = p;
        if (!b.primaryKeyword && p.topQueries?.[0]?.query) {
          b.primaryKeyword = p.topQueries[0].query;
        }
        for (const tq of p.topQueries || []) {
          if (tq.query && !b.secondaryKeywords.includes(tq.query) && tq.query !== b.primaryKeyword) {
            b.secondaryKeywords.push(tq.query);
          }
        }
      }
    } else if (latestLegacyGsc) {
      for (const p of latestLegacyGsc.topPages || []) {
        const b = ensureBucket(p.page, 'gsc');
        if (!b) continue;
        b.legacyGscPage = p;
      }
    }

    for (const wp of siteWpEntities) {
      const b = ensureBucket(wp.url, 'wordpress');
      if (!b) continue;
      b.wpEntity = wp;
      if (b.sourceType === 'gsc') b.sourceType = 'wordpress';
      b.sourceEntityId = wp.id;
      if (wp.title && !b.title) b.title = wp.title;
      if (wp.focusKeyword && !b.primaryKeyword) b.primaryKeyword = wp.focusKeyword;
      const realDate =
        (typeof wp.updatedAt === 'string' && wp.updatedAt) ||
        (typeof wp.createdAt === 'string' && wp.createdAt) ||
        null;
      if (realDate && getRefreshTimestampMs(realDate) > 0) {
        b.lastPublishedOrUpdatedAt = realDate;
      }
    }

    for (const cp of latestCrawl?.pages || []) {
      const b = ensureBucket(cp.url, 'crawl');
      if (!b) continue;
      b.crawlPage = cp;
      if (!b.title && (cp.title || cp.h1)) b.title = cp.title || cp.h1;
      if (!b.sourceEntityId && latestCrawl) {
        b.sourceEntityId = latestCrawl.id;
      }
    }

    for (const au of siteAudits) {
      const b = ensureBucket(au.url, 'audit');
      if (!b) continue;
      if (!b.audit) {
        b.audit = au;
        if (!b.title && au.title) b.title = au.title;
        if (!b.sourceEntityId) b.sourceEntityId = au.id;
      }
    }

    for (const art of siteArticles) {
      if (art.editorialStatus === 'Archived') continue;
      const slug = art.seoMetadata?.slug || slugifyText(art.title);
      const baseOrigin = site.url.replace(/\/+$/, '');
      const candidateUrl = `${baseOrigin}/${slug}`;
      const b = ensureBucket(candidateUrl, 'article');
      if (!b) continue;
      b.article = art;
      b.linkedArticleId = art.id;
      if (!b.title) b.title = art.title;
      if (!b.primaryKeyword) b.primaryKeyword = art.primaryKeyword;
      for (const sk of art.secondaryKeywords || []) {
        if (!b.secondaryKeywords.includes(sk) && sk !== b.primaryKeyword) {
          b.secondaryKeywords.push(sk);
        }
      }
      const artPubAt = art.publishingPlan?.manualPublishedAt || art.publishingPlan?.scheduledAt || null;
      if (!b.lastPublishedOrUpdatedAt && artPubAt) {
        b.lastPublishedOrUpdatedAt = artPubAt;
      }
    }

    if (pageMap.size === 0) {
      globalNotices.push(
        `${site.domain}: No synced GSC pages, crawled pages, audits, WordPress items, or saved articles found yet.`
      );
      continue;
    }

    if (!latestHistGsc && !latestLegacyGsc) {
      globalNotices.push(
        `${site.name} (${site.domain}): No Google Search Console snapshot synced yet; decay detection uses audit, crawl, or catalog signals only.`
      );
    }

    // Tracked keywords / keyword opportunities matching site
    const kwOpps = siteKwProjects.flatMap((kp) => kp.opportunities || []);

    for (const bucket of pageMap.values()) {
      const signals: ContentRefreshDecaySignal[] = [];
      const limitations: string[] = [];

      const gscRow = bucket.gscPage;
      const legRow = bucket.legacyGscPage;

      let currentClicks: number | null = null;
      let prevClicks: number | null = null;
      let clickDeltaPct: number | null = null;
      let currentImpressions: number | null = null;
      let prevImpressions: number | null = null;
      let impressionDeltaPct: number | null = null;
      let currentPosition: number | null = null;
      let prevPosition: number | null = null;
      let positionDelta: number | null = null;
      let currentCtr: number | null = null;
      let prevCtr: number | null = null;
      let comparisonPeriod = 'No GSC baseline available';

      if (gscRow && latestHistGsc) {
        currentClicks = gscRow.clicks;
        prevClicks = gscRow.prevClicks;
        currentImpressions = gscRow.impressions;
        prevImpressions = gscRow.prevImpressions;
        currentPosition = gscRow.position > 0 ? gscRow.position : null;
        prevPosition = gscRow.prevPosition && gscRow.prevPosition > 0 ? gscRow.prevPosition : null;
        currentCtr = resolveCtrFromRow(gscRow);
        prevCtr = gscRow.prevCtr;
        positionDelta = gscRow.positionDelta;
        comparisonPeriod =
          latestHistGsc.prevRangeStart && latestHistGsc.prevRangeEnd
            ? `${latestHistGsc.dateRangeStart}..${latestHistGsc.dateRangeEnd} vs ${latestHistGsc.prevRangeStart}..${latestHistGsc.prevRangeEnd}`
            : `${latestHistGsc.dateRangeStart}..${latestHistGsc.dateRangeEnd}`;

        if (prevClicks !== null && prevClicks > 0) {
          clickDeltaPct = Number((((currentClicks - prevClicks) / prevClicks) * 100).toFixed(1));
        }
        if (prevImpressions !== null && prevImpressions > 0) {
          impressionDeltaPct = Number(
            (((currentImpressions - prevImpressions) / prevImpressions) * 100).toFixed(1)
          );
        }

        // Click decline
        if (
          prevClicks !== null &&
          prevClicks >= thresholds.minPrevClicksForDrop &&
          clickDeltaPct !== null &&
          clickDeltaPct <= -thresholds.clickDropPct
        ) {
          signals.push({
            type: 'click_decline',
            label: `Clicks dropped ${Math.abs(clickDeltaPct).toFixed(1)}%`,
            severity: clickDeltaPct <= -45 ? 'Critical' : 'High',
            metricObserved: `${currentClicks} clicks vs ${prevClicks} prior (${clickDeltaPct.toFixed(1)}%)`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }

        // Impression decline
        if (
          prevImpressions !== null &&
          prevImpressions >= thresholds.minPrevImpressionsForDrop &&
          impressionDeltaPct !== null &&
          impressionDeltaPct <= -thresholds.impressionDropPct
        ) {
          signals.push({
            type: 'impression_decline',
            label: `Impressions dropped ${Math.abs(impressionDeltaPct).toFixed(1)}%`,
            severity: impressionDeltaPct <= -45 ? 'High' : 'Medium',
            metricObserved: `${currentImpressions.toLocaleString()} impr vs ${prevImpressions.toLocaleString()} prior`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }

        // Position decline
        if (
          positionDelta !== null &&
          positionDelta <= -thresholds.positionDropDelta &&
          (currentImpressions >= 50 || (prevImpressions ?? 0) >= 50)
        ) {
          signals.push({
            type: 'position_decline',
            label: `Average position slipped ${Math.abs(positionDelta).toFixed(1)} spots`,
            severity: positionDelta <= -4 ? 'Critical' : 'High',
            metricObserved: `#${currentPosition?.toFixed(1) ?? '—'} vs #${prevPosition?.toFixed(1) ?? '—'} prior`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }

        // Former winner losing momentum
        if (
          prevPosition !== null &&
          prevPosition <= 10 &&
          prevClicks !== null &&
          prevClicks >= thresholds.minPrevClicksForDrop &&
          ((clickDeltaPct !== null && clickDeltaPct <= -20) ||
            (positionDelta !== null && positionDelta <= -2))
        ) {
          signals.push({
            type: 'former_winner_loss',
            label: 'Former top-10 winner losing traffic/rank',
            severity: 'Critical',
            metricObserved: `Previously #${prevPosition.toFixed(1)} with ${prevClicks} clicks; now #${
              currentPosition?.toFixed(1) ?? '—'
            } (${currentClicks} clicks)`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }

        // High impressions / low CTR
        if (
          currentImpressions >= thresholds.minImpressionsForCtrGap &&
          currentCtr <= thresholds.maxCtrPctForGap
        ) {
          signals.push({
            type: 'ctr_underperformance',
            label: `Low CTR (${currentCtr.toFixed(2)}%) on high impressions`,
            severity: currentImpressions >= 1500 ? 'High' : 'Medium',
            metricObserved: `${currentImpressions.toLocaleString()} impressions, ${currentClicks} clicks (${currentCtr.toFixed(
              2
            )}% CTR, pos #${currentPosition?.toFixed(1) ?? '—'})`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }
      } else if (legRow && latestLegacyGsc) {
        currentClicks = legRow.clicks;
        currentImpressions = legRow.impressions;
        currentPosition = legRow.position > 0 ? legRow.position : null;
        currentCtr = resolveCtrFromRow(legRow);
        comparisonPeriod = `${latestLegacyGsc.dateRangeStart}..${latestLegacyGsc.dateRangeEnd} (single snapshot — no prior comparison window)`;
        limitations.push(
          'Only a legacy single-period GSC snapshot is available. Sync historical GSC monitoring for period-over-period decay detection.'
        );
        if (
          currentImpressions >= thresholds.minImpressionsForCtrGap &&
          currentCtr <= thresholds.maxCtrPctForGap
        ) {
          signals.push({
            type: 'ctr_underperformance',
            label: `Low CTR (${currentCtr.toFixed(2)}%) on high impressions`,
            severity: 'Medium',
            metricObserved: `${currentImpressions.toLocaleString()} impressions, ${currentClicks} clicks`,
            comparisonPeriod,
            evidenceSource: 'gsc',
            isVerifiedData: true,
          });
        }
      } else {
        limitations.push(
          'Google Search Console telemetry is not synced for this page; click and ranking decay cannot be measured.'
        );
      }

      // GA4 landing page matching
      const pagePath = extractComparablePath(bucket.targetUrl);
      const ga4Match = pagePath ? ga4ByPath.get(pagePath) : undefined;
      const ga4Sessions = ga4Match ? ga4Match.sessions : null;
      const ga4Conversions = ga4Match ? ga4Match.conversions : null;
      if (
        ga4Match &&
        currentImpressions !== null &&
        currentImpressions >= thresholds.minImpressionsForCtrGap &&
        ga4Match.conversions === 0 &&
        ga4Match.sessions >= 30
      ) {
        signals.push({
          type: 'low_engagement_high_impression',
          label: 'High search visibility with 0 GA4 conversions',
          severity: 'Medium',
          metricObserved: `${currentImpressions.toLocaleString()} GSC impressions, ${ga4Match.sessions} GA4 sessions, 0 conversions`,
          comparisonPeriod: latestGa4 ? `${latestGa4.dateRangeStart}..${latestGa4.dateRangeEnd}` : 'GA4 snapshot',
          evidenceSource: 'ga4',
          isVerifiedData: true,
        });
      }

      // Age / freshness signal (strictly from real saved date)
      let ageDays: number | null = null;
      if (bucket.lastPublishedOrUpdatedAt) {
        const pubMs = getRefreshTimestampMs(bucket.lastPublishedOrUpdatedAt);
        if (pubMs > 0 && pubMs <= nowMs) {
          ageDays = Math.floor((nowMs - pubMs) / 86_400_000);
          if (ageDays >= thresholds.staleAgeDays) {
            signals.push({
              type: 'aging_content',
              label: `Content last updated ${ageDays} days ago`,
              severity: ageDays >= thresholds.staleAgeDays * 2 ? 'High' : 'Medium',
              metricObserved: `Last modified/published ${bucket.lastPublishedOrUpdatedAt.slice(0, 10)} (${ageDays}d ago)`,
              comparisonPeriod: `Threshold: >= ${thresholds.staleAgeDays} days`,
              evidenceSource: bucket.wpEntity ? 'wordpress' : 'article_writer',
              isVerifiedData: true,
            });
          }
        }
      } else {
        limitations.push(
          'Publish/last-updated timestamp is unavailable for this URL; content age is not estimated.'
        );
      }

      // On-page audit / crawl quality signal
      const auditScore = bucket.audit?.score ?? bucket.crawlPage?.score ?? bucket.article?.seoAnalysis?.overallScore ?? null;
      const wordCount = bucket.audit?.wordCount ?? bucket.crawlPage?.wordCount ?? bucket.article?.wordCount ?? null;
      const missingMeta =
        (bucket.audit && !bucket.audit.metaDescription?.trim()) ||
        (bucket.crawlPage && !bucket.crawlPage.metaDescription?.trim()) ||
        (bucket.wpEntity && !bucket.wpEntity.seoDescription?.trim());
      const missingAlt = bucket.audit?.missingAltCount ?? bucket.crawlPage?.missingAltCount ?? bucket.wpEntity?.missingAltCount ?? 0;

      if (
        (auditScore !== null && auditScore < 75) ||
        (wordCount !== null && wordCount > 0 && wordCount < 450 && bucket.crawlPage?.pageType !== 'product') ||
        missingMeta ||
        missingAlt >= 3
      ) {
        const parts: string[] = [];
        if (auditScore !== null && auditScore < 75) parts.push(`score ${auditScore}/100`);
        if (wordCount !== null && wordCount > 0 && wordCount < 450) parts.push(`thin content (${wordCount} words)`);
        if (missingMeta) parts.push('missing meta description');
        if (missingAlt >= 3) parts.push(`${missingAlt} images missing alt text`);
        signals.push({
          type: 'onpage_quality_gap',
          label: `On-page SEO quality gap (${parts.slice(0, 2).join(', ')})`,
          severity: auditScore !== null && auditScore < 55 ? 'High' : 'Medium',
          metricObserved: parts.join('; '),
          comparisonPeriod: 'Latest audit / crawl / catalog record',
          evidenceSource: bucket.audit ? 'audit' : bucket.crawlPage ? 'crawl' : bucket.wpEntity ? 'wordpress' : 'article_writer',
          isVerifiedData: true,
        });
      }

      // Keyword gap opportunity from tracked keywords losing position or matching opportunities
      const matchingDecliningTracked = siteTrackedKws.find(
        (tk) =>
          (normalizeComparableUrl(tk.targetUrl, site.url) === bucket.targetUrl ||
            (bucket.primaryKeyword && tk.keyword.toLowerCase() === bucket.primaryKeyword.toLowerCase())) &&
          tk.previousPosition > 0 &&
          tk.currentPosition > tk.previousPosition + thresholds.positionDropDelta
      );
      if (matchingDecliningTracked) {
        signals.push({
          type: 'keyword_gap_opportunity',
          label: `Tracked keyword "${matchingDecliningTracked.keyword}" dropped`,
          severity: 'High',
          metricObserved: `Pos #${matchingDecliningTracked.previousPosition} -> #${matchingDecliningTracked.currentPosition}`,
          comparisonPeriod: 'Rank Tracker snapshot',
          evidenceSource: 'keyword_research',
          isVerifiedData: true,
        });
        if (!bucket.primaryKeyword) bucket.primaryKeyword = matchingDecliningTracked.keyword;
      } else if (kwOpps.length > 0 && bucket.primaryKeyword) {
        const relatedOpp = kwOpps.find((o) =>
          o.keyword.toLowerCase().includes(bucket.primaryKeyword.toLowerCase())
        );
        if (relatedOpp && !bucket.secondaryKeywords.includes(relatedOpp.keyword)) {
          bucket.secondaryKeywords.push(relatedOpp.keyword);
        }
      }

      if (signals.length === 0) continue;

      if (latestHistGsc?.dataFreshness === 'partial' || latestHistGsc?.dataFreshness === 'stale') {
        limitations.push(
          `GSC snapshot freshness is "${latestHistGsc.dataFreshness}". Review GSC reporting delay (2–3 days) before attributing minor fluctuations to decay.`
        );
      }

      const priority = computeContentRefreshPriority({
        currentClicks,
        prevClicks,
        clickDeltaPct,
        currentImpressions,
        prevImpressions,
        impressionDeltaPct,
        currentPosition,
        prevPosition,
        positionDelta,
        ga4Sessions,
        ga4Conversions,
        auditScore,
        wordCount,
        ageDays,
        signals,
        thresholds,
      });

      let dataQuality: ContentRefreshDataQuality = 'complete';
      if (!latestHistGsc && !latestLegacyGsc) {
        dataQuality = 'gsc_missing';
      } else if (!latestHistGsc || prevClicks === null) {
        dataQuality = 'no_baseline';
      } else if (ageDays === null && !latestGa4) {
        dataQuality = 'no_dates';
      } else if (limitations.length > 0) {
        dataQuality = 'partial';
      }

      const candidateKey = buildCandidateKey(site.id, bucket.targetUrl);
      const existingTask = existingTaskByKey.get(candidateKey);
      const derivedTitle =
        bucket.title ||
        (bucket.primaryKeyword
          ? `Page targeting "${bucket.primaryKeyword}"`
          : extractComparablePath(bucket.targetUrl));

      candidates.push({
        candidateKey,
        websiteId: site.id,
        websiteName: site.name,
        websiteDomain: site.domain,
        targetUrl: bucket.targetUrl,
        title: derivedTitle,
        primaryKeyword: bucket.primaryKeyword || bucket.secondaryKeywords[0] || '',
        secondaryKeywords: bucket.secondaryKeywords.slice(0, 8),
        sourceType: bucket.sourceType,
        sourceEntityId: bucket.sourceEntityId,
        linkedArticleId: bucket.linkedArticleId,
        lastPublishedOrUpdatedAt: bucket.lastPublishedOrUpdatedAt,
        ageDays,
        currentClicks,
        prevClicks,
        clickDeltaPct,
        currentImpressions,
        prevImpressions,
        impressionDeltaPct,
        currentPosition,
        prevPosition,
        positionDelta,
        currentCtr,
        prevCtr,
        ga4Sessions,
        ga4Conversions,
        auditScore,
        wordCount,
        comparisonPeriod,
        dataQuality,
        signals,
        priority,
        limitations,
        existingTaskId: existingTask?.id ?? null,
        existingTaskStatus: existingTask?.status ?? null,
      });
    }
  }

  candidates.sort((a, b) => b.priority.totalScore - a.priority.totalScore);
  return { candidates, thresholds, globalNotices };
}

export function buildOriginalSnapshotFromWorkspace(params: {
  sourceType: ContentRefreshOriginalSnapshot['sourceType'];
  sourceEntityId: string | null;
  title: string;
  seoTitle?: string;
  metaDescription?: string;
  slug?: string;
  contentMarkdown?: string;
  primaryKeyword: string;
  secondaryKeywords?: string[];
  websiteUrl?: string;
  publishedOrModifiedAt?: string | null;
  capturedAt?: string;
}): ContentRefreshOriginalSnapshot {
  const cleanTitle = sanitizeRefreshSingleLine(params.title || 'Untitled Page', 300);
  const cleanSeoTitle = sanitizeRefreshSingleLine(params.seoTitle || cleanTitle, 160);
  const cleanMeta = sanitizeRefreshSingleLine(params.metaDescription || '', 320);
  const cleanSlug = slugifyText(params.slug || cleanTitle);
  const cleanMarkdown = String(params.contentMarkdown || '').trim();
  const scored = scoreContentRefreshDraft({
    title: cleanTitle,
    seoTitle: cleanSeoTitle,
    metaDescription: cleanMeta,
    slug: cleanSlug,
    primaryKeyword: params.primaryKeyword,
    secondaryKeywords: params.secondaryKeywords || [],
    contentMarkdown: cleanMarkdown,
    websiteUrl: params.websiteUrl,
  });

  return {
    capturedAt: params.capturedAt || new Date().toISOString(),
    sourceType: params.sourceType,
    sourceEntityId: params.sourceEntityId,
    title: cleanTitle,
    seoTitle: cleanSeoTitle,
    metaDescription: cleanMeta,
    slug: cleanSlug,
    headings: scored.headings,
    contentMarkdown: cleanMarkdown,
    contentHtml: scored.contentHtml,
    wordCount: scored.wordCount,
    seoScore: scored.analysis.overallScore,
    publishedOrModifiedAt: params.publishedOrModifiedAt || null,
  };
}

export interface RefreshDiffLine {
  type: 'unchanged' | 'added' | 'removed';
  text: string;
}

export function computeContentDiffLines(
  originalMarkdown: string,
  proposedMarkdown: string,
  maxLines = 400
): { lines: RefreshDiffLine[]; addedCount: number; removedCount: number; unchangedCount: number } {
  const origLines = String(originalMarkdown || '').replace(/\r\n/g, '\n').split('\n').slice(0, maxLines);
  const propLines = String(proposedMarkdown || '').replace(/\r\n/g, '\n').split('\n').slice(0, maxLines);

  // Myers/LCS dynamic programming on trimmed line arrays
  const n = origLines.length;
  const m = propLines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (origLines[i] === propLines[j]) {
        dp[i][j] = 1 + dp[i + 1][j + 1];
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const lines: RefreshDiffLine[] = [];
  let i = 0;
  let j = 0;
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  while (i < n && j < m) {
    if (origLines[i] === propLines[j]) {
      lines.push({ type: 'unchanged', text: origLines[i] });
      unchangedCount += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'removed', text: origLines[i] });
      removedCount += 1;
      i += 1;
    } else {
      lines.push({ type: 'added', text: propLines[j] });
      addedCount += 1;
      j += 1;
    }
  }
  while (i < n) {
    lines.push({ type: 'removed', text: origLines[i] });
    removedCount += 1;
    i += 1;
  }
  while (j < m) {
    lines.push({ type: 'added', text: propLines[j] });
    addedCount += 1;
    j += 1;
  }

  return { lines, addedCount, removedCount, unchangedCount };
}

export function applyAcceptedSuggestionsToMarkdown(params: {
  baseMarkdown: string;
  suggestions: ContentRefreshSectionSuggestion[];
}): string {
  let out = String(params.baseMarkdown || '').trim();
  for (const s of params.suggestions) {
    if (s.decision !== 'accepted') continue;
    const snippet = s.originalSnippet.trim();
    const replacement = s.proposedContent.trim();
    if (!replacement) continue;
    if (snippet && out.includes(snippet)) {
      out = out.replace(snippet, replacement);
    } else if (!out.includes(replacement)) {
      const heading = s.sectionTitle.trim();
      const block = replacement.startsWith('#') ? replacement : `## ${heading}\n\n${replacement}`;
      out = out ? `${out}\n\n${block}` : block;
    }
  }
  return out.trim();
}

export function evaluatePostRefreshPerformance(params: {
  task: Pick<ContentRefreshTask, 'targetUrl' | 'status' | 'completedAt' | 'postRefreshMetrics' | 'websiteId'>;
  gscHistoricalSnapshots: GscHistoricalSnapshot[];
  minPostRefreshDays?: number;
  nowIso?: string;
}): ContentRefreshPostMetricsWindow {
  const evaluatedAt = params.nowIso || new Date().toISOString();
  const minDays = Math.max(7, params.minPostRefreshDays ?? DEFAULT_CONTENT_DECAY_THRESHOLDS.minPostRefreshDays);
  const existingBase = params.task.postRefreshMetrics;

  const siteSnaps = (params.gscHistoricalSnapshots || [])
    .filter((s) => s.websiteId === params.task.websiteId)
    .sort(
      (a, b) =>
        getRefreshTimestampMs(b.syncedAt || b.createdAt) -
        getRefreshTimestampMs(a.syncedAt || a.createdAt)
    );

  const normTarget = normalizeComparableUrl(params.task.targetUrl);
  const findPageInSnap = (snap: GscHistoricalSnapshot) =>
    (snap.topPages || []).find(
      (p) => normalizeComparableUrl(p.page) === normTarget || p.page === params.task.targetUrl
    ) || null;

  // Baseline snapshot = latest snapshot before or at completion (or stored baseline)
  const completedMs = params.task.completedAt ? getRefreshTimestampMs(params.task.completedAt) : 0;
  const completedIsoDate = params.task.completedAt ? params.task.completedAt.slice(0, 10) : '';

  const baselineSnap =
    siteSnaps.find((s) => !completedMs || getRefreshTimestampMs(s.syncedAt || s.createdAt) <= completedMs) ||
    siteSnaps[siteSnaps.length - 1] ||
    null;
  const baselineRow = baselineSnap ? findPageInSnap(baselineSnap) : null;

  const baseWindow: ContentRefreshPostMetricsWindow = {
    baselinePeriodStart: existingBase?.baselinePeriodStart || baselineSnap?.dateRangeStart || '',
    baselinePeriodEnd: existingBase?.baselinePeriodEnd || baselineSnap?.dateRangeEnd || '',
    baselineClicks: existingBase?.baselineClicks ?? baselineRow?.clicks ?? null,
    baselineImpressions: existingBase?.baselineImpressions ?? baselineRow?.impressions ?? null,
    baselineCtr:
      existingBase?.baselineCtr ?? (baselineRow ? resolveCtrFromRow(baselineRow) : null),
    baselinePosition:
      existingBase?.baselinePosition ??
      (baselineRow && baselineRow.position > 0 ? baselineRow.position : null),
    postPeriodStart: null,
    postPeriodEnd: null,
    postClicks: null,
    postImpressions: null,
    postCtr: null,
    postPosition: null,
    clicksDelta: null,
    impressionsDelta: null,
    ctrDeltaPp: null,
    positionDelta: null,
    daysSinceCompletion: null,
    status: 'pending_completion',
    comparisonNote: '',
    limitations: [
      'Google Search Console reporting lags 2–3 days.',
      'Observed post-refresh changes may also reflect seasonality, algorithm updates, or competitor shifts.',
    ],
    evaluatedAt,
  };

  if (!params.task.completedAt || !completedMs) {
    baseWindow.status = 'pending_completion';
    baseWindow.comparisonNote =
      'Mark this content refresh as Completed after your updated draft is live to begin post-refresh performance comparison.';
    return baseWindow;
  }

  const nowMs = Date.parse(evaluatedAt) || Date.now();
  const daysSinceCompletion = Math.max(0, Math.floor((nowMs - completedMs) / 86_400_000));
  baseWindow.daysSinceCompletion = daysSinceCompletion;

  if (daysSinceCompletion < minDays) {
    baseWindow.status = 'insufficient_window';
    baseWindow.comparisonNote = `Completed ${daysSinceCompletion} day(s) ago. Wait at least ${minDays} days after completion (accounting for GSC 2–3 day lag) before evaluating impact.`;
    return baseWindow;
  }

  const postSnap = siteSnaps.find(
    (s) =>
      getRefreshTimestampMs(s.syncedAt || s.createdAt) > completedMs &&
      s.dateRangeEnd > completedIsoDate
  );

  if (!postSnap) {
    baseWindow.status = 'no_post_snapshot';
    baseWindow.comparisonNote =
      'No newer Search Console snapshot has been synced since completion. Sync Search Console for a post-refresh window to evaluate performance.';
    return baseWindow;
  }

  const postRow = findPageInSnap(postSnap);
  baseWindow.postPeriodStart = postSnap.dateRangeStart;
  baseWindow.postPeriodEnd = postSnap.dateRangeEnd;

  if (!postRow) {
    baseWindow.status = 'no_post_snapshot';
    baseWindow.comparisonNote = `Synced snapshot (${postSnap.dateRangeStart}..${postSnap.dateRangeEnd}) did not include this URL in top pages.`;
    return baseWindow;
  }

  const postCtr = resolveCtrFromRow(postRow);
  const postPos = postRow.position > 0 ? postRow.position : null;

  baseWindow.postClicks = postRow.clicks;
  baseWindow.postImpressions = postRow.impressions;
  baseWindow.postCtr = postCtr;
  baseWindow.postPosition = postPos;
  baseWindow.clicksDelta =
    baseWindow.baselineClicks !== null ? postRow.clicks - baseWindow.baselineClicks : null;
  baseWindow.impressionsDelta =
    baseWindow.baselineImpressions !== null
      ? postRow.impressions - baseWindow.baselineImpressions
      : null;
  baseWindow.ctrDeltaPp =
    baseWindow.baselineCtr !== null ? Number((postCtr - baseWindow.baselineCtr).toFixed(2)) : null;
  baseWindow.positionDelta =
    baseWindow.baselinePosition !== null && postPos !== null
      ? Number((baseWindow.baselinePosition - postPos).toFixed(1))
      : null;
  baseWindow.status = 'measured';
  baseWindow.comparisonNote = `Compared ${baseWindow.baselinePeriodStart || 'baseline'}..${
    baseWindow.baselinePeriodEnd || 'prior'
  } against post-refresh window ${postSnap.dateRangeStart}..${postSnap.dateRangeEnd}.`;
  return baseWindow;
}

export function exportRefreshTaskMarkdown(task: ContentRefreshTask): string {
  const draft = task.proposedRefresh;
  const title = draft?.title || task.originalSnapshot.title || task.title;
  const content = draft?.contentMarkdown || task.originalSnapshot.contentMarkdown || '';
  return exportArticleMarkdown({
    title,
    content,
    seoMetadata: {
      seoTitle: draft?.seoTitle || task.originalSnapshot.seoTitle,
      metaDescription: draft?.metaDescription || task.originalSnapshot.metaDescription,
      slug: draft?.slug || task.originalSnapshot.slug,
      focusKeyword: task.primaryKeyword,
      suggestedExcerpt: draft?.metaDescription || '',
      relatedKeywords: task.secondaryKeywords,
      faqs: [],
    },
  });
}

export function exportRefreshTaskCleanHtml(task: ContentRefreshTask): string {
  const draft = task.proposedRefresh;
  const title = draft?.title || task.originalSnapshot.title || task.title;
  const content = draft?.contentMarkdown || task.originalSnapshot.contentMarkdown || '';
  return exportArticleCleanHtmlFragment({
    title,
    content,
    seoMetadata: {
      seoTitle: draft?.seoTitle || task.originalSnapshot.seoTitle,
      metaDescription: draft?.metaDescription || task.originalSnapshot.metaDescription,
      slug: draft?.slug || task.originalSnapshot.slug,
      focusKeyword: task.primaryKeyword,
      suggestedExcerpt: draft?.metaDescription || '',
      relatedKeywords: task.secondaryKeywords,
      faqs: [],
    },
  });
}

export function exportRefreshTaskFullHtml(task: ContentRefreshTask): string {
  const draft = task.proposedRefresh;
  const title = draft?.title || task.originalSnapshot.title || task.title;
  const content = draft?.contentMarkdown || task.originalSnapshot.contentMarkdown || '';
  return exportArticleFullHtmlDocument({
    title,
    content,
    seoMetadata: {
      seoTitle: draft?.seoTitle || task.originalSnapshot.seoTitle,
      metaDescription: draft?.metaDescription || task.originalSnapshot.metaDescription,
      slug: draft?.slug || task.originalSnapshot.slug,
      focusKeyword: task.primaryKeyword,
      suggestedExcerpt: draft?.metaDescription || '',
      relatedKeywords: task.secondaryKeywords,
      faqs: [],
    },
    configuration: {
      websiteId: task.websiteId,
      primaryKeyword: task.primaryKeyword,
      secondaryKeywords: task.secondaryKeywords,
      topic: title,
      targetAudience: '',
      country: 'US',
      language: 'en',
      searchIntent: 'informational',
      tone: 'professional',
      articleType: 'blog_post',
      targetWordCount: draft?.wordCount || task.originalSnapshot.wordCount || 1200,
      brandVoice: '',
      additionalInstructions: '',
    },
  });
}

export function buildRefreshWordPressDraftPreview(task: ContentRefreshTask) {
  const draft = task.proposedRefresh;
  const title = draft?.title || task.originalSnapshot.title || task.title;
  const content = draft?.contentMarkdown || task.originalSnapshot.contentMarkdown || '';
  return {
    ...buildWordPressDraftPreview({
      title,
      content,
      seoMetadata: {
        seoTitle: draft?.seoTitle || task.originalSnapshot.seoTitle,
        metaDescription: draft?.metaDescription || task.originalSnapshot.metaDescription,
        slug: draft?.slug || task.originalSnapshot.slug,
        focusKeyword: task.primaryKeyword,
        suggestedExcerpt: draft?.metaDescription || '',
        relatedKeywords: task.secondaryKeywords,
        faqs: [],
      },
    }),
    targetUrl: task.targetUrl,
    humanApproved: task.humanApproved,
    wpLivePublishingEnabled: false as const,
  };
}

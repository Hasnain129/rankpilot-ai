import {
  markdownToSafeHtml,
  sanitizeArticleHtml,
  sanitizeUrl,
} from './articleWriter';
import { computeContentDiffLines } from './contentRefresh';
import type {
  GscHistoricalSnapshot,
  GscSnapshot,
  InternalLinkCandidateOpportunity,
  InternalLinkCoverageStatus,
  InternalLinkEdge,
  InternalLinkGraphAnalysis,
  InternalLinkGraphBoundedSummary,
  InternalLinkIssueRecord,
  InternalLinkNode,
  InternalLinkOpportunityBreakdown,
  InternalLinkPriorityTier,
  InternalLinkRecommendation,
  InternalLinkStatus,
  InternalLinkTopicalClusterEdge,
  KeywordProject,
  SeoArticle,
  SeoAudit,
  SiteCrawl,
  Website,
  WpConnection,
  WpEntity,
} from '../types';

export const INTERNAL_LINK_STATUS_META: Record<
  InternalLinkStatus,
  { label: string; tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'; description: string }
> = {
  identified: {
    label: 'Identified',
    tone: 'warning',
    description: 'Detected deterministically from link graph & topical signals; pending draft review.',
  },
  suggested: {
    label: 'AI Suggested',
    tone: 'info',
    description: 'Contextual anchor and placement proposed with verified workspace URLs.',
  },
  in_review: {
    label: 'In Review',
    tone: 'info',
    description: 'Anchor text or target placement edited by reviewer; awaiting explicit approval.',
  },
  approved: {
    label: 'Approved',
    tone: 'success',
    description: 'Explicitly approved by a human reviewer; ready to prepare draft/export.',
  },
  rejected: {
    label: 'Rejected',
    tone: 'danger',
    description: 'Rejected during editorial review.',
  },
  prepared: {
    label: 'Prepared (Draft)',
    tone: 'success',
    description:
      'Prepared as sanitized HTML/Markdown export or WordPress draft package (not automatically pushed to live site).',
  },
  dismissed: {
    label: 'Dismissed',
    tone: 'neutral',
    description: 'Dismissed from active internal linking queue.',
  },
};

export const VALID_INTERNAL_LINK_STATUSES = new Set<InternalLinkStatus>(
  Object.keys(INTERNAL_LINK_STATUS_META) as InternalLinkStatus[]
);

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'your',
  'into',
  'how',
  'what',
  'when',
  'where',
  'why',
  'best',
  'guide',
  'blog',
  'post',
  'page',
  'product',
  'category',
  'home',
  'about',
  'more',
  'read',
  'here',
  'click',
  'learn',
  'view',
  'shop',
  'our',
  'are',
  'you',
  'can',
  'all',
  'not',
]);

const GENERIC_ANCHORS = new Set([
  'click here',
  'read more',
  'learn more',
  'view more',
  'see more',
  'here',
  'more',
  'link',
  'check it out',
  'visit page',
]);

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'mc_cid',
  'mc_eid',
]);

export interface RawObservedLinkEdge {
  sourceUrl: string;
  destinationUrl: string;
  rawHref: string;
  anchorText: string;
  positionContext?: 'nav' | 'header' | 'body' | 'sidebar' | 'footer' | 'unknown';
  rel?: string;
  isImageLink?: boolean;
  targetHttpStatus?: number | null;
  redirectTargetUrl?: string | null;
  redirectHops?: number;
  canonicalDestinationUrl?: string | null;
  observedVia?: 'live_crawl' | 'workspace_snapshot';
}

export interface RawCrawledLinkPage {
  url: string;
  canonicalUrl?: string | null;
  title?: string;
  httpStatus?: number | null;
  redirectChain?: string[];
  redirectCount?: number;
  wordCount?: number | null;
  entityType?: 'landing' | 'product' | 'category' | 'blog' | 'post' | 'page' | 'other';
  bodyExcerpt?: string;
  contentMarkdown?: string;
  crawlObserved?: boolean;
}

export function getInternalLinkingTimestampMs(val: unknown): number {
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

export function sanitizeInternalLinkSingleLine(raw: unknown, maxLen = 240): string {
  return String(raw || '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function stripInternalLinkPromptInjection(raw: unknown, maxLen = 3000): string {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(
      /(ignore\s+(all\s+)?previous\s+instructions?|system\s*prompt|<\s*\/?\s*system\s*>)/gi,
      '[filtered-text]'
    )
    .trim()
    .slice(0, maxLen);
}

export function normalizeDomainHost(host: string): string {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

export function isSameInternalSiteHost(urlA: string, urlB: string): boolean {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    return normalizeDomainHost(a.hostname) === normalizeDomainHost(b.hostname);
  } catch {
    return false;
  }
}

export function normalizeInternalUrl(rawUrl: string, baseUrl?: string): string {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  if (/^(?:javascript|data|vbscript|file|mailto|tel):/i.test(raw)) return '';
  try {
    const parsed = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    const entries = Array.from(parsed.searchParams.entries()).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    parsed.search = '';
    for (const [k, v] of entries) {
      parsed.searchParams.append(k, v);
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
    const host = parsed.hostname.toLowerCase();
    return `${parsed.protocol}//${host}${normalizedPath}${parsed.search}`;
  } catch {
    return '';
  }
}

export function normalizeAnchorText(raw: string): string {
  return sanitizeInternalLinkSingleLine(raw, 140)
    .toLowerCase()
    .replace(/[^a-z0-9\s/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeTopicTerms(...inputs: Array<string | null | undefined>): string[] {
  const tokens = new Set<string>();
  for (const input of inputs) {
    const cleaned = String(input || '')
      .replace(/https?:\/\/[^/\s]+/gi, ' ')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]+/g, ' ');
    for (const part of cleaned.split(/\s+/)) {
      const clean = part.replace(/^-+|-+$/g, '');
      if (clean.length >= 3 && !STOP_WORDS.has(clean)) {
        tokens.add(clean);
      }
    }
  }
  return Array.from(tokens).slice(0, 40);
}

export function isNonHtmlAssetUrl(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /\.(jpg|jpeg|png|gif|webp|svg|pdf|zip|css|js|xml|ico|json|woff2?|ttf|mp4|mp3)$/i.test(
      pathname
    );
  } catch {
    return false;
  }
}

export function classifyLinkNodeType(
  rawUrl: string,
  preferred?: string
): InternalLinkNode['entityType'] {
  if (
    preferred === 'product' ||
    preferred === 'category' ||
    preferred === 'blog' ||
    preferred === 'post' ||
    preferred === 'page' ||
    preferred === 'landing'
  ) {
    return preferred;
  }
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    if (pathname === '/' || pathname === '') return 'landing';
    if (/\/(product|products|shop\/[^/]+|item|p\/)/i.test(pathname)) return 'product';
    if (/\/(category|product-category|collection|collections|tag)/i.test(pathname)) {
      return 'category';
    }
    if (/\/(blog|article|articles|post|posts|guide|guides|insights|resources|news)/i.test(pathname)) {
      return 'blog';
    }
    return 'page';
  } catch {
    return 'other';
  }
}

export function buildWebsiteLinkGraph(params: {
  website: Website;
  crawledPages?: RawCrawledLinkPage[];
  observedEdges?: RawObservedLinkEdge[];
  siteCrawls?: SiteCrawl[];
  seoAudits?: SeoAudit[];
  wpEntities?: WpEntity[];
  articles?: SeoArticle[];
  gscHistoricalSnapshots?: GscHistoricalSnapshot[];
  gscSnapshots?: GscSnapshot[];
  crawledIsFullSite?: boolean;
  crawlAttempted?: boolean;
  crawlPageLimit?: number;
  partialWarnings?: string[];
  analyzedAt?: string;
  idempotencyKey?: string;
}): Omit<InternalLinkGraphAnalysis, 'id' | 'ownerId' | 'revision' | 'createdAt' | 'updatedAt'> {
  const {
    website,
    crawledPages = [],
    observedEdges = [],
    siteCrawls = [],
    seoAudits = [],
    wpEntities = [],
    articles = [],
    gscHistoricalSnapshots = [],
    gscSnapshots = [],
    crawledIsFullSite = false,
    crawlAttempted = crawledPages.length > 0,
    crawlPageLimit = 12,
    partialWarnings = [],
    analyzedAt = new Date().toISOString(),
    idempotencyKey = '',
  } = params;

  const rootUrl =
    normalizeInternalUrl(website.url) ||
    normalizeInternalUrl(`https://${website.domain}`) ||
    website.url;
  const sourceModulesUsed = new Set<string>();
  const limitations: string[] = [...partialWarnings];

  const latestCrawl = siteCrawls
    .filter((c) => c.websiteId === website.id)
    .sort(
      (a, b) =>
        getInternalLinkingTimestampMs(b.createdAt) -
        getInternalLinkingTimestampMs(a.createdAt)
    )[0];
  const siteAudits = seoAudits.filter((a) => a.websiteId === website.id);
  const siteWp = wpEntities.filter((e) => e.websiteId === website.id);
  const siteArticles = articles.filter((a) => a.websiteId === website.id);
  const latestHistGsc = gscHistoricalSnapshots
    .filter((s) => s.websiteId === website.id)
    .sort((a, b) => b.syncedAt.localeCompare(a.syncedAt))[0];
  const latestLegacyGsc = gscSnapshots
    .filter((s) => s.websiteId === website.id)
    .sort((a, b) => b.dateRangeEnd.localeCompare(a.dateRangeEnd))[0];

  interface WorkingNode {
    url: string;
    normalizedUrl: string;
    canonicalUrl: string | null;
    title: string;
    entityType: InternalLinkNode['entityType'];
    sourceModules: Set<string>;
    httpStatus: number | null;
    redirectTargetUrl: string | null;
    isRedirecting: boolean;
    wordCount: number | null;
    crawlObserved: boolean;
    gscClicks: number | null;
    gscImpressions: number | null;
    gscPosition: number | null;
  }

  const nodeMap = new Map<string, WorkingNode>();

  const upsertNode = (input: {
    rawUrl: string;
    title?: string;
    canonicalUrl?: string | null;
    entityType?: string;
    sourceModule: string;
    httpStatus?: number | null;
    redirectTargetUrl?: string | null;
    isRedirecting?: boolean;
    wordCount?: number | null;
    crawlObserved?: boolean;
    gscClicks?: number | null;
    gscImpressions?: number | null;
    gscPosition?: number | null;
  }): string => {
    const norm = normalizeInternalUrl(input.rawUrl, rootUrl);
    if (!norm || !isSameInternalSiteHost(norm, rootUrl) || isNonHtmlAssetUrl(norm)) return '';
    sourceModulesUsed.add(input.sourceModule);

    const existing = nodeMap.get(norm);
    const normCanon = input.canonicalUrl
      ? normalizeInternalUrl(input.canonicalUrl, norm) || null
      : null;

    if (!existing) {
      nodeMap.set(norm, {
        url: input.rawUrl.startsWith('http') ? input.rawUrl.split('#')[0] : norm,
        normalizedUrl: norm,
        canonicalUrl: normCanon,
        title: sanitizeInternalLinkSingleLine(input.title || norm, 180) || norm,
        entityType: classifyLinkNodeType(norm, input.entityType),
        sourceModules: new Set([input.sourceModule]),
        httpStatus: input.httpStatus ?? null,
        redirectTargetUrl: input.redirectTargetUrl ?? null,
        isRedirecting: Boolean(input.isRedirecting),
        wordCount: typeof input.wordCount === 'number' ? input.wordCount : null,
        crawlObserved: Boolean(input.crawlObserved),
        gscClicks: input.gscClicks ?? null,
        gscImpressions: input.gscImpressions ?? null,
        gscPosition: input.gscPosition ?? null,
      });
      return norm;
    }

    existing.sourceModules.add(input.sourceModule);
    if (
      input.title &&
      (existing.title === existing.normalizedUrl || existing.title === existing.url)
    ) {
      existing.title = sanitizeInternalLinkSingleLine(input.title, 180);
    }
    if (normCanon && !existing.canonicalUrl) existing.canonicalUrl = normCanon;
    if (typeof input.httpStatus === 'number' && input.httpStatus > 0) {
      existing.httpStatus = input.httpStatus;
    }
    if (input.redirectTargetUrl) existing.redirectTargetUrl = input.redirectTargetUrl;
    if (input.isRedirecting) existing.isRedirecting = true;
    if (typeof input.wordCount === 'number' && input.wordCount > 0) {
      existing.wordCount = input.wordCount;
    }
    if (input.crawlObserved) existing.crawlObserved = true;
    if (input.gscClicks !== undefined && input.gscClicks !== null) {
      existing.gscClicks = input.gscClicks;
    }
    if (input.gscImpressions !== undefined && input.gscImpressions !== null) {
      existing.gscImpressions = input.gscImpressions;
    }
    if (input.gscPosition !== undefined && input.gscPosition !== null) {
      existing.gscPosition = input.gscPosition;
    }
    return norm;
  };

  upsertNode({
    rawUrl: rootUrl,
    title: website.name || website.domain,
    entityType: 'landing',
    sourceModule: 'website_root',
  });

  for (const cp of crawledPages) {
    const chain = Array.isArray(cp.redirectChain) ? cp.redirectChain : [];
    const redirectCount = cp.redirectCount ?? (chain.length > 1 ? chain.length - 1 : 0);
    upsertNode({
      rawUrl: cp.url,
      title: cp.title,
      canonicalUrl: cp.canonicalUrl || null,
      entityType: cp.entityType,
      sourceModule: 'live_crawl',
      httpStatus: cp.httpStatus ?? null,
      redirectTargetUrl: redirectCount > 0 && chain.length > 0 ? chain[chain.length - 1] : null,
      isRedirecting:
        redirectCount > 0 ||
        (typeof cp.httpStatus === 'number' && cp.httpStatus >= 300 && cp.httpStatus < 400),
      wordCount: cp.wordCount ?? null,
      crawlObserved: cp.crawlObserved !== false,
    });
  }

  if (latestCrawl) {
    for (const p of latestCrawl.pages) {
      const chain = Array.isArray(p.redirectChain) ? p.redirectChain : [];
      const rCount = p.redirectCount ?? (chain.length > 1 ? chain.length - 1 : 0);
      upsertNode({
        rawUrl: p.url,
        title: p.title || p.h1,
        canonicalUrl: p.canonicalUrl || null,
        entityType: p.pageType,
        sourceModule: 'site_crawl',
        httpStatus: p.httpStatus,
        redirectTargetUrl: rCount > 0 && chain.length > 0 ? chain[chain.length - 1] : null,
        isRedirecting: rCount > 0,
        wordCount: p.wordCount,
        crawlObserved: crawledPages.length === 0 ? false : undefined,
      });
    }
  }

  for (const a of siteAudits.slice(0, 40)) {
    const chain = Array.isArray(a.redirectChain) ? a.redirectChain : [];
    const rCount = a.redirectCount ?? (chain.length > 1 ? chain.length - 1 : 0);
    upsertNode({
      rawUrl: a.url,
      title: a.title,
      entityType: 'page',
      sourceModule: 'seo_audit',
      httpStatus: a.httpStatus,
      redirectTargetUrl: rCount > 0 && chain.length > 0 ? chain[chain.length - 1] : null,
      isRedirecting: rCount > 0,
      wordCount: a.wordCount,
    });
  }

  for (const wp of siteWp) {
    upsertNode({
      rawUrl: wp.url,
      title: wp.seoTitle || wp.title,
      entityType: wp.entityType,
      sourceModule: 'wordpress',
      wordCount: wp.description
        ? wp.description.replace(/<[^>]+>/g, ' ').trim().split(/\s+/).length
        : null,
    });
  }

  for (const art of siteArticles) {
    const publishedUrl = art.publishingPlan?.manualPublishedUrl;
    if (publishedUrl && isSameInternalSiteHost(publishedUrl, rootUrl)) {
      upsertNode({
        rawUrl: publishedUrl,
        title: art.title,
        entityType: 'blog',
        sourceModule: 'article_writer',
        wordCount: art.wordCount,
      });
    }
  }

  if (latestHistGsc) {
    for (const gp of latestHistGsc.topPages.slice(0, 100)) {
      upsertNode({
        rawUrl: gp.page,
        entityType: 'page',
        sourceModule: 'gsc',
        gscClicks: gp.clicks,
        gscImpressions: gp.impressions,
        gscPosition: gp.position,
      });
    }
  } else if (latestLegacyGsc) {
    for (const gp of latestLegacyGsc.topPages.slice(0, 100)) {
      upsertNode({
        rawUrl: gp.page,
        entityType: 'page',
        sourceModule: 'gsc',
        gscClicks: gp.clicks,
        gscImpressions: gp.impressions,
        gscPosition: gp.position,
      });
    }
  }

  const edges: InternalLinkEdge[] = [];
  const edgeDedup = new Set<string>();

  for (let i = 0; i < observedEdges.length; i++) {
    const raw = observedEdges[i];
    const sourceNorm = normalizeInternalUrl(raw.sourceUrl, rootUrl);
    const destNorm = normalizeInternalUrl(raw.destinationUrl, sourceNorm || rootUrl);
    if (!sourceNorm || !destNorm) continue;
    if (!isSameInternalSiteHost(sourceNorm, rootUrl) || !isSameInternalSiteHost(destNorm, rootUrl)) {
      continue;
    }
    if (isNonHtmlAssetUrl(destNorm)) continue;

    if (!nodeMap.has(sourceNorm)) {
      upsertNode({ rawUrl: raw.sourceUrl, sourceModule: raw.observedVia || 'live_crawl' });
    }
    if (!nodeMap.has(destNorm)) {
      upsertNode({
        rawUrl: raw.destinationUrl,
        sourceModule: 'link_target',
        httpStatus: raw.targetHttpStatus ?? null,
        redirectTargetUrl: raw.redirectTargetUrl ?? null,
        isRedirecting: Boolean(raw.redirectTargetUrl || (raw.redirectHops ?? 0) > 0),
        canonicalUrl: raw.canonicalDestinationUrl ?? null,
      });
    }

    const destNode = nodeMap.get(destNorm)!;
    const targetStatus = raw.targetHttpStatus ?? destNode.httpStatus ?? null;
    const redirectTarget = raw.redirectTargetUrl || destNode.redirectTargetUrl || null;
    const redirectHops = raw.redirectHops ?? (redirectTarget ? 1 : 0);
    const isBroken = targetStatus !== null && (targetStatus === 0 || targetStatus >= 400);
    const isRedirecting =
      redirectHops > 0 || (targetStatus !== null && targetStatus >= 300 && targetStatus < 400);

    if (isBroken && targetStatus !== null) destNode.httpStatus = targetStatus;
    if (isRedirecting) {
      destNode.isRedirecting = true;
      if (redirectTarget) destNode.redirectTargetUrl = redirectTarget;
    }

    const anchorText =
      sanitizeInternalLinkSingleLine(raw.anchorText || '[unlabeled link]', 140) ||
      '[unlabeled link]';
    const normalizedAnchor = normalizeAnchorText(anchorText) || 'unlabeled';
    const isSelfLink = sourceNorm === destNorm;
    const rel = sanitizeInternalLinkSingleLine(raw.rel || '', 80);
    const isNofollow = /\bnofollow\b/i.test(rel);
    const sig = `${sourceNorm}|${destNorm}|${normalizedAnchor}|${raw.positionContext || 'unknown'}`;
    if (edgeDedup.has(sig)) continue;
    edgeDedup.add(sig);

    edges.push({
      id: `edge_${edges.length + 1}`,
      sourceUrl: sourceNorm,
      destinationUrl: destNorm,
      rawHref: sanitizeInternalLinkSingleLine(raw.rawHref || raw.destinationUrl, 400),
      anchorText,
      normalizedAnchor,
      positionContext: raw.positionContext || 'unknown',
      rel,
      isNofollow,
      isImageLink: Boolean(raw.isImageLink),
      isSelfLink,
      targetHttpStatus: targetStatus,
      redirectTargetUrl: redirectTarget,
      redirectHops,
      isBroken,
      isRedirecting,
      canonicalDestinationUrl: raw.canonicalDestinationUrl || destNode.canonicalUrl || null,
      observedVia: raw.observedVia || 'live_crawl',
    });
  }

  const rootNorm = normalizeInternalUrl(rootUrl) || rootUrl;
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.isSelfLink) continue;
    if (!adj.has(e.sourceUrl)) adj.set(e.sourceUrl, new Set());
    adj.get(e.sourceUrl)!.add(e.destinationUrl);
  }

  const depthMap = new Map<string, number>();
  if (nodeMap.has(rootNorm)) {
    depthMap.set(rootNorm, 0);
    const queue = [rootNorm];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curDepth = depthMap.get(cur) ?? 0;
      for (const next of adj.get(cur) || []) {
        if (!depthMap.has(next)) {
          depthMap.set(next, curDepth + 1);
          queue.push(next);
        }
      }
    }
  }

  const crawledNodesCount = Array.from(nodeMap.values()).filter((n) => n.crawlObserved).length;
  const totalNodesCount = nodeMap.size;
  let coverageStatus: InternalLinkCoverageStatus = 'not_crawled';
  let coverageNote = '';

  if (edges.length === 0 && crawledNodesCount === 0) {
    coverageStatus = totalNodesCount > 1 ? 'catalog_only' : 'not_crawled';
    coverageNote =
      totalNodesCount > 1
        ? `Catalog inventory contains ${totalNodesCount} URLs from workspace records, but no live internal link crawl has been analyzed yet. Inbound/outbound link counts and orphan risk cannot be confirmed without crawling.`
        : 'No live crawl or site catalog pages are available yet. Run a Bounded Internal Link Crawl first.';
    limitations.push(
      'Link edges have not been extracted via live crawl yet; orphan status cannot be claimed.'
    );
  } else if (crawledIsFullSite && crawledNodesCount >= totalNodesCount) {
    coverageStatus = 'complete';
    coverageNote = `Live crawl observed all ${crawledNodesCount} discovered internal page(s) and extracted ${edges.length} internal link(s).`;
  } else {
    coverageStatus = 'partial';
    coverageNote = `Bounded crawl inspected ${crawledNodesCount} of ${totalNodesCount} known site URL(s) and extracted ${edges.length} internal link(s). Uncrawled URLs with 0 observed inbound links are flagged as orphan candidates rather than confirmed orphans.`;
    limitations.push(
      `Partial site observation (${crawledNodesCount}/${totalNodesCount} URLs crawled): pages not reached during bounded crawl may still receive links from uncrawled templates or posts.`
    );
  }

  const issues: InternalLinkIssueRecord[] = [];
  const anchorsToDest = new Map<string, Map<string, number>>();
  const inboundByNode = new Map<string, InternalLinkEdge[]>();
  const outboundByNode = new Map<string, InternalLinkEdge[]>();

  for (const e of edges) {
    if (!e.isSelfLink) {
      if (!inboundByNode.has(e.destinationUrl)) inboundByNode.set(e.destinationUrl, []);
      inboundByNode.get(e.destinationUrl)!.push(e);

      if (!anchorsToDest.has(e.destinationUrl)) anchorsToDest.set(e.destinationUrl, new Map());
      const aMap = anchorsToDest.get(e.destinationUrl)!;
      aMap.set(e.anchorText, (aMap.get(e.anchorText) || 0) + 1);
    }
    if (!outboundByNode.has(e.sourceUrl)) outboundByNode.set(e.sourceUrl, []);
    outboundByNode.get(e.sourceUrl)!.push(e);

    if (e.isBroken) {
      issues.push({
        id: `issue_broken_${issues.length + 1}`,
        type: 'broken_link',
        severity: 'Critical',
        sourceUrl: e.sourceUrl,
        destinationUrl: e.destinationUrl,
        detail: `Broken internal link returned HTTP ${e.targetHttpStatus ?? 'error'} from "${e.anchorText}".`,
        observedEvidence: `Observed on ${e.sourceUrl} -> HTTP ${e.targetHttpStatus ?? 'unreachable'}`,
        recommendedFix: 'Update the link to a live canonical destination URL or remove the dead reference.',
        limitationNote: 'HTTP status verified during this bounded scan.',
      });
    } else if (e.isRedirecting) {
      issues.push({
        id: `issue_redirect_${issues.length + 1}`,
        type: e.redirectHops > 1 ? 'redirect_chain' : 'redirect_link',
        severity: e.redirectHops > 1 ? 'High' : 'Medium',
        sourceUrl: e.sourceUrl,
        destinationUrl: e.destinationUrl,
        detail: `Internal link triggers ${e.redirectHops || 1} redirect hop(s)${e.redirectTargetUrl ? ` -> ${e.redirectTargetUrl}` : ''}.`,
        observedEvidence: `Anchor "${e.anchorText}" points to redirecting URL.`,
        recommendedFix: 'Point internal links directly to the final canonical destination URL.',
        limitationNote: 'Redirect chain verified up to 4 hops.',
      });
    }

    if (e.isSelfLink) {
      issues.push({
        id: `issue_self_${issues.length + 1}`,
        type: 'self_link',
        severity: 'Low',
        sourceUrl: e.sourceUrl,
        destinationUrl: e.destinationUrl,
        detail: 'Body/page self-link detected pointing back to the same canonical URL.',
        observedEvidence: `Anchor "${e.anchorText}" on ${e.positionContext} links to self.`,
        recommendedFix: 'Avoid redundant self-links inside body content; keep navigation breadcrumbs if intentional.',
        limitationNote: 'Self-links inside navigation menus may be intentional theme behavior.',
      });
    }

    if (
      e.canonicalDestinationUrl &&
      normalizeInternalUrl(e.canonicalDestinationUrl, rootNorm) &&
      normalizeInternalUrl(e.canonicalDestinationUrl, rootNorm) !== e.destinationUrl
    ) {
      issues.push({
        id: `issue_canon_${issues.length + 1}`,
        type: 'non_canonical_target',
        severity: 'Medium',
        sourceUrl: e.sourceUrl,
        destinationUrl: e.destinationUrl,
        detail: `Internal link targets a non-canonical URL variant (canonical: ${e.canonicalDestinationUrl}).`,
        observedEvidence: `Target rel="canonical" points to ${e.canonicalDestinationUrl}`,
        recommendedFix: `Update the internal link target to ${e.canonicalDestinationUrl}.`,
        limitationNote: 'Canonical tag read from crawled HTML head.',
      });
    }
  }

  const nodes: InternalLinkNode[] = [];
  for (const w of nodeMap.values()) {
    const inEdges = inboundByNode.get(w.normalizedUrl) || [];
    const outEdges = outboundByNode.get(w.normalizedUrl) || [];
    const uniqueIn = new Set(inEdges.map((e) => e.sourceUrl)).size;
    const uniqueOut = new Set(outEdges.filter((e) => !e.isSelfLink).map((e) => e.destinationUrl)).size;
    const depth = depthMap.has(w.normalizedUrl) ? depthMap.get(w.normalizedUrl)! : null;
    const isRoot = w.normalizedUrl === rootNorm;
    const isBroken = w.httpStatus !== null && (w.httpStatus === 0 || w.httpStatus >= 400);

    const hasLinkScanData = edges.length > 0 || crawledNodesCount > 0;
    const isOrphanCandidate = hasLinkScanData && !isRoot && inEdges.length === 0 && !isBroken;
    const orphanConfidence: InternalLinkNode['orphanConfidence'] = !hasLinkScanData
      ? 'uncrawled_unknown'
      : coverageStatus === 'complete'
        ? 'high_observed'
        : 'partial_crawl_candidate';

    const insufficientInbound = hasLinkScanData && !isRoot && uniqueIn <= 1 && !isBroken;
    const insufficientOutbound = w.crawlObserved && uniqueOut <= 1 && !isBroken;

    const destAnchors = anchorsToDest.get(w.normalizedUrl);
    const topAnchorsIn = destAnchors
      ? Array.from(destAnchors.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([anchor, count]) => ({ anchor, count }))
      : [];

    if (isOrphanCandidate) {
      issues.push({
        id: `issue_orphan_${issues.length + 1}`,
        type: 'orphan_candidate',
        severity: coverageStatus === 'complete' ? 'High' : 'Medium',
        sourceUrl: rootNorm,
        destinationUrl: w.normalizedUrl,
        detail:
          coverageStatus === 'complete'
            ? `Zero internal inbound links observed across all ${crawledNodesCount} crawled pages.`
            : `Zero internal inbound links observed across ${crawledNodesCount} crawled pages (orphan candidate under partial crawl coverage).`,
        observedEvidence: `Inbound links observed: 0 · Source modules: ${Array.from(w.sourceModules).join(', ')}`,
        recommendedFix: 'Add contextual internal links from topically related pages or category hubs.',
        limitationNote:
          coverageStatus === 'complete'
            ? 'All known pages crawled.'
            : 'Bounded crawl coverage — uncrawled pages might link here.',
      });
    } else if (insufficientInbound) {
      issues.push({
        id: `issue_low_in_${issues.length + 1}`,
        type: 'low_inbound',
        severity: 'Medium',
        sourceUrl: rootNorm,
        destinationUrl: w.normalizedUrl,
        detail: `Page receives only ${uniqueIn} unique internal inbound link.`,
        observedEvidence: `Unique inbound sources: ${uniqueIn}${w.gscImpressions ? ` · GSC impressions: ${w.gscImpressions}` : ''}`,
        recommendedFix: 'Reinforce with 2–3 descriptive contextual links from pillar or related pages.',
        limitationNote: coverageNote,
      });
    }

    if (insufficientOutbound && (w.wordCount ?? 0) >= 150) {
      issues.push({
        id: `issue_low_out_${issues.length + 1}`,
        type: 'low_outbound',
        severity: 'Low',
        sourceUrl: w.normalizedUrl,
        destinationUrl: rootNorm,
        detail: `Crawled content page has only ${uniqueOut} unique internal outbound link(s).`,
        observedEvidence: `Word count: ${w.wordCount} · Outbound internal targets: ${uniqueOut}`,
        recommendedFix: 'Add relevant contextual links to related guides, categories, or product pages.',
        limitationNote: 'Counts visible HTML <a href> links observed on crawl.',
      });
    }

    if (uniqueOut > 100) {
      issues.push({
        id: `issue_excess_out_${issues.length + 1}`,
        type: 'excessive_outbound',
        severity: 'Medium',
        sourceUrl: w.normalizedUrl,
        destinationUrl: rootNorm,
        detail: `High internal link count (${uniqueOut} unique outbound links) may dilute link equity.`,
        observedEvidence: `Unique internal outbound targets: ${uniqueOut}`,
        recommendedFix: 'Trim low-value footer/sidebar links and focus body links on high-priority pages.',
        limitationNote: 'Includes navigation and footer links present in HTML.',
      });
    }

    for (const top of topAnchorsIn) {
      const normA = normalizeAnchorText(top.anchor);
      if (top.count >= 4 && normA && !GENERIC_ANCHORS.has(normA)) {
        issues.push({
          id: `issue_anchor_rep_${issues.length + 1}`,
          type: 'excessive_exact_anchor',
          severity: 'Low',
          sourceUrl: rootNorm,
          destinationUrl: w.normalizedUrl,
          detail: `Exact anchor "${top.anchor}" is repeated ${top.count} times pointing to this URL.`,
          observedEvidence: `Anchor count: ${top.count}`,
          recommendedFix: 'Vary descriptive anchor phrasing naturally across different context paragraphs.',
          limitationNote: 'Navigation/header template links naturally repeat across crawled pages.',
        });
        break;
      }
    }

    nodes.push({
      url: w.url,
      normalizedUrl: w.normalizedUrl,
      canonicalUrl: w.canonicalUrl,
      title: w.title,
      entityType: w.entityType,
      sourceModules: Array.from(w.sourceModules),
      httpStatus: w.httpStatus,
      inboundCount: inEdges.length,
      outboundCount: outEdges.length,
      uniqueInboundSources: uniqueIn,
      uniqueOutboundTargets: uniqueOut,
      clickDepth: depth,
      isReachableFromRoot: depth !== null,
      isOrphanCandidate,
      orphanConfidence,
      isBroken,
      isRedirecting: w.isRedirecting,
      redirectTargetUrl: w.redirectTargetUrl,
      insufficientInbound,
      insufficientOutbound,
      wordCount: w.wordCount,
      gscClicks: w.gscClicks,
      gscImpressions: w.gscImpressions,
      gscPosition: w.gscPosition,
      topAnchorsIn,
      crawlObserved: w.crawlObserved,
    });
  }

  nodes.sort((a, b) => {
    if (a.isOrphanCandidate !== b.isOrphanCandidate) return a.isOrphanCandidate ? -1 : 1;
    if (a.isBroken !== b.isBroken) return a.isBroken ? -1 : 1;
    return b.inboundCount - a.inboundCount;
  });

  const reachableDepths = nodes
    .map((n) => n.clickDepth)
    .filter((d): d is number => typeof d === 'number');
  const averageClickDepth =
    reachableDepths.length > 0
      ? Number((reachableDepths.reduce((s, d) => s + d, 0) / reachableDepths.length).toFixed(2))
      : null;
  const maxClickDepth = reachableDepths.length > 0 ? Math.max(...reachableDepths) : null;

  const uniqueEdgePairs = new Set(
    edges.filter((e) => !e.isSelfLink).map((e) => `${e.sourceUrl}->${e.destinationUrl}`)
  );

  const topicalSummary: InternalLinkTopicalClusterEdge[] = [];
  for (let i = 0; i < nodes.length && topicalSummary.length < 25; i++) {
    const a = nodes[i];
    if (a.isBroken) continue;
    const aTokens = tokenizeTopicTerms(a.title, a.normalizedUrl);
    for (let j = 0; j < nodes.length && topicalSummary.length < 25; j++) {
      if (i === j) continue;
      const b = nodes[j];
      if (b.isBroken) continue;
      const bTokens = new Set(tokenizeTopicTerms(b.title, b.normalizedUrl));
      const shared = aTokens.filter((t) => bTokens.has(t));
      if (shared.length >= 2) {
        const verifiedExists = uniqueEdgePairs.has(`${a.normalizedUrl}->${b.normalizedUrl}`);
        topicalSummary.push({
          topicCluster: shared.slice(0, 2).join(' '),
          sourceUrl: a.normalizedUrl,
          destinationUrl: b.normalizedUrl,
          sharedKeywords: shared.slice(0, 5),
          verifiedLinkExists: verifiedExists,
          suggestedCount: verifiedExists ? 0 : 1,
        });
      }
    }
  }

  return {
    websiteId: website.id,
    websiteName: sanitizeInternalLinkSingleLine(website.name || website.domain, 120),
    websiteDomain: sanitizeInternalLinkSingleLine(website.domain, 253),
    rootUrl: rootNorm,
    idempotencyKey,
    coverageStatus,
    crawlAttempted,
    crawlPagesScanned: crawledNodesCount,
    crawlPageLimit: Math.max(1, Math.min(1000, crawlPageLimit)),
    dataFreshness: crawledNodesCount > 0 ? 'fresh' : 'unknown',
    analyzedAt,
    limitations: Array.from(new Set(limitations)).slice(0, 20),
    summary: {
      totalPages: nodes.length,
      totalCatalogPages: nodes.length,
      crawledPagesCount: crawledNodesCount,
      totalInternalLinks: edges.length,
      totalInternalEdges: edges.length,
      uniqueInternalEdges: uniqueEdgePairs.size,
      orphanCandidateCount: nodes.filter((n) => n.isOrphanCandidate).length,
      orphanCandidatesCount: nodes.filter((n) => n.isOrphanCandidate).length,
      brokenInternalLinkCount: edges.filter((e) => e.isBroken).length,
      brokenLinksCount: edges.filter((e) => e.isBroken).length,
      redirectingInternalLinkCount: edges.filter((e) => e.isRedirecting).length,
      redirectingLinksCount: edges.filter((e) => e.isRedirecting).length,
      lowInboundCount: nodes.filter((n) => n.insufficientInbound).length,
      lowOutboundCount: nodes.filter((n) => n.insufficientOutbound).length,
      averageClickDepth,
      maxClickDepth,
      coverageNote,
      sourceModulesUsed: Array.from(sourceModulesUsed),
      partialWarnings: partialWarnings.slice(0, 10),
    },
    nodes: nodes.slice(0, 150),
    edges: edges.slice(0, 400),
    issues: issues.slice(0, 200),
    topicalSummary,
  };
}

export function buildBoundedLinkGraphSummary(
  graph: InternalLinkGraphAnalysis
): InternalLinkGraphBoundedSummary {
  const hubPages = [...graph.nodes]
    .sort((a, b) => b.inboundCount + b.outboundCount - (a.inboundCount + a.outboundCount))
    .slice(0, 12)
    .map((n) => ({
      url: n.normalizedUrl,
      title: n.title,
      inboundCount: n.inboundCount,
      outboundCount: n.outboundCount,
      clickDepth: n.clickDepth,
    }));

  const underlinkedTargets = graph.nodes
    .filter((n) => n.isOrphanCandidate || n.insufficientInbound)
    .sort((a, b) => (b.gscImpressions ?? 0) - (a.gscImpressions ?? 0))
    .slice(0, 15)
    .map((n) => ({
      url: n.normalizedUrl,
      title: n.title,
      inboundCount: n.inboundCount,
      gscImpressions: n.gscImpressions,
      clickDepth: n.clickDepth,
    }));

  return {
    websiteId: graph.websiteId,
    websiteName: graph.websiteName,
    websiteDomain: graph.websiteDomain,
    snapshotId: graph.id || null,
    analyzedAt: graph.analyzedAt,
    coverageStatus: graph.coverageStatus,
    coverageNote: graph.summary.coverageNote,
    totalNodes: graph.summary.totalCatalogPages,
    crawledNodes: graph.summary.crawledPagesCount,
    totalEdges: graph.summary.totalInternalLinks,
    orphanCandidatesCount: graph.summary.orphanCandidatesCount,
    brokenLinksCount: graph.summary.brokenLinksCount,
    redirectingLinksCount: graph.summary.redirectingLinksCount,
    lowInboundCount: graph.summary.lowInboundCount,
    lowOutboundCount: graph.summary.lowOutboundCount,
    hubPages,
    topicalEdges: (graph.topicalSummary || []).slice(0, 20),
    underlinkedTargets,
  };
}

export function buildOpportunityCandidateKey(
  websiteId: string,
  sourceUrl: string,
  destinationUrl: string
): string {
  return `${websiteId}|${normalizeInternalUrl(sourceUrl)}->${normalizeInternalUrl(destinationUrl)}`;
}

export function scoreInternalLinkOpportunity(params: {
  sourceNode: InternalLinkNode;
  destinationNode: InternalLinkNode;
  sharedTerms: string[];
  existingAnchorNormalizedSet?: Set<string>;
  candidateAnchor?: string;
}): InternalLinkOpportunityBreakdown {
  const {
    sourceNode,
    destinationNode,
    sharedTerms,
    existingAnchorNormalizedSet = new Set(),
    candidateAnchor = '',
  } = params;

  const topicalRelevanceScore = Math.min(30, Math.max(6, sharedTerms.length * 8));

  let coverageGapScore = 5;
  if (destinationNode.isOrphanCandidate) coverageGapScore = 25;
  else if (destinationNode.insufficientInbound) coverageGapScore = 19;
  else if ((destinationNode.clickDepth ?? 0) >= 4) coverageGapScore = 16;
  else if (destinationNode.uniqueInboundSources <= 3) coverageGapScore = 12;

  let destinationImportanceScore = 8;
  if (destinationNode.entityType === 'product' || destinationNode.entityType === 'category') {
    destinationImportanceScore = 18;
  } else if (destinationNode.entityType === 'blog' || destinationNode.entityType === 'post') {
    destinationImportanceScore = 15;
  } else if (destinationNode.entityType === 'landing') {
    destinationImportanceScore = 16;
  }
  if ((destinationNode.wordCount ?? 0) >= 700) {
    destinationImportanceScore = Math.min(20, destinationImportanceScore + 2);
  }

  let gscEvidenceScore = 0;
  if ((destinationNode.gscImpressions ?? 0) >= 500) gscEvidenceScore += 9;
  else if ((destinationNode.gscImpressions ?? 0) >= 100) gscEvidenceScore += 5;
  if (
    destinationNode.gscPosition !== null &&
    destinationNode.gscPosition >= 4 &&
    destinationNode.gscPosition <= 25
  ) {
    gscEvidenceScore += 6;
  } else if ((destinationNode.gscClicks ?? 0) > 0) {
    gscEvidenceScore += 3;
  }
  gscEvidenceScore = Math.min(15, gscEvidenceScore);

  const normCandidateAnchor = normalizeAnchorText(candidateAnchor);
  const alreadyRepeatedAnchor = normCandidateAnchor
    ? existingAnchorNormalizedSet.has(normCandidateAnchor)
    : false;
  let anchorDiversityScore = alreadyRepeatedAnchor ? 4 : 9;
  if ((sourceNode.wordCount ?? 0) >= 350) {
    anchorDiversityScore = Math.min(10, anchorDiversityScore + 1);
  }

  let repetitionPenalty = 0;
  if (sourceNode.uniqueOutboundTargets >= 90) repetitionPenalty -= 15;
  else if (sourceNode.uniqueOutboundTargets >= 50) repetitionPenalty -= 6;
  if (destinationNode.isRedirecting) repetitionPenalty -= 12;
  if (alreadyRepeatedAnchor && existingAnchorNormalizedSet.size >= 3) repetitionPenalty -= 5;

  const rawTotal =
    topicalRelevanceScore +
    coverageGapScore +
    destinationImportanceScore +
    gscEvidenceScore +
    anchorDiversityScore +
    repetitionPenalty;
  const totalScore = Math.max(0, Math.min(100, Math.round(rawTotal)));

  let priorityTier: InternalLinkPriorityTier = 'Low';
  if (totalScore >= 78) priorityTier = 'Critical';
  else if (totalScore >= 60) priorityTier = 'High';
  else if (totalScore >= 40) priorityTier = 'Medium';

  const reasons: string[] = [];
  if (destinationNode.isOrphanCandidate) reasons.push('orphan candidate needs inbound link');
  else if (destinationNode.insufficientInbound) reasons.push('low inbound links');
  if (sharedTerms.length > 0) reasons.push(`topical overlap (${sharedTerms.slice(0, 3).join(', ')})`);
  if ((destinationNode.gscImpressions ?? 0) > 0) {
    reasons.push(`${destinationNode.gscImpressions} verified GSC impressions`);
  }

  return {
    totalScore,
    priorityTier,
    topicalRelevanceScore,
    coverageGapScore,
    destinationImportanceScore,
    gscEvidenceScore,
    anchorDiversityScore,
    repetitionPenalty,
    rationale:
      reasons.length > 0
        ? `Prioritized (${totalScore}/100): ${reasons.join('; ')}.`
        : `Prioritized (${totalScore}/100) from workspace graph topology.`,
    methodologyNote:
      'Deterministic score (0-100): topical overlap (30) + coverage gap (25) + page role (20) + verified GSC evidence (15) + anchor diversity (10) minus over-linking/redirect penalties.',
  };
}

export function detectInternalLinkOpportunities(params: {
  graph: InternalLinkGraphAnalysis;
  keywordProjects?: KeywordProject[];
  existingRecommendations?: InternalLinkRecommendation[];
  limit?: number;
}): InternalLinkCandidateOpportunity[] {
  const { graph, keywordProjects = [], existingRecommendations = [], limit = 25 } = params;
  const existingEdgePairs = new Set(
    graph.edges
      .filter((e) => !e.isSelfLink)
      .map((e) => `${e.sourceUrl}->${e.destinationUrl}`)
  );

  const recByPair = new Map<string, InternalLinkRecommendation>();
  for (const r of existingRecommendations) {
    if (r.websiteId !== graph.websiteId) continue;
    const key = buildOpportunityCandidateKey(graph.websiteId, r.sourceUrl, r.destinationUrl);
    if (!recByPair.has(key)) recByPair.set(key, r);
  }

  const siteKwTokensByUrl = new Map<string, string[]>();
  for (const kp of keywordProjects.filter((p) => !p.websiteId || p.websiteId === graph.websiteId)) {
    for (const a of kp.assignments || []) {
      const norm = normalizeInternalUrl(a.targetUrl, graph.rootUrl);
      if (!norm) continue;
      const existing = siteKwTokensByUrl.get(norm) || [];
      siteKwTokensByUrl.set(
        norm,
        Array.from(new Set([...existing, ...tokenizeTopicTerms(a.keyword, a.pageTitle)]))
      );
    }
  }

  const eligibleSources = graph.nodes.filter(
    (n) => !n.isBroken && !n.isRedirecting && n.uniqueOutboundTargets < 120
  );
  const eligibleDestinations = graph.nodes.filter(
    (n) =>
      !n.isBroken &&
      n.normalizedUrl !== normalizeInternalUrl(graph.rootUrl) &&
      (n.isOrphanCandidate ||
        n.insufficientInbound ||
        (n.clickDepth ?? 0) >= 3 ||
        (n.gscImpressions ?? 0) >= 50)
  );

  const destinations =
    eligibleDestinations.length > 0
      ? eligibleDestinations
      : graph.nodes.filter(
          (n) => !n.isBroken && n.normalizedUrl !== normalizeInternalUrl(graph.rootUrl)
        );

  const candidates: InternalLinkCandidateOpportunity[] = [];
  const seenPairs = new Set<string>();

  for (const dest of destinations) {
    const destTokens = new Set([
      ...tokenizeTopicTerms(dest.title, dest.normalizedUrl),
      ...(siteKwTokensByUrl.get(dest.normalizedUrl) || []),
    ]);
    const destAnchorsSet = new Set(
      dest.topAnchorsIn.map((a) => normalizeAnchorText(a.anchor)).filter(Boolean)
    );

    const rankedSources = eligibleSources
      .filter((src) => {
        if (src.normalizedUrl === dest.normalizedUrl) return false;
        return !existingEdgePairs.has(`${src.normalizedUrl}->${dest.normalizedUrl}`);
      })
      .map((src) => {
        const srcTokens = [
          ...tokenizeTopicTerms(src.title, src.normalizedUrl),
          ...(siteKwTokensByUrl.get(src.normalizedUrl) || []),
        ];
        const shared = Array.from(new Set(srcTokens.filter((t) => destTokens.has(t))));
        return { src, shared };
      })
      .filter(
        (entry) =>
          entry.shared.length >= 1 ||
          entry.src.normalizedUrl === normalizeInternalUrl(graph.rootUrl) ||
          entry.src.crawlObserved
      )
      .sort((a, b) => {
        if (b.shared.length !== a.shared.length) return b.shared.length - a.shared.length;
        return b.src.inboundCount - a.src.inboundCount;
      })
      .slice(0, 3);

    for (const { src, shared } of rankedSources) {
      const candidateKey = buildOpportunityCandidateKey(
        graph.websiteId,
        src.normalizedUrl,
        dest.normalizedUrl
      );
      if (seenPairs.has(candidateKey)) continue;
      seenPairs.add(candidateKey);

      const cleanTitle = sanitizeInternalLinkSingleLine(dest.title, 90);
      const suggestedAnchor =
        cleanTitle && cleanTitle !== dest.normalizedUrl && !GENERIC_ANCHORS.has(cleanTitle.toLowerCase())
          ? cleanTitle.split(/\s*[|–—-]\s*/)[0].trim().slice(0, 72)
          : shared.slice(0, 3).join(' ') || 'related resource';

      const priority = scoreInternalLinkOpportunity({
        sourceNode: src,
        destinationNode: dest,
        sharedTerms: shared,
        existingAnchorNormalizedSet: destAnchorsSet,
        candidateAnchor: suggestedAnchor,
      });

      const existingRec = recByPair.get(candidateKey) || null;
      const evidenceSources = Array.from(
        new Set([...src.sourceModules, ...dest.sourceModules, 'link_graph'])
      );
      const limitations: string[] = [];
      if (graph.coverageStatus !== 'complete') {
        limitations.push(
          `Observed under ${graph.coverageStatus} crawl coverage (${graph.summary.crawledPagesCount}/${graph.summary.totalCatalogPages} pages crawled).`
        );
      }
      if (!src.crawlObserved) {
        limitations.push('Source page body copy has not been fetched yet; inspect snippet before finalizing placement.');
      }

      candidates.push({
        candidateKey,
        websiteId: graph.websiteId,
        sourceUrl: src.normalizedUrl,
        sourceTitle: src.title,
        sourceEntityType: src.entityType,
        destinationUrl: dest.normalizedUrl,
        destinationTitle: dest.title,
        destinationEntityType: dest.entityType,
        suggestedAnchor,
        placementSummary: `Add contextual link to "${cleanTitle}" inside relevant body section of "${src.title}".`,
        topicalRelevanceReason:
          shared.length > 0
            ? `Shared topical concepts (${shared.slice(0, 4).join(', ')}) connect "${src.title}" with "${dest.title}".`
            : `Strengthens crawl path from "${src.title}" to underlinked destination "${dest.title}".`,
        sharedTerms: shared.slice(0, 6),
        priority,
        evidenceSources,
        limitations,
        existingRecommendationId: existingRec?.id ?? null,
        existingStatus: existingRec?.status ?? null,
      });
    }
  }

  return candidates
    .sort((a, b) => b.priority.totalScore - a.priority.totalScore)
    .slice(0, Math.max(1, Math.min(60, limit)));
}

export function insertContextualInternalLink(params: {
  markdown: string;
  anchorText: string;
  destinationUrl: string;
  originalParagraph?: string;
  proposedParagraph?: string;
}): { markdown: string; html: string } {
  const safeUrl = sanitizeUrl(params.destinationUrl);
  if (!safeUrl) {
    throw new Error('Destination URL must be a valid http(s) URL.');
  }
  const cleanAnchor = sanitizeInternalLinkSingleLine(params.anchorText, 120);
  if (!cleanAnchor) {
    throw new Error('Anchor text is required.');
  }

  const linkMd = `[${cleanAnchor}](${safeUrl})`;
  let nextMd = String(params.markdown || '').trim();
  const origPara = String(params.originalParagraph || '').trim();
  const propPara = String(params.proposedParagraph || '').trim();

  if (propPara) {
    const ensuredProp = propPara.includes(safeUrl) ? propPara : `${propPara} (${linkMd})`;
    if (origPara && nextMd.includes(origPara)) {
      nextMd = nextMd.replace(origPara, ensuredProp);
    } else if (!nextMd) {
      nextMd = ensuredProp;
    } else if (!nextMd.includes(safeUrl)) {
      nextMd = `${nextMd}\n\n${ensuredProp}`;
    }
  } else if (!nextMd) {
    nextMd = `Learn more in our guide on ${linkMd}.`;
  } else if (!nextMd.includes(safeUrl)) {
    const idx = nextMd.toLowerCase().indexOf(cleanAnchor.toLowerCase());
    if (idx >= 0) {
      const prefix = nextMd.slice(0, idx);
      const insideHeadingOrLink = /(?:^|\n)#{1,6}\s[^\n]*$|\[[^\]]*$/.test(prefix);
      if (!insideHeadingOrLink) {
        const matchedSlice = nextMd.slice(idx, idx + cleanAnchor.length);
        nextMd = `${prefix}[${matchedSlice}](${safeUrl})${nextMd.slice(idx + cleanAnchor.length)}`;
      } else {
        nextMd = `${nextMd}\n\nRelated resource: ${linkMd}.`;
      }
    } else {
      nextMd = `${nextMd}\n\nRelated resource: ${linkMd}.`;
    }
  }

  const html = sanitizeArticleHtml(markdownToSafeHtml(nextMd));
  return { markdown: nextMd, html };
}

export function computeInternalLinkApprovalHash(input: {
  destinationUrl: string;
  anchorText: string;
  contextSnippet?: string;
  proposedContentMarkdown: string;
}): string {
  const payload = JSON.stringify({
    destinationUrl: normalizeInternalUrl(input.destinationUrl) || input.destinationUrl.trim(),
    anchorText: sanitizeInternalLinkSingleLine(input.anchorText, 240),
    contextSnippet: String(input.contextSnippet || '').trim(),
    proposedContentMarkdown: String(input.proposedContentMarkdown || '').trim(),
  });
  let hash = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `ilh_${(hash >>> 0).toString(16).padStart(8, '0')}_${payload.length.toString(36)}`;
}

export function computeInternalLinkDiffSummary(originalText: string, proposedText: string) {
  return computeContentDiffLines(originalText || '', proposedText || '');
}

export function buildInternalLinkWordPressDraftPreview(params: {
  recommendation: InternalLinkRecommendation;
  website: Website | null;
  wpConnection: WpConnection | null;
}) {
  const { recommendation, website, wpConnection } = params;
  const safeHtml = sanitizeArticleHtml(
    recommendation.proposedContentHtml ||
      markdownToSafeHtml(
        recommendation.proposedContentMarkdown || recommendation.contextSnippet
      )
  );
  return {
    recommendationId: recommendation.id,
    wpLivePublishingEnabled: false as const,
    publicationMode: 'draft_package_only' as const,
    targetWebsite: {
      id: website?.id ?? recommendation.websiteId,
      name: website?.name ?? recommendation.websiteName,
      url: website?.url ?? recommendation.sourceUrl,
      wpConnected: wpConnection?.status === 'connected',
      wpSiteUrl: wpConnection?.siteUrl || '',
      seoPlugin: wpConnection?.seoPlugin || 'none',
    },
    sourceUrl: recommendation.sourceUrl,
    destinationUrl: recommendation.destinationUrl,
    anchorText: recommendation.anchorText,
    approved: recommendation.humanApproved,
    isAppliedOnLiveSite: false as const,
    originalContentSnapshot: recommendation.originalContentSnapshot,
    proposedContentMarkdown: recommendation.proposedContentMarkdown,
    proposedContentHtml: safeHtml,
    notice:
      'Live WordPress publishing is disabled by safety policy. Copy or export this sanitized draft snippet to apply on your site manually; RankPilot marks live verification only if a subsequent crawl confirms the link.',
  };
}

function escapeCsvCell(val: unknown): string {
  const raw = String(val ?? '').replace(/\r?\n/g, ' ');
  const trimmedStart = raw.replace(/^\s+/, '');
  const formulaSafe = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${raw}` : raw;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

export function buildInternalLinksCsv(recs: InternalLinkRecommendation[]): string {
  const headers = [
    'Website',
    'Status',
    'Priority Tier',
    'Score',
    'Source URL',
    'Destination URL',
    'Anchor Text',
    'Human Approved',
    'Live Crawl Verified',
    'Suggested Placement',
    'Context Snippet',
  ];
  const rows = recs.map((r) => [
    r.websiteDomain || r.websiteName,
    INTERNAL_LINK_STATUS_META[r.status]?.label || r.status,
    r.priorityTier,
    r.opportunityScore,
    r.sourceUrl,
    r.destinationUrl,
    r.anchorText,
    r.humanApproved ? 'Yes' : 'No',
    r.isAppliedOnLiveSite ? 'Yes' : 'No',
    r.suggestedPlacement,
    r.contextSnippet,
  ]);
  return [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ].join('\n');
}

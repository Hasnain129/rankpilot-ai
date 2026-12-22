import type {
  ArticleSearchIntent,
  ArticleType,
  CompetitorAnalysis,
  ContentCalendarItem,
  ContentGapAnalysis,
  ContentGapAnalysisSummary,
  ContentGapCompetitorEvidence,
  ContentGapCoverageScore,
  ContentGapCoverageState,
  ContentGapCrawlCoverageStatus,
  ContentGapDataFreshness,
  ContentGapEvidenceBasis,
  ContentGapExistingPage,
  ContentGapItem,
  ContentGapPriorityTier,
  ContentGapRecommendation,
  ContentGapScoreDimension,
  ContentGapStrategyHorizon,
  ContentGapType,
  ContentRefreshTask,
  GscHistoricalSnapshot,
  GscSnapshot,
  InternalLinkGraphAnalysis,
  InternalLinkRecommendation,
  KeywordProject,
  SeoArticle,
  SeoAudit,
  SiteCrawl,
  TopicCluster,
  TopicClusterInternalLinkStatus,
  TopicClusterSupportingPage,
  TrackedKeyword,
  Website,
  WpEntity,
} from '../types';
import { normalizeInternalUrl } from './internalLinking';

export const CONTENT_GAP_SCORE_LABEL = 'RankPilot AI Internal Content Coverage Indicator';

export const CONTENT_GAP_SCORE_DISCLAIMER =
  'Internal RankPilot heuristic computed from saved workspace records. This is NOT an official Google topical authority score, Domain Authority, or ranking factor.';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'about', 'what',
  'when', 'where', 'which', 'how', 'why', 'into', 'over', 'more', 'most', 'some',
  'such', 'only', 'also', 'very', 'just', 'best', 'guide', 'tips', 'using', 'used',
  'will', 'can', 'our', 'you', 'are', 'was', 'were', 'has', 'have', 'had', 'not',
  'but', 'all', 'any', 'one', 'two', 'new', 'top', 'get', 'make', 'way', 'page',
  'post', 'blog', 'home', 'site', 'web', 'online', 'free', 'www', 'http', 'https',
]);

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions?/gi,
  /disregard\s+(all\s+)?(previous|prior|above|system)/gi,
  /reveal\s+(your|the)\s+(system\s+prompt|api\s+key|secret|instructions?)/gi,
  /<\s*\/?\s*(system|assistant|user|prompt|instruction|untrusted_[^>]*)\s*>/gi,
  /\[\s*INST\s*\]|\[\s*\/INST\s*\]/gi,
  /act\s+as\s+(a\s+)?(developer|admin|system|root)/gi,
  /override\s+(safety|security|rules?)/gi,
];

export function sanitizeContentGapText(raw: unknown, maxLen = 240): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/javascript:/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function stripContentGapPromptInjection(raw: unknown, maxLen = 300): string {
  let clean = sanitizeContentGapText(raw, Math.max(maxLen * 2, 600));
  for (const rx of PROMPT_INJECTION_PATTERNS) {
    clean = clean.replace(rx, '[redacted]');
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function safeCsvCell(raw: unknown): string {
  const str = String(raw ?? '').replace(/\r?\n/g, ' ').trim();
  const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  const escaped = neutralized.replace(/"/g, '""');
  return `"${escaped}"`;
}

export function normalizeTopicKey(raw: string): string {
  const cleaned = sanitizeContentGapText(raw, 200)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'untitled topic';
}

export function tokenizeTopic(raw: string): string[] {
  const cleaned = sanitizeContentGapText(raw, 300)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return Array.from(new Set(tokens));
}

export function computeTopicSimilarity(a: string, b: string): number {
  const normA = normalizeTopicKey(a);
  const normB = normalizeTopicKey(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const tokensA = tokenizeTopic(a);
  const tokensB = tokenizeTopic(b);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const setB = new Set(tokensB);
  let overlap = 0;
  for (const t of tokensA) {
    if (setB.has(t)) overlap += 1;
  }
  const union = new Set([...tokensA, ...tokensB]).size;
  return union === 0 ? 0 : overlap / union;
}

export function inferSearchIntentFromText(text: string): ArticleSearchIntent {
  const lower = String(text || '').toLowerCase();
  if (/\b(buy|price|pricing|cost|quote|shop|order|discount|deal|for sale)\b/.test(lower)) {
    return 'transactional';
  }
  if (/\b(best|top|compare|comparison|vs|versus|review|reviews|alternative|alternatives)\b/.test(lower)) {
    return 'commercial';
  }
  if (/\b(login|contact|support|careers|address|phone)\b/.test(lower)) {
    return 'navigational';
  }
  return 'informational';
}

export function inferArticleTypeFromTopic(
  text: string,
  intent?: ArticleSearchIntent | string,
  isPillar = false
): ArticleType {
  if (isPillar) return 'pillar_content';
  const lower = String(text || '').toLowerCase();
  const resolvedIntent = String(intent || inferSearchIntentFromText(text)).toLowerCase();
  if (/\b(vs|versus|compare|comparison)\b/.test(lower)) return 'product_comparison';
  if (/\b(review|reviews)\b/.test(lower)) return 'product_review';
  if (/\b(how to|step by step|tutorial|walkthrough|fitting)\b/.test(lower)) return 'how_to_guide';
  if (/\b(list|top \d+|best \d+|ideas|examples)\b/.test(lower)) return 'listicle';
  if (/\b(pillar|complete guide|ultimate guide|handbook|everything about)\b/.test(lower)) return 'pillar_content';
  if (resolvedIntent === 'transactional' || resolvedIntent === 'commercial' || /\b(buying guide|buy|shop)\b/.test(lower)) {
    return 'buying_guide';
  }
  return 'blog_post';
}

export function priorityTierFromScore(score: number): ContentGapPriorityTier {
  if (score >= 78) return 'Critical';
  if (score >= 58) return 'High';
  if (score >= 38) return 'Medium';
  return 'Low';
}

export function normalizeStrategyHorizon(raw: unknown): ContentGapStrategyHorizon {
  if (raw === '30d' || raw === '60d' || raw === '90d') return raw;
  return '30d';
}

function getTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'object' && val !== null) {
    if ('toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
      return (val as { toMillis: () => number }).toMillis();
    }
    if ('seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
      return (val as { seconds: number }).seconds * 1000;
    }
  }
  return 0;
}

export function determineWorkspaceDataFreshness(
  timestamps: Array<unknown>,
  nowMs = Date.now()
): ContentGapDataFreshness {
  let latest = 0;
  for (const ts of timestamps) {
    const ms = getTimestampMs(ts);
    if (ms > latest) latest = ms;
  }
  if (!latest) return 'unknown';
  const ageDays = (nowMs - latest) / (1000 * 60 * 60 * 24);
  if (ageDays <= 7) return 'fresh';
  if (ageDays <= 30) return 'recent';
  return 'stale';
}

function titleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const seg = parsed.pathname.split('/').filter(Boolean).pop() || '';
    if (!seg) return parsed.hostname;
    return seg
      .replace(/[-_]+/g, ' ')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/\b\w/g, (m) => m.toUpperCase())
      .slice(0, 120);
  } catch {
    return sanitizeContentGapText(url, 120);
  }
}

export function computeClusterCoverageMetrics(params: {
  pillarPageUrl: string | null;
  pillarPageStatus: TopicCluster['pillarPageStatus'];
  supportingPages: TopicClusterSupportingPage[];
}): {
  coverageState: ContentGapCoverageState;
  coverageRatio: number;
  missingTopics: string[];
  internalLinkStatus: TopicClusterInternalLinkStatus;
} {
  const { pillarPageUrl, pillarPageStatus, supportingPages } = params;
  const totalSupporting = supportingPages.length;
  const linkedToPillarCount = supportingPages.filter((sp) => sp.outgoingToPillar).length;
  const pillarToSupportingCount = supportingPages.filter((sp) => sp.outgoingFromPillar).length;
  const missingInternalLinksCount = supportingPages.filter(
    (sp) => !sp.outgoingToPillar || !sp.outgoingFromPillar
  ).length;

  const missingTopics = supportingPages
    .filter((sp) => sp.coverageState === 'missing' || sp.coverageState === 'unknown')
    .map((sp) => sp.topic)
    .slice(0, 30);

  const units: Array<ContentGapCoverageState> = [
    pillarPageStatus === 'verified_existing' && pillarPageUrl
      ? 'covered'
      : pillarPageStatus === 'unknown'
      ? 'unknown'
      : 'missing',
    ...supportingPages.map((sp) => sp.coverageState),
  ];

  const coveredCount = units.filter((u) => u === 'covered').length;
  const partialCount = units.filter((u) => u === 'partially_covered').length;
  const missingCount = units.filter((u) => u === 'missing').length;
  const unknownCount = units.filter((u) => u === 'unknown').length;
  const knownTotal = coveredCount + partialCount + missingCount;

  let coverageState: ContentGapCoverageState = 'unknown';
  let coverageRatio = 0;

  if (knownTotal === 0 && unknownCount > 0) {
    coverageState = 'unknown';
    coverageRatio = 0;
  } else {
    coverageRatio = Math.round(((coveredCount + partialCount * 0.5) / Math.max(1, units.length)) * 100);
    if (coveredCount === units.length && units.length > 0) {
      coverageState = 'covered';
    } else if (coveredCount > 0 || partialCount > 0) {
      coverageState = 'partially_covered';
    } else if (missingCount > 0) {
      coverageState = 'missing';
    } else {
      coverageState = 'unknown';
    }
  }

  return {
    coverageState,
    coverageRatio,
    missingTopics,
    internalLinkStatus: {
      totalSupporting,
      linkedToPillarCount,
      pillarToSupportingCount,
      missingInternalLinksCount,
    },
  };
}

export function detectDuplicatesAndOverlaps(params: {
  topic: string;
  primaryKeyword: string;
  existingPages: ContentGapExistingPage[];
  articles?: SeoArticle[];
  calendarItems?: ContentCalendarItem[];
  otherClusters?: TopicCluster[];
}): string[] {
  const warnings: string[] = [];
  const probe = params.primaryKeyword || params.topic;
  if (!probe) return warnings;

  for (const page of params.existingPages) {
    const sim = Math.max(
      computeTopicSimilarity(probe, page.title),
      page.primaryKeyword ? computeTopicSimilarity(probe, page.primaryKeyword) : 0
    );
    if (sim >= 0.6) {
      warnings.push(
        `Existing page overlap: "${sanitizeContentGapText(page.title, 80)}" (${page.url}) matches ${Math.round(sim * 100)}%.`
      );
      break;
    }
  }

  for (const art of params.articles || []) {
    const sim = Math.max(
      computeTopicSimilarity(probe, art.title),
      computeTopicSimilarity(probe, art.primaryKeyword || '')
    );
    if (sim >= 0.6) {
      warnings.push(
        `Article Writer draft overlap: "${sanitizeContentGapText(art.title, 80)}" (${art.editorialStatus || art.status}).`
      );
      break;
    }
  }

  for (const item of params.calendarItems || []) {
    const sim = Math.max(
      computeTopicSimilarity(probe, item.title),
      computeTopicSimilarity(probe, item.primaryKeyword || '')
    );
    if (sim >= 0.6) {
      warnings.push(
        `Calendar item overlap: "${sanitizeContentGapText(item.title, 80)}" (${item.plannedDate}).`
      );
      break;
    }
  }

  for (const cl of params.otherClusters || []) {
    const sim = Math.max(
      computeTopicSimilarity(probe, cl.primaryKeyword),
      computeTopicSimilarity(probe, cl.name)
    );
    if (sim >= 0.72) {
      warnings.push(`Cluster overlap: "${sanitizeContentGapText(cl.name, 80)}".`);
      break;
    }
  }

  return Array.from(new Set(warnings)).slice(0, 8);
}

export function computeInternalCoverageScore(params: {
  clusters: Array<Pick<TopicCluster, 'coverageState' | 'coverageRatio' | 'internalLinkStatus' | 'supportingPages'>>;
  totalTrackedOrResearchedKeywords: number;
  coveredKeywordCount: number;
  totalExistingPages: number;
  staleOrRefreshPendingCount: number;
  coverageStatus: ContentGapCrawlCoverageStatus;
}): ContentGapCoverageScore {
  const {
    clusters,
    totalTrackedOrResearchedKeywords,
    coveredKeywordCount,
    totalExistingPages,
    staleOrRefreshPendingCount,
    coverageStatus,
  } = params;

  const clusterAvg =
    clusters.length > 0
      ? Math.round(clusters.reduce((s, c) => s + (c.coverageRatio || 0), 0) / clusters.length)
      : 0;
  const clusterBreadthScore = Math.round((clusterAvg / 100) * 30);

  const kwRatio =
    totalTrackedOrResearchedKeywords > 0
      ? Math.min(1, coveredKeywordCount / totalTrackedOrResearchedKeywords)
      : 0;
  const kwScore = Math.round(kwRatio * 25);

  const depthPenalty = Math.min(15, staleOrRefreshPendingCount * 3);
  const depthRaw = totalExistingPages > 0 ? Math.min(25, Math.round((totalExistingPages / 12) * 25)) : 0;
  const contentDepthScore = Math.max(0, depthRaw - Math.round(depthPenalty / 2));

  const totalSup = clusters.reduce((s, c) => s + (c.internalLinkStatus?.totalSupporting || 0), 0);
  const linkedSup = clusters.reduce((s, c) => s + (c.internalLinkStatus?.linkedToPillarCount || 0), 0);
  const linkRatio = totalSup > 0 ? linkedSup / totalSup : totalExistingPages >= 3 ? 0.3 : 0;
  const linkScore = Math.round(linkRatio * 20);

  const dimensions: ContentGapScoreDimension[] = [
    {
      key: 'cluster_breadth',
      label: 'Cluster Breadth',
      score: clusterBreadthScore,
      maxScore: 30,
      weightPct: 30,
      observedBasis:
        clusters.length > 0
          ? `${clusters.length} topic cluster(s) with average ${clusterAvg}% observed coverage.`
          : 'No topic clusters evaluated yet.',
      missingDataPenaltyNote:
        coverageStatus !== 'complete'
          ? `Crawl coverage is ${coverageStatus}; unverified topics are marked unknown.`
          : undefined,
    },
    {
      key: 'keyword_alignment',
      label: 'Keyword Alignment',
      score: kwScore,
      maxScore: 25,
      weightPct: 25,
      observedBasis:
        totalTrackedOrResearchedKeywords > 0
          ? `${coveredKeywordCount}/${totalTrackedOrResearchedKeywords} researched/tracked keywords matched.`
          : 'No Keyword Research or tracked keywords available.',
    },
    {
      key: 'content_depth',
      label: 'Content Depth & Freshness',
      score: contentDepthScore,
      maxScore: 25,
      weightPct: 25,
      observedBasis: `${totalExistingPages} verified content asset(s), ${staleOrRefreshPendingCount} active refresh task(s).`,
    },
    {
      key: 'internal_linking',
      label: 'Internal Linking',
      score: linkScore,
      maxScore: 20,
      weightPct: 20,
      observedBasis:
        totalSup > 0
          ? `${linkedSup}/${totalSup} supporting pages linked to cluster pillar.`
          : 'Run Internal Linking analysis for exact cluster link measurements.',
    },
  ];

  const overallScore = Math.max(0, Math.min(100, dimensions.reduce((s, d) => s + d.score, 0)));
  const knownLimitations = [CONTENT_GAP_SCORE_DISCLAIMER];
  if (coverageStatus !== 'complete') {
    knownLimitations.push(
      `Site crawl status is "${coverageStatus}" — incomplete coverage may cause unknown topics.`
    );
  }
  const confidence: 'high' | 'medium' | 'low' =
    coverageStatus === 'complete' && totalTrackedOrResearchedKeywords > 0 && clusters.length > 0
      ? 'high'
      : totalExistingPages >= 2
      ? 'medium'
      : 'low';

  return {
    overallScore,
    indicatorLabel: CONTENT_GAP_SCORE_LABEL,
    isOfficialGoogleMetric: false,
    disclaimer: CONTENT_GAP_SCORE_DISCLAIMER,
    confidence,
    dimensions,
    knownLimitations,
  };
}

export function mergeTwoClustersData(
  primary: TopicCluster,
  secondary: TopicCluster,
  mergedName?: string
): Omit<TopicCluster, 'id' | 'ownerId' | 'createdAt' | 'updatedAt' | 'revision'> {
  const seenKeys = new Set<string>();
  const combinedSupporting: TopicClusterSupportingPage[] = [];

  for (const sp of [...primary.supportingPages, ...secondary.supportingPages]) {
    const key = normalizeTopicKey(sp.primaryKeyword || sp.topic);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    combinedSupporting.push(sp);
  }

  const secPillarKey = normalizeTopicKey(secondary.primaryKeyword || secondary.pillarTopic);
  const primPillarKey = normalizeTopicKey(primary.primaryKeyword || primary.pillarTopic);
  if (secPillarKey !== primPillarKey && !seenKeys.has(secPillarKey)) {
    combinedSupporting.push({
      id: `sp_${secPillarKey.replace(/\s+/g, '_').slice(0, 32)}`,
      topic: secondary.pillarTopic,
      primaryKeyword: secondary.primaryKeyword,
      searchIntent: secondary.searchIntent,
      coverageState: secondary.pillarPageUrl ? 'covered' : secondary.coverageState,
      evidenceBasis: 'content_pipeline',
      existingUrl: secondary.pillarPageUrl,
      existingTitle: secondary.pillarPageTitle,
      linkedArticleId: null,
      linkedCalendarItemId: null,
      incomingInternalLinks: null,
      outgoingToPillar: false,
      outgoingFromPillar: false,
      recommendedAction: secondary.pillarPageUrl
        ? `Link merged pillar page into "${primary.name}"`
        : 'Create or map supporting content',
    });
  }

  const metrics = computeClusterCoverageMetrics({
    pillarPageUrl: primary.pillarPageUrl || secondary.pillarPageUrl,
    pillarPageStatus: primary.pillarPageUrl
      ? primary.pillarPageStatus
      : secondary.pillarPageUrl
      ? secondary.pillarPageStatus
      : primary.pillarPageStatus,
    supportingPages: combinedSupporting,
  });

  const finalName = sanitizeContentGapText(
    mergedName || `${primary.name} & ${secondary.name}`,
    180
  );

  return {
    websiteId: primary.websiteId,
    websiteName: primary.websiteName,
    websiteDomain: primary.websiteDomain,
    analysisId: primary.analysisId || secondary.analysisId,
    clusterKey: `cl_${normalizeTopicKey(finalName).replace(/\s+/g, '_').slice(0, 120)}`,
    idempotencyKey: primary.idempotencyKey || '',
    name: finalName,
    pillarTopic: primary.pillarTopic,
    primaryKeyword: primary.primaryKeyword,
    secondaryKeywords: Array.from(
      new Set([...primary.secondaryKeywords, ...secondary.secondaryKeywords])
    ).slice(0, 20),
    searchIntent: primary.searchIntent,
    coverageState: metrics.coverageState,
    coverageRatio: metrics.coverageRatio,
    pillarPageUrl: primary.pillarPageUrl || secondary.pillarPageUrl,
    pillarPageTitle: primary.pillarPageTitle || secondary.pillarPageTitle,
    pillarPageStatus: primary.pillarPageUrl ? primary.pillarPageStatus : secondary.pillarPageStatus,
    supportingPages: combinedSupporting.slice(0, 40),
    subtopics: combinedSupporting.map((s) => s.topic).slice(0, 30),
    missingTopics: metrics.missingTopics,
    internalLinkStatus: metrics.internalLinkStatus,
    duplicateWarnings: Array.from(
      new Set([...primary.duplicateWarnings, ...secondary.duplicateWarnings])
    ).slice(0, 12),
    evidenceSources: Array.from(
      new Set([...primary.evidenceSources, ...secondary.evidenceSources])
    ).slice(0, 15),
    origin: 'merged',
    humanApproved: false,
    approvedByUid: null,
    approvedByEmail: null,
    approvedAt: null,
  };
}

export interface AnalyzeWorkspaceContentCoverageInput {
  website: Website;
  crawls?: SiteCrawl[];
  audits?: SeoAudit[];
  wpEntities?: WpEntity[];
  articles?: SeoArticle[];
  calendarItems?: ContentCalendarItem[];
  keywordProjects?: KeywordProject[];
  trackedKeywords?: TrackedKeyword[];
  gscSnapshots?: GscSnapshot[];
  gscHistoricalSnapshots?: GscHistoricalSnapshot[];
  refreshTasks?: ContentRefreshTask[];
  linkGraphs?: InternalLinkGraphAnalysis[];
  linkRecommendations?: InternalLinkRecommendation[];
  competitors?: CompetitorAnalysis[];
  freshCompetitorEvidence?: ContentGapCompetitorEvidence[];
  nowIso?: string;
}

export interface AnalyzeWorkspaceContentCoverageResult {
  coverageStatus: ContentGapCrawlCoverageStatus;
  crawlPagesScanned: number;
  dataFreshness: ContentGapDataFreshness;
  analyzedAt: string;
  limitations: string[];
  coverageScore: ContentGapCoverageScore;
  summary: ContentGapAnalysisSummary;
  existingPages: ContentGapExistingPage[];
  gaps: ContentGapItem[];
  competitorEvidence: ContentGapCompetitorEvidence[];
  clusters: Array<Omit<TopicCluster, 'id' | 'ownerId' | 'createdAt' | 'updatedAt' | 'revision'>>;
}

export function analyzeWorkspaceContentCoverage(
  input: AnalyzeWorkspaceContentCoverageInput
): AnalyzeWorkspaceContentCoverageResult {
  const {
    website,
    crawls = [],
    audits = [],
    wpEntities = [],
    articles = [],
    calendarItems = [],
    keywordProjects = [],
    trackedKeywords = [],
    gscSnapshots = [],
    gscHistoricalSnapshots = [],
    refreshTasks = [],
    linkGraphs = [],
    competitors = [],
    freshCompetitorEvidence = [],
  } = input;

  const analyzedAt = input.nowIso || new Date().toISOString();
  const nowMs = Date.parse(analyzedAt) || Date.now();
  const rootUrl = normalizeInternalUrl(website.url) || website.url;

  const sourceModulesUsed: string[] = ['websites'];
  const missingModules: string[] = [];
  const limitations: string[] = [];
  const freshnessTimestamps: unknown[] = [];

  const latestCrawl = crawls[0] || null;
  const latestLinkGraph = linkGraphs[0] || null;
  const latestHistGsc = gscHistoricalSnapshots[0] || null;
  const latestLegacyGsc = gscSnapshots[0] || null;

  const crawlPagesScanned = latestCrawl ? Math.max(latestCrawl.pagesCrawled || 0, latestCrawl.pages?.length || 0) : 0;

  let coverageStatus: ContentGapCrawlCoverageStatus = 'not_crawled';
  if (latestCrawl && Array.isArray(latestCrawl.pages) && latestCrawl.pages.length > 0) {
    sourceModulesUsed.push('siteCrawls');
    freshnessTimestamps.push(latestCrawl.createdAt);
    const isComplete =
      latestCrawl.pages.length >= 10 ||
      (latestCrawl.pagesCrawled > 0 && latestCrawl.pages.length + 1 >= latestCrawl.pagesCrawled);
    coverageStatus = isComplete ? 'complete' : 'partial';
    if (!isComplete) {
      limitations.push(
        `Latest site crawl captured ${latestCrawl.pages.length} page(s); uncovered topics may be incomplete.`
      );
    }
  } else if (wpEntities.length > 0 || audits.length > 0) {
    coverageStatus = 'catalog_only';
    limitations.push(
      'No multi-page Site Crawl saved yet. Only catalog/audit metadata is available; absent topics are marked Unknown.'
    );
  } else {
    coverageStatus = 'not_crawled';
    missingModules.push('siteCrawls');
    limitations.push(
      'Site crawl has not been run yet — uncovered topics are labeled Unknown, never confirmed Missing.'
    );
  }

  // Index existing verified pages
  const pageMap = new Map<string, ContentGapExistingPage>();
  const upsertPage = (entry: ContentGapExistingPage) => {
    const key = entry.normalizedUrl || entry.url;
    const prev = pageMap.get(key);
    if (!prev) {
      pageMap.set(key, entry);
      return;
    }
    pageMap.set(key, {
      ...prev,
      title: prev.title || entry.title,
      wordCount: Math.max(prev.wordCount, entry.wordCount),
      primaryKeyword: prev.primaryKeyword || entry.primaryKeyword,
      inboundInternalLinks: entry.inboundInternalLinks ?? prev.inboundInternalLinks,
      outboundInternalLinks: entry.outboundInternalLinks ?? prev.outboundInternalLinks,
      clicks: entry.clicks ?? prev.clicks,
      impressions: entry.impressions ?? prev.impressions,
      avgPosition: entry.avgPosition ?? prev.avgPosition,
      lastSeenAt: entry.lastSeenAt || prev.lastSeenAt,
    });
  };

  if (latestCrawl) {
    for (const p of latestCrawl.pages || []) {
      const norm = normalizeInternalUrl(p.url, rootUrl);
      if (!norm) continue;
      upsertPage({
        url: p.url,
        normalizedUrl: norm,
        title: stripContentGapPromptInjection(p.title || titleFromUrl(p.url), 160),
        source: 'crawl',
        wordCount: Number(p.wordCount || 0),
        primaryKeyword: '',
        status: p.httpStatus ? String(p.httpStatus) : undefined,
        inboundInternalLinks: null,
        outboundInternalLinks: null,
        clicks: null,
        impressions: null,
        avgPosition: null,
      });
    }
  }

  if (audits.length > 0) {
    sourceModulesUsed.push('seoAudits');
    for (const a of audits) {
      freshnessTimestamps.push(a.createdAt);
      const norm = normalizeInternalUrl(a.url, rootUrl);
      if (!norm) continue;
      upsertPage({
        url: a.url,
        normalizedUrl: norm,
        title: stripContentGapPromptInjection(a.title || titleFromUrl(a.url), 160),
        source: 'audit',
        wordCount: Number(a.wordCount || 0),
        primaryKeyword: '',
        inboundInternalLinks: null,
        outboundInternalLinks: null,
        clicks: null,
        impressions: null,
        avgPosition: null,
      });
    }
  } else {
    missingModules.push('seoAudits');
  }

  if (wpEntities.length > 0) {
    sourceModulesUsed.push('wpEntities');
    for (const e of wpEntities) {
      freshnessTimestamps.push(e.updatedAt || e.createdAt);
      const norm = normalizeInternalUrl(e.url, rootUrl);
      if (!norm) continue;
      const combinedDesc = `${e.description || ''} ${e.shortDescription || ''}`.trim();
      const approxWords = combinedDesc ? combinedDesc.split(/\s+/).filter(Boolean).length : 0;
      upsertPage({
        url: e.url,
        normalizedUrl: norm,
        title: stripContentGapPromptInjection(e.title || titleFromUrl(e.url), 160),
        source: 'wp_catalog',
        wordCount: approxWords,
        primaryKeyword: sanitizeContentGapText(e.focusKeyword || '', 120),
        status: e.status,
        inboundInternalLinks: null,
        outboundInternalLinks: null,
        clicks: null,
        impressions: null,
        avgPosition: null,
      });
    }
  } else {
    missingModules.push('wpEntities');
  }

  if (articles.length > 0) {
    sourceModulesUsed.push('articles');
    for (const art of articles) {
      freshnessTimestamps.push(art.updatedAt || art.createdAt);
      if (art.editorialStatus === 'Published') {
        const slugPart =
          art.seoMetadata?.slug || normalizeTopicKey(art.title).replace(/\s+/g, '-');
        const rawUrl = `https://${website.domain}/${slugPart}`;
        const norm = normalizeInternalUrl(rawUrl, rootUrl) || rawUrl;
        upsertPage({
          url: rawUrl,
          normalizedUrl: norm,
          title: sanitizeContentGapText(art.title, 160),
          source: 'article',
          wordCount: Number(art.wordCount || 0),
          primaryKeyword: sanitizeContentGapText(art.primaryKeyword || '', 120),
          status: art.editorialStatus,
          inboundInternalLinks: null,
          outboundInternalLinks: null,
          clicks: null,
          impressions: null,
          avgPosition: null,
        });
      }
    }
  }

  const linkNodeByUrl = new Map<string, { incoming: number; outgoing: number }>();
  if (latestLinkGraph) {
    sourceModulesUsed.push('internalLinkGraphs');
    freshnessTimestamps.push(latestLinkGraph.updatedAt || latestLinkGraph.analyzedAt);
    for (const n of latestLinkGraph.nodes || []) {
      const norm = normalizeInternalUrl(n.url, rootUrl);
      if (!norm) continue;
      linkNodeByUrl.set(norm, { incoming: n.inboundCount, outgoing: n.outboundCount });
      const existing = pageMap.get(norm);
      if (existing) {
        existing.inboundInternalLinks = n.inboundCount;
        existing.outboundInternalLinks = n.outboundCount;
      }
    }
  } else {
    missingModules.push('internalLinkGraphs');
  }

  const gscQueryStats = new Map<string, { clicks: number; impressions: number; position: number }>();
  if (latestHistGsc) {
    sourceModulesUsed.push('gscHistoricalSnapshots');
    freshnessTimestamps.push(latestHistGsc.createdAt || latestHistGsc.dateRangeEnd);
    for (const p of latestHistGsc.topPages || []) {
      const norm = normalizeInternalUrl(p.page, rootUrl);
      if (!norm) continue;
      upsertPage({
        url: p.page,
        normalizedUrl: norm,
        title: titleFromUrl(p.page),
        source: 'gsc',
        wordCount: 0,
        primaryKeyword: '',
        inboundInternalLinks: null,
        outboundInternalLinks: null,
        clicks: p.clicks,
        impressions: p.impressions,
        avgPosition: p.position,
      });
    }
    for (const q of latestHistGsc.topQueries || []) {
      const key = normalizeTopicKey(q.query);
      gscQueryStats.set(key, { clicks: q.clicks, impressions: q.impressions, position: q.position });
    }
  } else if (latestLegacyGsc) {
    sourceModulesUsed.push('gscSnapshots');
    freshnessTimestamps.push(latestLegacyGsc.createdAt || latestLegacyGsc.dateRangeEnd);
    for (const p of latestLegacyGsc.topPages || []) {
      const norm = normalizeInternalUrl(p.page, rootUrl);
      if (!norm) continue;
      upsertPage({
        url: p.page,
        normalizedUrl: norm,
        title: titleFromUrl(p.page),
        source: 'gsc',
        wordCount: 0,
        primaryKeyword: '',
        inboundInternalLinks: null,
        outboundInternalLinks: null,
        clicks: p.clicks,
        impressions: p.impressions,
        avgPosition: p.position,
      });
    }
    for (const q of latestLegacyGsc.topQueries || []) {
      const key = normalizeTopicKey(q.query);
      gscQueryStats.set(key, { clicks: q.clicks, impressions: q.impressions, position: q.position });
    }
  } else {
    missingModules.push('gscSnapshots');
  }

  if (keywordProjects.length > 0) sourceModulesUsed.push('keywordProjects');
  else missingModules.push('keywordProjects');
  if (trackedKeywords.length > 0) sourceModulesUsed.push('trackedKeywords');
  if (calendarItems.length > 0) sourceModulesUsed.push('contentCalendarItems');
  if (refreshTasks.length > 0) sourceModulesUsed.push('contentRefreshTasks');

  const existingPages = Array.from(pageMap.values()).slice(0, 180);

  const matchExistingPages = (topic: string, keyword: string): ContentGapExistingPage[] => {
    const matches: ContentGapExistingPage[] = [];
    for (const p of existingPages) {
      const sim = Math.max(
        computeTopicSimilarity(keyword, p.title),
        computeTopicSimilarity(topic, p.title),
        p.primaryKeyword ? computeTopicSimilarity(keyword, p.primaryKeyword) : 0
      );
      if (sim >= 0.5) matches.push(p);
    }
    return matches.slice(0, 5);
  };

  // Competitor evidence
  const competitorEvidence: ContentGapCompetitorEvidence[] = [...freshCompetitorEvidence];
  const seenCompDomains = new Set(freshCompetitorEvidence.map((c) => c.competitorDomain.toLowerCase()));

  if (competitors.length > 0) {
    sourceModulesUsed.push('competitors');
    for (const comp of competitors) {
      const dom = String(comp.competitorDomain || '').toLowerCase();
      if (!dom || seenCompDomains.has(dom)) continue;
      seenCompDomains.add(dom);
      const topics = [
        ...(comp.crawledPages || []).map((p) => p.title || '').filter(Boolean),
        ...(comp.discoveredKeywords || []),
      ]
        .map((t) => stripContentGapPromptInjection(t, 120))
        .filter(Boolean);
      const uniqueTopics = Array.from(new Set(topics)).slice(0, 20);
      const missingOnOwnSite =
        coverageStatus === 'complete'
          ? uniqueTopics.filter((t) => matchExistingPages(t, t).length === 0).slice(0, 12)
          : [];
      competitorEvidence.push({
        competitorDomain: comp.competitorDomain,
        competitorUrl: comp.competitorUrl,
        collectedAt: comp.lastAnalyzedAt || analyzedAt,
        sourceType: 'saved_competitor_analysis',
        pagesCrawled: (comp.crawledPages || []).length,
        topicsDiscovered: uniqueTopics,
        missingOnOwnSite,
        limitations:
          uniqueTopics.length === 0
            ? ['Saved competitor analysis contains insufficient crawled content to identify specific gaps.']
            : ['Derived from saved competitor snapshot; verify live pages before creating content.'],
      });
    }
  } else if (freshCompetitorEvidence.length === 0) {
    missingModules.push('competitors');
  }

  // Fill missingOnOwnSite for live competitor crawls if crawl coverage is complete
  for (const ce of competitorEvidence) {
    if (ce.sourceType === 'live_competitor_crawl' && ce.topicsDiscovered.length > 0 && ce.missingOnOwnSite.length === 0 && coverageStatus === 'complete') {
      ce.missingOnOwnSite = ce.topicsDiscovered
        .filter((t) => matchExistingPages(t, t).length === 0)
        .slice(0, 12);
    }
  }

  const gapMap = new Map<string, ContentGapItem>();
  let keywordOpportunityCount = 0;
  let coveredKeywordCount = 0;

  const upsertGap = (candidate: {
    topic: string;
    primaryKeyword: string;
    suggestedClusterName?: string;
    gapType: ContentGapType;
    evidenceBasis: ContentGapEvidenceBasis;
    note: string;
    competitorUrl?: string;
    gsc?: { clicks: number; impressions: number; position: number };
    forcedState?: ContentGapCoverageState;
    bonusScore?: number;
  }) => {
    const cleanTopic = stripContentGapPromptInjection(candidate.topic, 180);
    const cleanKw = stripContentGapPromptInjection(candidate.primaryKeyword || cleanTopic, 140);
    if (!cleanTopic || !cleanKw) return;
    const topicKey = normalizeTopicKey(cleanKw).replace(/\s+/g, '_').slice(0, 120);
    const matched = matchExistingPages(cleanTopic, cleanKw);
    const maxWords = matched.reduce((m, p) => Math.max(m, p.wordCount), 0);

    let coverageState: ContentGapCoverageState = candidate.forcedState || 'unknown';
    if (!candidate.forcedState) {
      if (matched.length > 0) {
        coverageState = maxWords >= 500 || matched.some((p) => (p.clicks || 0) >= 1) ? 'covered' : 'partially_covered';
      } else {
        coverageState = coverageStatus === 'complete' ? 'missing' : 'unknown';
      }
    }

    const intent = inferSearchIntentFromText(cleanKw);
    const assetType = inferArticleTypeFromTopic(cleanTopic, intent);

    const prev = gapMap.get(topicKey);
    if (prev) {
      const nextScore = Math.min(100, prev.priorityScore + 8 + (candidate.bonusScore || 0));
      gapMap.set(topicKey, {
        ...prev,
        priorityScore: nextScore,
        priorityTier: priorityTierFromScore(nextScore),
        evidenceNotes: Array.from(new Set([...prev.evidenceNotes, candidate.note])).slice(0, 8),
        competitorUrls: candidate.competitorUrl
          ? Array.from(new Set([...prev.competitorUrls, candidate.competitorUrl])).slice(0, 5)
          : prev.competitorUrls,
        gscImpressions: prev.gscImpressions ?? candidate.gsc?.impressions ?? null,
        gscClicks: prev.gscClicks ?? candidate.gsc?.clicks ?? null,
        gscPosition: prev.gscPosition ?? candidate.gsc?.position ?? null,
      });
      return;
    }

    const baseScore =
      coverageState === 'missing'
        ? 64
        : coverageState === 'partially_covered'
        ? 52
        : coverageState === 'unknown'
        ? 44
        : 22;
    const gscBoost = candidate.gsc && candidate.gsc.impressions >= 50 ? 14 : 0;
    const priorityScore = Math.max(10, Math.min(100, baseScore + gscBoost + (candidate.bonusScore || 0)));

    const duplicateWarnings = detectDuplicatesAndOverlaps({
      topic: cleanTopic,
      primaryKeyword: cleanKw,
      existingPages: matched.length > 0 ? [] : existingPages,
      articles,
      calendarItems,
    });

    gapMap.set(topicKey, {
      id: `gap_${topicKey.slice(0, 48)}`,
      topicKey,
      topic: cleanTopic,
      primaryKeyword: cleanKw,
      suggestedClusterName: sanitizeContentGapText(candidate.suggestedClusterName || cleanTopic, 120),
      gapType: candidate.gapType,
      coverageState,
      searchIntent: intent,
      recommendedAssetType: assetType,
      priorityTier: priorityTierFromScore(priorityScore),
      priorityScore,
      evidenceBasis: candidate.evidenceBasis,
      evidenceNotes: [candidate.note],
      existingUrls: matched.map((m) => m.url),
      competitorUrls: candidate.competitorUrl ? [candidate.competitorUrl] : [],
      duplicateWarnings,
      limitationNote:
        coverageState === 'unknown'
          ? `Site crawl status is "${coverageStatus}" — confirm live coverage before creating new content.`
          : 'Advisory opportunity based on available workspace evidence.',
      gscImpressions: candidate.gsc?.impressions ?? null,
      gscClicks: candidate.gsc?.clicks ?? null,
      gscPosition: candidate.gsc?.position ?? null,
    });
  };

  let totalTrackedOrResearchedKeywords = 0;

  for (const proj of keywordProjects) {
    freshnessTimestamps.push(proj.updatedAt || proj.createdAt);
    if (proj.seedKeyword) {
      totalTrackedOrResearchedKeywords += 1;
      if (matchExistingPages(proj.seedKeyword, proj.seedKeyword).length > 0) coveredKeywordCount += 1;
      upsertGap({
        topic: proj.seedKeyword,
        primaryKeyword: proj.seedKeyword,
        gapType: 'pillar_candidate',
        evidenceBasis: 'keyword_research',
        note: `Keyword Research seed "${proj.seedKeyword}".`,
        bonusScore: 8,
      });
    }
    for (const rk of proj.relatedKeywords || []) {
      totalTrackedOrResearchedKeywords += 1;
      if (matchExistingPages(rk.keyword, rk.keyword).length > 0) coveredKeywordCount += 1;
      upsertGap({
        topic: rk.keyword,
        primaryKeyword: rk.keyword,
        gapType: 'keyword_gap',
        evidenceBasis: 'keyword_research',
        note: `Related keyword from "${proj.seedKeyword}" (${rk.intent}).`,
        bonusScore: 4,
      });
    }
    for (const opp of proj.opportunities || []) {
      keywordOpportunityCount += 1;
      totalTrackedOrResearchedKeywords += 1;
      if (matchExistingPages(opp.keyword, opp.keyword).length > 0) coveredKeywordCount += 1;
      upsertGap({
        topic: opp.keyword,
        primaryKeyword: opp.keyword,
        gapType: 'keyword_gap',
        evidenceBasis: 'keyword_research',
        note: `Keyword opportunity (${opp.bucket.replace(/_/g, ' ')}) in "${proj.seedKeyword}".`,
        bonusScore: opp.bucket === 'commercial_buying' || opp.bucket === 'ecommerce_priority' ? 12 : 6,
      });
    }
  }

  for (const tk of trackedKeywords.slice(0, 40)) {
    totalTrackedOrResearchedKeywords += 1;
    if (matchExistingPages(tk.keyword, tk.keyword).length > 0) coveredKeywordCount += 1;
    if (tk.currentPosition === 0 || tk.currentPosition > 10) {
      upsertGap({
        topic: tk.keyword,
        primaryKeyword: tk.keyword,
        gapType: tk.targetUrl ? 'partial_coverage' : 'keyword_gap',
        evidenceBasis: 'gsc_verified',
        note: `Tracked keyword at position ${tk.currentPosition || 'unranked'}.`,
        bonusScore: 8,
      });
    }
  }

  for (const [key, stats] of gscQueryStats.entries()) {
    if (stats.impressions >= 25 && stats.position >= 4 && stats.position <= 25) {
      upsertGap({
        topic: key,
        primaryKeyword: key,
        gapType: 'partial_coverage',
        evidenceBasis: 'gsc_verified',
        note: `GSC: ${stats.impressions} impressions, ${stats.clicks} clicks, avg pos ${stats.position.toFixed(1)}.`,
        gsc: stats,
        bonusScore: 10,
      });
    }
  }

  let competitorGapCount = 0;
  for (const ce of competitorEvidence) {
    const topics = ce.missingOnOwnSite.length > 0 ? ce.missingOnOwnSite : ce.topicsDiscovered;
    for (const topic of topics.slice(0, 10)) {
      competitorGapCount += 1;
      upsertGap({
        topic,
        primaryKeyword: topic,
        gapType: 'competitor_gap',
        evidenceBasis: ce.sourceType === 'live_competitor_crawl' ? 'competitor_crawled' : 'competitor_saved',
        note: `Observed on competitor ${ce.competitorDomain}.`,
        competitorUrl: ce.competitorUrl,
        bonusScore: 10,
      });
    }
  }

  let orphanOrWeakLinkCount = 0;
  if (latestLinkGraph) {
    for (const n of latestLinkGraph.nodes || []) {
      if (n.isOrphanCandidate || (n.inboundCount || 0) === 0) {
        orphanOrWeakLinkCount += 1;
        upsertGap({
          topic: n.title || titleFromUrl(n.url),
          primaryKeyword: n.title || titleFromUrl(n.url),
          gapType: 'internal_link_gap',
          evidenceBasis: 'verified_workspace',
          note: `Orphan candidate (${n.inboundCount || 0} incoming internal links).`,
          forcedState: 'partially_covered',
          bonusScore: 6,
        });
      }
    }
  }

  const activeRefreshTasks = refreshTasks.filter(
    (t) => t.status !== 'completed' && t.status !== 'dismissed'
  );
  for (const rt of activeRefreshTasks.slice(0, 15)) {
    upsertGap({
      topic: rt.title,
      primaryKeyword: rt.primaryKeyword || rt.title,
      gapType: 'refresh_opportunity',
      evidenceBasis: 'content_pipeline',
      note: `Active Content Refresh task (priority ${rt.priority.totalScore}/100).`,
      forcedState: 'partially_covered',
      bonusScore: Math.round(rt.priority.totalScore / 10),
    });
  }

  const gaps = Array.from(gapMap.values())
    .sort((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, 200);

  // Build deterministic seed topic clusters from KeywordProject.clusters
  const clusters: AnalyzeWorkspaceContentCoverageResult['clusters'] = [];
  const usedKeys = new Set<string>();
  for (const proj of keywordProjects) {
    for (const c of (proj.clusters || []).slice(0, 8)) {
      const clusterKey = `cl_${normalizeTopicKey(c.clusterName || c.pillarTopic).replace(/\s+/g, '_').slice(0, 120)}`;
      if (usedKeys.has(clusterKey)) continue;
      usedKeys.add(clusterKey);

      const primaryKw = c.recommendedPrimaryKeyword || c.pillarTopic || c.clusterName;
      const pillarMatch = matchExistingPages(c.pillarTopic, primaryKw)[0] || null;
      const pillarPageStatus: TopicCluster['pillarPageStatus'] = pillarMatch
        ? 'verified_existing'
        : coverageStatus === 'complete'
        ? 'missing'
        : 'unknown';

      const supportingPages: TopicClusterSupportingPage[] = (c.keywords || [])
        .slice(0, 15)
        .map((kw, idx) => {
          const m = matchExistingPages(kw, kw)[0] || null;
          const linkInfo = m ? linkNodeByUrl.get(m.normalizedUrl) : undefined;
          const state: ContentGapCoverageState = m
            ? m.wordCount >= 500
              ? 'covered'
              : 'partially_covered'
            : coverageStatus === 'complete'
            ? 'missing'
            : 'unknown';
          return {
            id: `sp_${clusterKey.slice(0, 18)}_${idx + 1}`,
            topic: sanitizeContentGapText(kw, 180),
            primaryKeyword: sanitizeContentGapText(kw, 140),
            searchIntent: inferSearchIntentFromText(kw),
            coverageState: state,
            evidenceBasis: m ? 'verified_workspace' : 'keyword_research',
            existingUrl: m?.url || null,
            existingTitle: m?.title || '',
            linkedArticleId: null,
            linkedCalendarItemId: null,
            incomingInternalLinks: linkInfo?.incoming ?? null,
            outgoingToPillar: false,
            outgoingFromPillar: false,
            recommendedAction: m ? 'Review & strengthen internal links' : 'Create supporting article',
          };
        });

      const metrics = computeClusterCoverageMetrics({
        pillarPageUrl: pillarMatch?.url || null,
        pillarPageStatus,
        supportingPages,
      });

      const duplicateWarnings = detectDuplicatesAndOverlaps({
        topic: c.pillarTopic,
        primaryKeyword: primaryKw,
        existingPages: pillarMatch ? [] : existingPages,
        articles,
        calendarItems,
      });

      clusters.push({
        websiteId: website.id,
        websiteName: website.name,
        websiteDomain: website.domain,
        analysisId: null,
        clusterKey,
        idempotencyKey: '',
        name: sanitizeContentGapText(c.clusterName || c.pillarTopic, 180),
        pillarTopic: sanitizeContentGapText(c.pillarTopic || c.clusterName, 220),
        primaryKeyword: sanitizeContentGapText(primaryKw, 160),
        secondaryKeywords: (c.keywords || []).slice(0, 12),
        searchIntent: inferSearchIntentFromText(primaryKw),
        coverageState: metrics.coverageState,
        coverageRatio: metrics.coverageRatio,
        pillarPageUrl: pillarMatch?.url || null,
        pillarPageTitle: pillarMatch?.title || '',
        pillarPageStatus,
        supportingPages,
        subtopics: supportingPages.map((s) => s.topic),
        missingTopics: metrics.missingTopics,
        internalLinkStatus: metrics.internalLinkStatus,
        duplicateWarnings,
        evidenceSources: ['keyword_research', ...sourceModulesUsed.slice(0, 4)],
        origin: 'deterministic',
        humanApproved: false,
        approvedByUid: null,
        approvedByEmail: null,
        approvedAt: null,
      });
    }
  }

  const coverageScore = computeInternalCoverageScore({
    clusters,
    totalTrackedOrResearchedKeywords,
    coveredKeywordCount,
    totalExistingPages: existingPages.length,
    staleOrRefreshPendingCount: activeRefreshTasks.length,
    coverageStatus,
  });

  const summary: ContentGapAnalysisSummary = {
    totalVerifiedPages: existingPages.length,
    totalGaps: gaps.length,
    coveredTopicsCount: gaps.filter((g) => g.coverageState === 'covered').length,
    partialTopicsCount: gaps.filter((g) => g.coverageState === 'partially_covered').length,
    missingTopicsCount: gaps.filter((g) => g.coverageState === 'missing').length,
    unknownTopicsCount: gaps.filter((g) => g.coverageState === 'unknown').length,
    keywordOpportunityCount,
    competitorEvidenceCount: competitorEvidence.length,
    competitorGapCount,
    activeRefreshTaskCount: activeRefreshTasks.length,
    orphanOrWeakLinkCount,
    duplicateWarningCount: gaps.filter((g) => g.duplicateWarnings.length > 0).length,
    sourceModulesUsed: Array.from(new Set(sourceModulesUsed)),
    missingModules: Array.from(new Set(missingModules)),
  };

  return {
    coverageStatus,
    crawlPagesScanned,
    dataFreshness: determineWorkspaceDataFreshness(freshnessTimestamps, nowMs),
    analyzedAt,
    limitations: Array.from(new Set(limitations)),
    coverageScore,
    summary,
    existingPages,
    gaps,
    competitorEvidence,
    clusters,
  };
}

export function buildContentGapCsv(params: {
  analysis: ContentGapAnalysis | null;
  clusters: TopicCluster[];
  recommendations: ContentGapRecommendation[];
}): string {
  const { analysis, clusters, recommendations } = params;
  const headers = [
    'Section',
    'Name / Topic',
    'Primary Keyword',
    'Coverage / Status',
    'Priority / Horizon',
    'Evidence / URL',
    'Warnings / Limitations',
  ];
  const rows: unknown[][] = [];
  for (const g of analysis?.gaps || []) {
    rows.push([
      'Content Gap',
      g.topic,
      g.primaryKeyword,
      g.coverageState,
      `${g.priorityTier} (${g.priorityScore}/100)`,
      g.existingUrls.join('; ') || g.competitorUrls.join('; '),
      [...g.duplicateWarnings, g.limitationNote].filter(Boolean).join('; '),
    ]);
  }
  for (const c of clusters) {
    rows.push([
      'Topic Cluster',
      c.name,
      c.primaryKeyword,
      `${c.coverageState} (${c.coverageRatio}%)`,
      c.humanApproved ? 'Approved' : 'Draft',
      c.pillarPageUrl || '',
      c.duplicateWarnings.join('; '),
    ]);
  }
  for (const r of recommendations) {
    rows.push([
      `Strategy (${r.horizon})`,
      r.recommendedTitle,
      r.primaryKeyword,
      r.status,
      `${r.priorityTier} (${r.suggestedDeadline})`,
      r.suggestedPillarUrl || '',
      r.duplicateWarnings.join('; '),
    ]);
  }
  return [headers, ...rows].map((row) => row.map(safeCsvCell).join(',')).join('\n');
}

export function buildContentStrategyMarkdown(params: {
  websiteName: string;
  analysis: ContentGapAnalysis | null;
  clusters: TopicCluster[];
  recommendations: ContentGapRecommendation[];
}): string {
  const { websiteName, analysis, clusters, recommendations } = params;
  const lines: string[] = [
    `# Content Gap & Topical Authority Plan — ${websiteName}`,
    '',
    `> **Note:** ${CONTENT_GAP_SCORE_DISCLAIMER}`,
    '',
  ];

  if (analysis) {
    lines.push(
      `## Coverage Snapshot`,
      `- **${analysis.coverageScore.indicatorLabel}:** ${analysis.coverageScore.overallScore}/100 (${analysis.coverageStatus})`,
      `- **Verified Pages:** ${analysis.summary.totalVerifiedPages}`,
      `- **Content Gaps:** ${analysis.summary.totalGaps} (Missing: ${analysis.summary.missingTopicsCount}, Partial: ${analysis.summary.partialTopicsCount}, Unknown: ${analysis.summary.unknownTopicsCount})`,
      ''
    );
  }

  if (clusters.length > 0) {
    lines.push(`## Topic Clusters (${clusters.length})`, '');
    for (const c of clusters) {
      lines.push(
        `### ${c.name} (${c.coverageRatio}% · ${c.coverageState})`,
        `- Pillar: ${c.pillarTopic} (\`${c.primaryKeyword}\`)`,
        `- Supporting Pages: ${c.supportingPages.length}`,
        ''
      );
    }
  }

  for (const horizon of ['30d', '60d', '90d'] as ContentGapStrategyHorizon[]) {
    const items = recommendations.filter((r) => r.horizon === horizon);
    if (items.length === 0) continue;
    lines.push(`## ${horizon.toUpperCase()} Roadmap (${items.length})`, '');
    for (const r of items) {
      lines.push(
        `- **[${r.priorityTier}] ${r.recommendedTitle}** (\`${r.primaryKeyword}\`, due ${r.suggestedDeadline}, status: ${r.status})`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

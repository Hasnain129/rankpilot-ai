import crypto from 'node:crypto';
import type express from 'express';
import { Type, type GoogleGenAI } from '@google/genai';
import {
  GeminiClassifiedError,
  extractGeminiError,
  generateGeminiContentWithFallback,
  getConfiguredGeminiModels,
  parseAndValidateGeminiJson,
} from './gemini.ts';
import {
  FirestoreRestError,
  fsCreateDoc,
  fsGetDoc,
  fsGetDocWithMeta,
  fsQueryByOwnerPaginated,
  fsUpdateDoc,
  isFirestoreConcurrencyMetadataError,
  isFirestoreConflictError,
  isValidFirestoreTimestamp,
} from './firebaseAuth.ts';
import { extractSiteLinkGraph, validatePublicHttpUrl } from './crawler.ts';
import { markdownToSafeHtml, sanitizeArticleHtml, sanitizeUrl, slugifyText } from '../src/lib/articleWriter.ts';
import {
  type RawCrawledLinkPage,
  type RawObservedLinkEdge,
  buildBoundedLinkGraphSummary,
  buildInternalLinkWordPressDraftPreview,
  buildOpportunityCandidateKey,
  buildWebsiteLinkGraph,
  computeInternalLinkApprovalHash,
  detectInternalLinkOpportunities,
  insertContextualInternalLink,
  isNonHtmlAssetUrl,
  isSameInternalSiteHost,
  normalizeAnchorText,
  normalizeDomainHost,
  normalizeInternalUrl,
  sanitizeInternalLinkSingleLine,
  scoreInternalLinkOpportunity,
  stripInternalLinkPromptInjection,
  tokenizeTopicTerms,
} from '../src/lib/internalLinking.ts';
import type {
  GscHistoricalSnapshot,
  GscSnapshot,
  InternalLinkAuditEntry,
  InternalLinkGraphAnalysis,
  InternalLinkNode,
  InternalLinkRecommendation,
  InternalLinkRevision,
  InternalLinkRevisionChangeType,
  InternalLinkStatus,
  KeywordProject,
  SeoArticle,
  SeoAudit,
  SiteCrawl,
  Website,
  WpConnection,
  WpEntity,
} from '../src/types/index.ts';

export interface InternalLinkingDeps {
  geminiClient?: GoogleGenAI;
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsQueryByOwnerPaginated?: typeof fsQueryByOwnerPaginated;
  extractSiteLinkGraphFn?: typeof extractSiteLinkGraph;
  validatePublicHttpUrlFn?: typeof validatePublicHttpUrl;
  wpLivePublishingEnabled?: boolean;
  endpointDeadlineMs?: number;
}

interface CatalogEntry {
  url: string;
  normalizedUrl: string;
  title: string;
  primaryKeyword: string;
  excerpt: string;
  articleId: string | null;
  wpEntityId: string | null;
  wpRemoteId: number | null;
  wpEntityType: WpEntity['entityType'] | null;
  node: InternalLinkNode | null;
}

interface RawGeminiLinkSuggestion {
  sourceUrl: string;
  destinationUrl: string;
  anchorText: string;
  suggestedPlacement: string;
  contextSnippet: string;
  topicalRelevanceReason: string;
}

function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function makeDeterministicRecId(ownerUid: string, websiteId: string, pairKey: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${ownerUid}|${websiteId}|${pairKey}`)
    .digest('hex')
    .slice(0, 32);
  return `ilr_${hash}`;
}

function makeRevisionId(recId: string, revNumber: number): string {
  return `ilv_${recId.slice(0, 44)}_r${revNumber}_${crypto.randomUUID().slice(0, 6)}`;
}

function makeAuditEntryId(): string {
  return `ila_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  return (
    rec.status === 403 ||
    rec.statusCode === 403 ||
    rec.code === 'PERMISSION_DENIED' ||
    (typeof rec.message === 'string' &&
      /permission[-_ ]denied|insufficient permissions/i.test(rec.message))
  );
}

function isAlreadyExistsError(err: unknown): boolean {
  if (isFirestoreConflictError(err)) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown };
  return rec.status === 409 || rec.statusCode === 409 || rec.code === 'ALREADY_EXISTS';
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

function sortByNewest<T extends { updatedAt?: unknown; createdAt?: unknown }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      getTimestampMs(b.updatedAt || b.createdAt) - getTimestampMs(a.updatedAt || a.createdAt)
  );
}

async function safeQueryCollection<T>(
  queryFn: typeof fsQueryByOwnerPaginated,
  idToken: string,
  collectionName: string,
  uid: string,
  maxDocs = 120
): Promise<{ rows: Array<T & { id: string }>; unavailable: boolean }> {
  try {
    const pageSize = Math.max(10, Math.min(200, maxDocs));
    const maxPages = Math.max(1, Math.ceil(maxDocs / pageSize));
    const rows = await queryFn<T>(idToken, collectionName, uid, { pageSize, maxPages });
    return { rows: rows.slice(0, maxDocs), unavailable: false };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return { rows: [], unavailable: true };
    }
    return { rows: [], unavailable: false };
  }
}

async function verifyOwnedWebsite(
  getDocFn: typeof fsGetDoc,
  idToken: string,
  uid: string,
  websiteId: string
): Promise<Website> {
  if (!isValidDocId(websiteId)) {
    throw new FirestoreRestError('Invalid websiteId.', 400, 'INVALID_ARGUMENT');
  }
  const site = await getDocFn<Website>(idToken, 'websites', websiteId);
  if (!site) {
    throw new FirestoreRestError('Website not found.', 404, 'NOT_FOUND');
  }
  if (site.ownerId !== uid) {
    throw new FirestoreRestError(
      'Forbidden: website belongs to another account.',
      403,
      'PERMISSION_DENIED'
    );
  }
  return site;
}

function isSelfLinkPair(
  sourceUrl: string,
  destinationUrl: string,
  canonicalDestinationUrl?: string | null
): boolean {
  const s = normalizeInternalUrl(sourceUrl);
  const d = normalizeInternalUrl(destinationUrl);
  if (!s || !d) return true;
  if (s === d) return true;
  if (canonicalDestinationUrl) {
    const c = normalizeInternalUrl(canonicalDestinationUrl, d);
    if (c && c === s) return true;
  }
  return false;
}

function stripUnverifiedMarkdownLinks(
  markdown: string,
  allowedNormUrls: Set<string>,
  rootUrl: string
): string {
  return String(markdown || '').replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, text, href) => {
    const safe = sanitizeUrl(href);
    const norm = safe ? normalizeInternalUrl(safe, rootUrl) : '';
    if (!safe || !norm || !allowedNormUrls.has(norm)) {
      return String(text || '');
    }
    return `[${text}](${safe})`;
  });
}

function makeFallbackNode(entry: CatalogEntry): InternalLinkNode {
  return (
    entry.node || {
      url: entry.url,
      normalizedUrl: entry.normalizedUrl,
      canonicalUrl: null,
      title: entry.title,
      entityType: 'other',
      sourceModules: ['catalog'],
      httpStatus: null,
      inboundCount: 0,
      outboundCount: 0,
      uniqueInboundSources: 0,
      uniqueOutboundTargets: 0,
      clickDepth: null,
      isReachableFromRoot: false,
      isOrphanCandidate: false,
      orphanConfidence: 'uncrawled_unknown',
      isBroken: false,
      isRedirecting: false,
      redirectTargetUrl: null,
      insufficientInbound: true,
      insufficientOutbound: false,
      wordCount: null,
      gscClicks: null,
      gscImpressions: null,
      gscPosition: null,
      topAnchorsIn: [],
      crawlObserved: false,
    }
  );
}

function buildVerifiedCatalogMap(params: {
  website: Website;
  graph?: Pick<InternalLinkGraphAnalysis, 'nodes'> | null;
  crawledPages?: RawCrawledLinkPage[];
  wpEntities: WpEntity[];
  siteCrawls: SiteCrawl[];
  seoAudits: SeoAudit[];
  seoArticles: SeoArticle[];
  gscHistoricalSnapshots: GscHistoricalSnapshot[];
}): Map<string, CatalogEntry> {
  const siteRoot =
    normalizeInternalUrl(params.website.url) ||
    normalizeInternalUrl(`https://${params.website.domain}`) ||
    params.website.url;
  const siteHost = normalizeDomainHost(params.website.domain || params.website.url);
  const catalog = new Map<string, CatalogEntry>();

  const register = (
    rawUrl: string,
    patch: {
      title?: string;
      primaryKeyword?: string;
      excerpt?: string;
      articleId?: string | null;
      wpEntityId?: string | null;
      wpRemoteId?: number | null;
      wpEntityType?: WpEntity['entityType'] | null;
      node?: InternalLinkNode | null;
    }
  ) => {
    const safe = sanitizeUrl(rawUrl);
    if (!safe) return;
    let parsedHost = '';
    try {
      parsedHost = normalizeDomainHost(new URL(safe).hostname);
    } catch {
      return;
    }
    if (!siteHost || parsedHost !== siteHost) return;
    const norm = normalizeInternalUrl(safe, siteRoot);
    if (!norm || isNonHtmlAssetUrl(norm)) return;

    const existing = catalog.get(norm);
    const cleanRemoteId =
      typeof patch.wpRemoteId === 'number' && Number.isFinite(patch.wpRemoteId) && patch.wpRemoteId >= 0
        ? Math.round(patch.wpRemoteId)
        : null;

    if (!existing) {
      catalog.set(norm, {
        url: safe.split('#')[0],
        normalizedUrl: norm,
        title: sanitizeInternalLinkSingleLine(patch.title || safe, 280) || safe,
        primaryKeyword: sanitizeInternalLinkSingleLine(patch.primaryKeyword || '', 160),
        excerpt: patch.excerpt || '',
        articleId: patch.articleId ?? null,
        wpEntityId: patch.wpEntityId ?? null,
        wpRemoteId: cleanRemoteId,
        wpEntityType: patch.wpEntityType ?? null,
        node: patch.node ?? null,
      });
      return;
    }

    if (patch.title && (existing.title === existing.url || existing.title === existing.normalizedUrl)) {
      existing.title = sanitizeInternalLinkSingleLine(patch.title, 280) || existing.title;
    }
    if (patch.primaryKeyword && !existing.primaryKeyword) {
      existing.primaryKeyword = sanitizeInternalLinkSingleLine(patch.primaryKeyword, 160);
    }
    if (patch.excerpt && (!existing.excerpt || patch.excerpt.length > existing.excerpt.length)) {
      existing.excerpt = patch.excerpt;
    }
    if (patch.articleId && !existing.articleId) existing.articleId = patch.articleId;
    if (patch.wpEntityId && !existing.wpEntityId) existing.wpEntityId = patch.wpEntityId;
    if (cleanRemoteId !== null && existing.wpRemoteId === null) existing.wpRemoteId = cleanRemoteId;
    if (patch.wpEntityType && !existing.wpEntityType) existing.wpEntityType = patch.wpEntityType;
    if (patch.node && !existing.node) existing.node = patch.node;
  };

  for (const node of params.graph?.nodes || []) {
    if (node.isBroken) continue;
    register(node.url, {
      title: node.title,
      node,
    });
  }

  for (const cp of params.crawledPages || []) {
    if (typeof cp.httpStatus === 'number' && (cp.httpStatus === 0 || cp.httpStatus >= 400)) continue;
    register(cp.url, {
      title: cp.title,
      excerpt: cp.bodyExcerpt || '',
    });
  }

  for (const entity of params.wpEntities.filter((e) => e.websiteId === params.website.id)) {
    const plain = stripInternalLinkPromptInjection(
      (entity.description || entity.shortDescription || '').replace(/<[^>]+>/g, ' '),
      8000
    );
    register(entity.url, {
      title: entity.seoTitle || entity.title,
      primaryKeyword: entity.focusKeyword || '',
      excerpt: plain,
      wpEntityId: entity.id,
      wpRemoteId: entity.remoteId,
      wpEntityType: entity.entityType,
    });
  }

  const rootBase = (params.website.url || `https://${params.website.domain}`).replace(/\/+$/, '');
  for (const art of params.seoArticles.filter(
    (a) => !a.websiteId || a.websiteId === params.website.id
  )) {
    const publishedUrl = art.publishingPlan?.manualPublishedUrl;
    const slug = art.publishingPlan?.wpTargetSlug || art.seoMetadata?.slug || slugifyText(art.title);
    const artUrl = publishedUrl || (slug ? `${rootBase}/${slug.replace(/^\/+/, '')}` : '');
    if (!artUrl || !isSameInternalSiteHost(artUrl, siteRoot)) continue;
    register(artUrl, {
      title: art.title,
      primaryKeyword: art.primaryKeyword || '',
      excerpt: stripInternalLinkPromptInjection(art.content || '', 12000),
      articleId: art.id,
    });
  }

  for (const crawl of params.siteCrawls.filter((c) => c.websiteId === params.website.id).slice(0, 3)) {
    for (const p of crawl.pages || []) {
      if (p.httpStatus >= 400) continue;
      register(p.url, { title: p.title || p.h1 || p.url });
    }
  }

  for (const audit of params.seoAudits.filter((a) => a.websiteId === params.website.id).slice(0, 15)) {
    if (audit.httpStatus >= 400) continue;
    register(audit.url, { title: audit.title || audit.url });
  }

  for (const snap of params.gscHistoricalSnapshots
    .filter((s) => s.websiteId === params.website.id)
    .slice(0, 2)) {
    for (const row of snap.topPages || []) {
      register(row.page, {
        title: row.topQueries?.[0]?.query || row.page,
        primaryKeyword: row.topQueries?.[0]?.query || '',
      });
    }
  }

  return catalog;
}

function buildEvidenceList(
  srcNode: InternalLinkNode | null,
  dstNode: InternalLinkNode | null,
  reason: string
): string[] {
  const out: string[] = [];
  if (reason) out.push(sanitizeInternalLinkSingleLine(reason, 220));
  if (dstNode) {
    out.push(
      `Destination inbound links observed: ${dstNode.inboundCount} (${dstNode.orphanConfidence.replace(/_/g, ' ')})`
    );
    if ((dstNode.gscImpressions ?? 0) > 0) {
      out.push(`Verified GSC impressions: ${dstNode.gscImpressions} (avg pos ${dstNode.gscPosition ?? 'N/A'})`);
    }
  }
  if (srcNode) {
    out.push(
      `Source page outbound links observed: ${srcNode.outboundCount}${srcNode.wordCount ? ` · ${srcNode.wordCount} words` : ''}`
    );
  }
  return out.slice(0, 12);
}

function validateGeminiInternalLinkOutput(raw: unknown): RawGeminiLinkSuggestion[] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gemini internal linking response was not an object.');
  }
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.recommendations) ? obj.recommendations : [];
  const out: RawGeminiLinkSuggestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const sourceUrl = sanitizeUrl(String(rec.sourceUrl || '').trim());
    const destinationUrl = sanitizeUrl(String(rec.destinationUrl || '').trim());
    const anchorText = sanitizeInternalLinkSingleLine(rec.anchorText, 180);
    if (!sourceUrl || !destinationUrl || !anchorText) continue;
    out.push({
      sourceUrl,
      destinationUrl,
      anchorText,
      suggestedPlacement:
        sanitizeInternalLinkSingleLine(
          rec.suggestedPlacement || 'Contextual body paragraph',
          260
        ) || 'Contextual body paragraph',
      contextSnippet: stripInternalLinkPromptInjection(rec.contextSnippet || '', 800),
      topicalRelevanceReason: stripInternalLinkPromptInjection(
        rec.topicalRelevanceReason || '',
        800
      ),
    });
    if (out.length >= 12) break;
  }
  return out;
}

async function createRevisionSnapshot(params: {
  createDocFn: typeof fsCreateDoc;
  idToken: string;
  ownerId: string;
  recommendation: InternalLinkRecommendation;
  changeType: InternalLinkRevisionChangeType;
  changeSummary: string;
  actorEmail: string;
  restoredFromRevisionId?: string | null;
}): Promise<InternalLinkRevision> {
  const revId = makeRevisionId(params.recommendation.id, params.recommendation.latestRevisionNumber);
  const contentHash = computeInternalLinkApprovalHash({
    destinationUrl: params.recommendation.destinationUrl,
    anchorText: params.recommendation.anchorText,
    contextSnippet: params.recommendation.contextSnippet,
    proposedContentMarkdown: params.recommendation.proposedContentMarkdown,
  });
  const doc: Record<string, unknown> = {
    ownerId: params.ownerId,
    recommendationId: params.recommendation.id,
    websiteId: params.recommendation.websiteId,
    revisionNumber: params.recommendation.latestRevisionNumber,
    recommendationRevision: params.recommendation.revision,
    changeType: params.changeType,
    changeSummary: sanitizeInternalLinkSingleLine(params.changeSummary, 280) || 'Updated recommendation',
    contentHash,
    actorUid: params.ownerId,
    actorEmail: params.actorEmail.slice(0, 254),
    status: params.recommendation.status,
    sourceUrl: params.recommendation.sourceUrl,
    destinationUrl: params.recommendation.destinationUrl,
    anchorText: params.recommendation.anchorText,
    proposedContentMarkdown: params.recommendation.proposedContentMarkdown,
    restoredFromRevisionId: params.restoredFromRevisionId ?? null,
  };
  await params.createDocFn(
    params.idToken,
    'internalLinkRevisions',
    revId,
    doc,
    ['createdAt']
  );
  return {
    id: revId,
    ...(doc as Omit<InternalLinkRevision, 'id' | 'createdAt'>),
    createdAt: new Date().toISOString(),
  };
}

export function registerInternalLinkingRoutes(
  app: express.Express,
  options: {
    requireFirebaseAuth: express.RequestHandler;
    aiLimiter: express.RequestHandler;
    deps?: InternalLinkingDeps;
  }
) {
  const getDocFn = options.deps?.fsGetDoc ?? fsGetDoc;
  const getDocWithMetaFn = options.deps?.fsGetDocWithMeta ?? fsGetDocWithMeta;
  const createDocFn = options.deps?.fsCreateDoc ?? fsCreateDoc;
  const updateDocFn = options.deps?.fsUpdateDoc ?? fsUpdateDoc;
  const queryByOwnerPaginatedFn = options.deps?.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated;
  const extractGraphFn = options.deps?.extractSiteLinkGraphFn ?? extractSiteLinkGraph;
  const validateUrlFn = options.deps?.validatePublicHttpUrlFn ?? validatePublicHttpUrl;
  // Fail-closed: Live WordPress publishing stays disabled unless explicitly enabled in tests
  const wpLivePublishingEnabled =
    options.deps?.wpLivePublishingEnabled === true ? true : false;
  const endpointDeadlineMs = Math.max(500, options.deps?.endpointDeadlineMs ?? 45_000);

  // ---------------------------------------------------------------------------
  // 1. Analyze & Persist Website Link Graph (Deterministic + Bounded Live Crawl)
  // ---------------------------------------------------------------------------
  app.post(
    '/api/internal-linking/analyze-graph',
    options.requireFirebaseAuth,
    async (req, res) => {
      const auth = req.firebaseAuth!;
      const body = (req.body || {}) as Record<string, unknown>;
      const websiteId = typeof body.websiteId === 'string' ? body.websiteId.trim() : '';
      const runLiveCrawl = Boolean(body.runLiveCrawl ?? body.forceCrawl);
      const crawlPageLimit = Math.max(1, Math.min(20, Number(body.crawlPageLimit ?? body.maxPages) || 12));
      const idempotencyKey = sanitizeInternalLinkSingleLine(body.idempotencyKey || '', 120);

      if (!isValidDocId(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }

      try {
        const website = await verifyOwnedWebsite(getDocFn, auth.idToken, auth.uid, websiteId);
        const graphId = `ilg_${website.id}`;

        const existingMeta = await getDocWithMetaFn<InternalLinkGraphAnalysis>(
          auth.idToken,
          'internalLinkGraphs',
          graphId
        ).catch(() => null);
        if (existingMeta && existingMeta.data.ownerId !== auth.uid) {
          res.status(403).json({ error: 'Forbidden: link graph belongs to another account.' });
          return;
        }
        if (
          idempotencyKey &&
          existingMeta &&
          existingMeta.data.idempotencyKey === idempotencyKey &&
          !runLiveCrawl
        ) {
          const candidates = detectInternalLinkOpportunities({
            graph: { ...existingMeta.data, id: graphId },
          });
          res.json({
            graph: { ...existingMeta.data, id: graphId, updateTime: existingMeta.updateTime },
            boundedSummary: buildBoundedLinkGraphSummary({ ...existingMeta.data, id: graphId }),
            candidates,
            deduplicated: true,
          });
          return;
        }

        const [wpRes, crawlRes, auditRes, artRes, gscRes, gscHistRes, kwRes, recRes] =
          await Promise.all([
            safeQueryCollection<WpEntity>(queryByOwnerPaginatedFn, auth.idToken, 'wpEntities', auth.uid, 120),
            safeQueryCollection<SiteCrawl>(queryByOwnerPaginatedFn, auth.idToken, 'siteCrawls', auth.uid, 10),
            safeQueryCollection<SeoAudit>(queryByOwnerPaginatedFn, auth.idToken, 'seoAudits', auth.uid, 20),
            safeQueryCollection<SeoArticle>(queryByOwnerPaginatedFn, auth.idToken, 'articles', auth.uid, 60),
            safeQueryCollection<GscSnapshot>(queryByOwnerPaginatedFn, auth.idToken, 'gscSnapshots', auth.uid, 10),
            safeQueryCollection<GscHistoricalSnapshot>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'gscHistoricalSnapshots',
              auth.uid,
              10
            ),
            safeQueryCollection<KeywordProject>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'keywordProjects',
              auth.uid,
              20
            ),
            safeQueryCollection<InternalLinkRecommendation>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'internalLinkRecommendations',
              auth.uid,
              150
            ),
          ]);

        let crawledPages: RawCrawledLinkPage[] = [];
        let observedEdges: RawObservedLinkEdge[] = [];
        let crawledIsFullSite = false;
        const crawlWarnings: string[] = [];

        if (runLiveCrawl) {
          const rootCandidate = website.url || `https://${website.domain}`;
          try {
            await validateUrlFn(rootCandidate);
            const seedUrls = wpRes.rows
              .filter((e) => e.websiteId === website.id && e.url)
              .map((e) => e.url)
              .slice(0, 15);
            const crawlOut = await extractGraphFn({
              rootUrl: rootCandidate,
              maxPages: crawlPageLimit,
              seedUrls,
              deadlineMs: Math.min(20_000, Math.floor(endpointDeadlineMs * 0.65)),
            });
            crawledPages = crawlOut.crawledPages;
            observedEdges = crawlOut.observedEdges;
            crawledIsFullSite = crawlOut.crawledIsFullSite;
            crawlWarnings.push(...crawlOut.warnings);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Live link crawl rejected or failed.';
            if (/private|loopback|protocol|ssrf|invalid url|blocked|restricted internal/i.test(msg)) {
              res.status(400).json({ error: msg });
              return;
            }
            crawlWarnings.push(
              `Live bounded link scan could not complete (${msg}); falling back to saved workspace crawl/catalog records.`
            );
          }
        }

        const analyzedAt = new Date().toISOString();
        const graphData = buildWebsiteLinkGraph({
          website,
          crawledPages,
          observedEdges,
          siteCrawls: sortByNewest(crawlRes.rows),
          seoAudits: sortByNewest(auditRes.rows),
          wpEntities: wpRes.rows,
          articles: artRes.rows,
          gscSnapshots: sortByNewest(gscRes.rows),
          gscHistoricalSnapshots: sortByNewest(gscHistRes.rows),
          crawledIsFullSite,
          crawlAttempted: runLiveCrawl,
          crawlPageLimit,
          partialWarnings: crawlWarnings,
          analyzedAt,
          idempotencyKey: idempotencyKey || `scan_${Date.now().toString(36)}`,
        });

        const payload = {
          ownerId: auth.uid,
          websiteId: graphData.websiteId,
          websiteName: graphData.websiteName,
          websiteDomain: graphData.websiteDomain,
          rootUrl: graphData.rootUrl,
          idempotencyKey: graphData.idempotencyKey,
          coverageStatus: graphData.coverageStatus,
          crawlAttempted: graphData.crawlAttempted,
          crawlPagesScanned: graphData.crawlPagesScanned,
          crawlPageLimit: graphData.crawlPageLimit,
          dataFreshness: graphData.dataFreshness,
          analyzedAt: graphData.analyzedAt,
          limitations: graphData.limitations.slice(0, 20),
          summary: graphData.summary,
          nodes: graphData.nodes.slice(0, 150),
          edges: graphData.edges.slice(0, 400),
          issues: graphData.issues.slice(0, 200),
          topicalSummary: graphData.topicalSummary.slice(0, 25),
        };

        let persistedGraph: InternalLinkGraphAnalysis;
        if (!existingMeta) {
          try {
            await createDocFn(
              auth.idToken,
              'internalLinkGraphs',
              graphId,
              { ...payload, revision: 1 },
              ['createdAt', 'updatedAt']
            );
            const after = await getDocWithMetaFn<InternalLinkGraphAnalysis>(
              auth.idToken,
              'internalLinkGraphs',
              graphId
            );
            persistedGraph = after
              ? { ...after.data, id: graphId, updateTime: after.updateTime }
              : {
                  ...payload,
                  id: graphId,
                  revision: 1,
                  createdAt: analyzedAt,
                  updatedAt: analyzedAt,
                };
          } catch (err) {
            if (isAlreadyExistsError(err)) {
              const concurrent = await getDocWithMetaFn<InternalLinkGraphAnalysis>(
                auth.idToken,
                'internalLinkGraphs',
                graphId
              );
              if (concurrent && concurrent.data.ownerId === auth.uid) {
                if (idempotencyKey && concurrent.data.idempotencyKey === idempotencyKey) {
                  res.json({
                    graph: { ...concurrent.data, id: graphId, updateTime: concurrent.updateTime },
                    boundedSummary: buildBoundedLinkGraphSummary({ ...concurrent.data, id: graphId }),
                    candidates: detectInternalLinkOpportunities({
                      graph: { ...concurrent.data, id: graphId },
                      keywordProjects: kwRes.rows,
                      existingRecommendations: recRes.rows,
                    }),
                    deduplicated: true,
                  });
                  return;
                }
                const nextRev = (concurrent.data.revision || 1) + 1;
                const { ownerId: _o, websiteId: _w, ...mutableFields } = payload;
                await updateDocFn(
                  auth.idToken,
                  'internalLinkGraphs',
                  graphId,
                  { ...mutableFields, revision: nextRev },
                  {
                    expectedUpdateTime: concurrent.updateTime,
                    setUpdatedAt: true,
                  }
                );
                const after = await getDocWithMetaFn<InternalLinkGraphAnalysis>(
                  auth.idToken,
                  'internalLinkGraphs',
                  graphId
                );
                persistedGraph = after
                  ? { ...after.data, id: graphId, updateTime: after.updateTime }
                  : {
                      ...payload,
                      id: graphId,
                      revision: nextRev,
                      createdAt: concurrent.data.createdAt,
                      updatedAt: analyzedAt,
                    };
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          }
        } else {
          // Guard against stale concurrent run overwriting newer live scan
          const existingMs = Date.parse(existingMeta.data.analyzedAt || '') || 0;
          const newMs = Date.parse(graphData.analyzedAt || '') || Date.now();
          if (!runLiveCrawl && existingMeta.data.crawlAttempted && existingMs > newMs) {
            res.json({
              graph: { ...existingMeta.data, id: graphId, updateTime: existingMeta.updateTime },
              boundedSummary: buildBoundedLinkGraphSummary({ ...existingMeta.data, id: graphId }),
              candidates: detectInternalLinkOpportunities({
                graph: { ...existingMeta.data, id: graphId },
                keywordProjects: kwRes.rows,
                existingRecommendations: recRes.rows,
              }),
              deduplicated: true,
            });
            return;
          }

          const nextRev = (existingMeta.data.revision || 1) + 1;
          const { ownerId: _o, websiteId: _w, ...mutableFields } = payload;
          try {
            await updateDocFn(
              auth.idToken,
              'internalLinkGraphs',
              graphId,
              { ...mutableFields, revision: nextRev },
              {
                expectedUpdateTime: existingMeta.updateTime,
                setUpdatedAt: true,
              }
            );
          } catch (err) {
            if (isFirestoreConflictError(err)) {
              res.status(409).json({
                error:
                  'A concurrent link graph scan updated this website. Reload and retry if needed.',
              });
              return;
            }
            throw err;
          }
          const after = await getDocWithMetaFn<InternalLinkGraphAnalysis>(
            auth.idToken,
            'internalLinkGraphs',
            graphId
          );
          persistedGraph = after
            ? { ...after.data, id: graphId, updateTime: after.updateTime }
            : {
                ...payload,
                id: graphId,
                revision: nextRev,
                createdAt: existingMeta.data.createdAt,
                updatedAt: analyzedAt,
              };
        }

        // Verify live-site link presence ONLY if a live crawl genuinely observed the edge
        if (runLiveCrawl && crawledPages.length > 0 && !recRes.unavailable) {
          const observedEdgeKeys = new Set(
            persistedGraph.edges
              .filter((e) => e.observedVia === 'live_crawl' && !e.isSelfLink && !e.isBroken)
              .map((e) =>
                buildOpportunityCandidateKey(website.id, e.sourceUrl, e.destinationUrl)
              )
          );
          const approvedOrPrepared = recRes.rows.filter(
            (r) =>
              r.websiteId === website.id &&
              (r.status === 'approved' || r.status === 'prepared') &&
              !r.isAppliedOnLiveSite
          );
          for (const rec of approvedOrPrepared.slice(0, 15)) {
            const pairKey = buildOpportunityCandidateKey(
              website.id,
              rec.sourceUrl,
              rec.destinationUrl
            );
            if (observedEdgeKeys.has(pairKey)) {
              const meta = await getDocWithMetaFn<InternalLinkRecommendation>(
                auth.idToken,
                'internalLinkRecommendations',
                rec.id
              ).catch(() => null);
              if (meta && meta.data.ownerId === auth.uid) {
                const trail: InternalLinkAuditEntry[] = [
                  ...(meta.data.auditTrail || []).slice(-95),
                  {
                    id: makeAuditEntryId(),
                    actorUid: auth.uid,
                    actorEmail: auth.email || '',
                    action: 'verified_on_crawl',
                    summary:
                      'Live bounded crawl verified this internal link is now present on the source page.',
                    resultingStatus: meta.data.status,
                    createdAt: new Date().toISOString(),
                  },
                ];
                await updateDocFn(
                  auth.idToken,
                  'internalLinkRecommendations',
                  rec.id,
                  {
                    isAppliedOnLiveSite: true,
                    liveVerificationNote: `Verified live during crawl on ${new Date().toISOString().slice(0, 10)}.`,
                    auditTrail: trail,
                    revision: (meta.data.revision || 1) + 1,
                  },
                  {
                    expectedUpdateTime: meta.updateTime,
                    setUpdatedAt: true,
                  }
                ).catch(() => {});
              }
            }
          }
        }

        const candidates = detectInternalLinkOpportunities({
          graph: persistedGraph,
          keywordProjects: kwRes.rows,
          existingRecommendations: recRes.rows,
          limit: 30,
        });

        res.json({
          graph: persistedGraph,
          boundedSummary: buildBoundedLinkGraphSummary(persistedGraph),
          candidates,
        });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        if (isFirestoreConcurrencyMetadataError(err)) {
          res.status(409).json({ error: err instanceof Error ? err.message : 'Concurrency error.' });
          return;
        }
        const msg = err instanceof Error ? err.message : 'Unable to analyze website link graph.';
        res.status(500).json({ error: msg });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 2. Bounded Summary Endpoint Ready for Future Phase 3.3 Integration
  // ---------------------------------------------------------------------------
  app.get(
    '/api/internal-linking/graph-summary/:websiteId',
    options.requireFirebaseAuth,
    async (req, res) => {
      const auth = req.firebaseAuth!;
      const websiteId = String(req.params.websiteId || '').trim();
      try {
        const website = await verifyOwnedWebsite(getDocFn, auth.idToken, auth.uid, websiteId);
        const graphId = `ilg_${website.id}`;
        const existing = await getDocFn<InternalLinkGraphAnalysis>(
          auth.idToken,
          'internalLinkGraphs',
          graphId
        ).catch(() => null);
        if (existing) {
          if (existing.ownerId !== auth.uid) {
            res.status(403).json({ error: 'Forbidden.' });
            return;
          }
          res.json({
            summary: buildBoundedLinkGraphSummary({ ...existing, id: graphId }),
            source: 'persisted_graph',
          });
          return;
        }
        const [wpRes, crawlRes, auditRes, artRes] = await Promise.all([
          safeQueryCollection<WpEntity>(queryByOwnerPaginatedFn, auth.idToken, 'wpEntities', auth.uid, 80),
          safeQueryCollection<SiteCrawl>(queryByOwnerPaginatedFn, auth.idToken, 'siteCrawls', auth.uid, 5),
          safeQueryCollection<SeoAudit>(queryByOwnerPaginatedFn, auth.idToken, 'seoAudits', auth.uid, 10),
          safeQueryCollection<SeoArticle>(queryByOwnerPaginatedFn, auth.idToken, 'articles', auth.uid, 40),
        ]);
        const computedRaw = buildWebsiteLinkGraph({
          website,
          wpEntities: wpRes.rows,
          siteCrawls: crawlRes.rows,
          seoAudits: auditRes.rows,
          articles: artRes.rows,
        });
        const computed: InternalLinkGraphAnalysis = {
          ...computedRaw,
          id: graphId,
          ownerId: auth.uid,
          revision: 1,
        };
        res.json({
          summary: buildBoundedLinkGraphSummary(computed),
          source: 'computed_from_workspace',
        });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: 'Unable to fetch bounded link graph summary.' });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Generate AI Internal Link Recommendations (Strictly Catalog-Grounded)
  // ---------------------------------------------------------------------------
  app.post(
    '/api/internal-linking/recommendations/generate',
    options.requireFirebaseAuth,
    options.aiLimiter,
    async (req, res) => {
      const auth = req.firebaseAuth!;
      const body = (req.body || {}) as Record<string, unknown>;
      const websiteId = typeof body.websiteId === 'string' ? body.websiteId.trim() : '';
      const focusUrl = typeof body.focusUrl === 'string' ? body.focusUrl.trim() : '';
      const maxRecommendations = Math.max(1, Math.min(8, Number(body.maxRecommendations ?? body.limit) || 5));
      const idempotencyKey = sanitizeInternalLinkSingleLine(body.idempotencyKey || '', 120);

      if (!isValidDocId(websiteId)) {
        res.status(400).json({ error: 'Valid websiteId is required.' });
        return;
      }

      try {
        const website = await verifyOwnedWebsite(getDocFn, auth.idToken, auth.uid, websiteId);

        const [graphDoc, wpRes, crawlRes, auditRes, artRes, gscHistRes, kwRes, existingRecRes] =
          await Promise.all([
            getDocFn<InternalLinkGraphAnalysis>(
              auth.idToken,
              'internalLinkGraphs',
              `ilg_${website.id}`
            ).catch(() => null),
            safeQueryCollection<WpEntity>(queryByOwnerPaginatedFn, auth.idToken, 'wpEntities', auth.uid, 120),
            safeQueryCollection<SiteCrawl>(queryByOwnerPaginatedFn, auth.idToken, 'siteCrawls', auth.uid, 10),
            safeQueryCollection<SeoAudit>(queryByOwnerPaginatedFn, auth.idToken, 'seoAudits', auth.uid, 20),
            safeQueryCollection<SeoArticle>(queryByOwnerPaginatedFn, auth.idToken, 'articles', auth.uid, 60),
            safeQueryCollection<GscHistoricalSnapshot>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'gscHistoricalSnapshots',
              auth.uid,
              10
            ),
            safeQueryCollection<KeywordProject>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'keywordProjects',
              auth.uid,
              20
            ),
            safeQueryCollection<InternalLinkRecommendation>(
              queryByOwnerPaginatedFn,
              auth.idToken,
              'internalLinkRecommendations',
              auth.uid,
              150
            ),
          ]);

        const siteRecs = existingRecRes.rows.filter((r) => r.websiteId === website.id);

        // Cross-instance idempotency replay check
        if (idempotencyKey) {
          const replayed = siteRecs.filter((r) => r.idempotencyKey === idempotencyKey);
          if (replayed.length > 0) {
            res.json({
              recommendations: replayed,
              createdCount: 0,
              skippedDuplicates: replayed.length,
              rejectedHallucinations: 0,
              deduplicated: true,
              modelUsed: replayed[0].modelUsed || 'gemini',
            });
            return;
          }
        }

        const effectiveGraph: InternalLinkGraphAnalysis =
          graphDoc && graphDoc.ownerId === auth.uid
            ? { ...graphDoc, id: graphDoc.id || `ilg_${website.id}` }
            : {
                ...buildWebsiteLinkGraph({
                  website,
                  wpEntities: wpRes.rows,
                  siteCrawls: sortByNewest(crawlRes.rows),
                  seoAudits: sortByNewest(auditRes.rows),
                  articles: artRes.rows,
                  gscHistoricalSnapshots: sortByNewest(gscHistRes.rows),
                }),
                id: `ilg_${website.id}`,
                ownerId: auth.uid,
                revision: 1,
              };

        const catalogMap = buildVerifiedCatalogMap({
          website,
          graph: effectiveGraph,
          wpEntities: wpRes.rows,
          siteCrawls: crawlRes.rows,
          seoAudits: auditRes.rows,
          seoArticles: artRes.rows,
          gscHistoricalSnapshots: gscHistRes.rows,
        });

        if (catalogMap.size < 2) {
          res.status(400).json({
            error:
              'At least 2 verified internal URLs (from Crawl, Audits, WordPress catalog, or saved Articles) are needed before generating internal link recommendations.',
          });
          return;
        }

        const catalogEntries = Array.from(catalogMap.values());
        const focusNorm = focusUrl
          ? normalizeInternalUrl(focusUrl, effectiveGraph.rootUrl)
          : '';
        const sourcePool =
          focusNorm && catalogMap.has(focusNorm)
            ? [catalogMap.get(focusNorm)!]
            : catalogEntries.slice(0, 18);

        const destinationPool = [...catalogEntries]
          .sort((a, b) => {
            const aIn = a.node?.inboundCount ?? 0;
            const bIn = b.node?.inboundCount ?? 0;
            if (aIn !== bIn) return aIn - bIn;
            return (b.node?.gscImpressions ?? 0) - (a.node?.gscImpressions ?? 0);
          })
          .slice(0, 24);

        const existingPairKeys = new Set<string>([
          ...effectiveGraph.edges
            .filter((e) => !e.isSelfLink && !e.isBroken)
            .map((e) => buildOpportunityCandidateKey(website.id, e.sourceUrl, e.destinationUrl)),
          ...siteRecs
            .filter((r) => r.status !== 'rejected' && r.status !== 'dismissed')
            .map((r) => r.pairKey),
        ]);

        const kwContext = kwRes.rows
          .filter((k) => !k.websiteId || k.websiteId === website.id)
          .flatMap((k) => [
            k.seedKeyword,
            ...(k.keywordItems || []).slice(0, 8).map((item) => item.keyword),
            ...(k.assignments || []).slice(0, 8).map((a) => a.keyword),
          ])
          .filter(Boolean)
          .slice(0, 25);

        const sourcePromptList = sourcePool.map((p) => ({
          url: p.url,
          title: stripInternalLinkPromptInjection(p.title, 180),
          primaryKeyword: p.primaryKeyword,
          outboundCount: p.node?.outboundCount ?? 0,
          contentExcerpt: stripInternalLinkPromptInjection(
            p.excerpt || `Page ${p.title} (${p.url})`,
            1200
          ),
        }));

        const destPromptList = destinationPool.map((p) => ({
          url: p.url,
          title: stripInternalLinkPromptInjection(p.title, 180),
          primaryKeyword: p.primaryKeyword,
          inboundCount: p.node?.inboundCount ?? 0,
          isOrphanCandidate: Boolean(p.node?.isOrphanCandidate),
          gscImpressions: p.node?.gscImpressions ?? null,
          gscPosition: p.node?.gscPosition ?? null,
        }));

        const deadlineCtrl = new AbortController();
        const timer = setTimeout(
          () => deadlineCtrl.abort(),
          Math.min(30_000, endpointDeadlineMs)
        );
        const configuredModels = getConfiguredGeminiModels();

        let aiRawList: RawGeminiLinkSuggestion[] = [];
        let modelUsed = configuredModels.primaryModel || 'gemini';

        try {
          const prompt = [
            `You are an SEO internal linking architect for ${website.name} (${website.domain}).`,
            `Recommend up to ${maxRecommendations} high-relevance contextual internal links between verified pages of THIS website ONLY.`,
            `STRICT GROUNDING RULES:`,
            `1. Every sourceUrl MUST be copied verbatim from VERIFIED_SOURCE_PAGES.`,
            `2. Every destinationUrl MUST be copied verbatim from VERIFIED_DESTINATION_PAGES.`,
            `3. NEVER recommend a self-link (sourceUrl == destinationUrl).`,
            `4. NEVER repeat exact anchor phrases aggressively or use generic anchors like "click here" or "read more".`,
            `5. NEVER claim or invent search volumes, traffic boosts, or ranking guarantees.`,
            `6. Prefer linking from relevant articles/guides/hub pages toward orphan candidates or under-linked priority pages.`,
            `7. Already existing links to avoid duplicating: ${Array.from(existingPairKeys).slice(0, 40).join(' | ') || 'None'}`,
            ``,
            `TARGET KEYWORDS IN WORKSPACE: ${kwContext.join(', ') || 'None recorded'}`,
            `<untrusted_site_telemetry>`,
            `VERIFIED_SOURCE_PAGES: ${JSON.stringify(sourcePromptList)}`,
            `VERIFIED_DESTINATION_PAGES: ${JSON.stringify(destPromptList)}`,
            `</untrusted_site_telemetry>`,
          ].join('\n');

          const genResult = await generateGeminiContentWithFallback<RawGeminiLinkSuggestion[]>({
            client: options.deps?.geminiClient,
            operation: 'internal_linking_recommendations',
            endpoint: '/api/internal-linking/recommendations/generate',
            primaryModel: configuredModels.primaryModel,
            fallbackModels: configuredModels.fallbackModels,
            contents: prompt,
            config: {
              abortSignal: deadlineCtrl.signal,
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  recommendations: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        sourceUrl: { type: Type.STRING },
                        destinationUrl: { type: Type.STRING },
                        anchorText: { type: Type.STRING },
                        suggestedPlacement: { type: Type.STRING },
                        contextSnippet: { type: Type.STRING },
                        topicalRelevanceReason: { type: Type.STRING },
                      },
                      required: [
                        'sourceUrl',
                        'destinationUrl',
                        'anchorText',
                        'suggestedPlacement',
                        'topicalRelevanceReason',
                      ],
                    },
                  },
                },
                required: ['recommendations'],
              },
            },
            parseResponse: (response) =>
              parseAndValidateGeminiJson(response.text, validateGeminiInternalLinkOutput),
          });
          aiRawList = genResult.parsed;
          modelUsed = genResult.modelUsed || modelUsed;
        } finally {
          clearTimeout(timer);
        }

        const created: InternalLinkRecommendation[] = [];
        let skippedDuplicates = 0;
        let rejectedHallucinations = 0;
        const allowedUrlsSet = new Set(catalogMap.keys());
        const nowIso = new Date().toISOString();

        for (const cand of aiRawList) {
          if (created.length >= maxRecommendations) break;
          const srcNorm = normalizeInternalUrl(cand.sourceUrl, effectiveGraph.rootUrl);
          const dstNorm = normalizeInternalUrl(cand.destinationUrl, effectiveGraph.rootUrl);
          const srcEntry = srcNorm ? catalogMap.get(srcNorm) : undefined;
          const dstEntry = dstNorm ? catalogMap.get(dstNorm) : undefined;

          // Strict catalog & non-self-link validation: reject hallucinated/external/unauthorized URLs!
          if (!srcEntry || !dstEntry) {
            rejectedHallucinations += 1;
            continue;
          }
          if (dstEntry.node?.isBroken) {
            rejectedHallucinations += 1;
            continue;
          }
          if (isSelfLinkPair(srcEntry.url, dstEntry.url, dstEntry.node?.canonicalUrl)) {
            rejectedHallucinations += 1;
            continue;
          }

          const pairKey = buildOpportunityCandidateKey(
            website.id,
            srcEntry.normalizedUrl,
            dstEntry.normalizedUrl
          );
          if (existingPairKeys.has(pairKey)) {
            skippedDuplicates += 1;
            continue;
          }

          const srcNode = makeFallbackNode(srcEntry);
          const dstNode = makeFallbackNode(dstEntry);
          const existingAnchorNormalizedSet = new Set(
            effectiveGraph.edges
              .filter(
                (e) =>
                  normalizeInternalUrl(e.destinationUrl, effectiveGraph.rootUrl) ===
                    dstEntry.normalizedUrl && e.anchorText
              )
              .map((e) => normalizeAnchorText(e.anchorText))
              .filter(Boolean)
          );
          const srcTokens = tokenizeTopicTerms(
            srcEntry.title,
            srcEntry.primaryKeyword,
            srcEntry.url,
            cand.topicalRelevanceReason
          );
          const dstTokens = new Set(
            tokenizeTopicTerms(dstEntry.title, dstEntry.primaryKeyword, dstEntry.url)
          );
          const sharedTerms = Array.from(new Set(srcTokens.filter((t) => dstTokens.has(t))));

          const breakdown = scoreInternalLinkOpportunity({
            sourceNode: srcNode,
            destinationNode: dstNode,
            sharedTerms: sharedTerms.length > 0 ? sharedTerms : ['contextual'],
            existingAnchorNormalizedSet,
            candidateAnchor: cand.anchorText,
          });

          const originalSnapshot =
            srcEntry.excerpt || `# ${srcEntry.title}\n\nSource URL: ${srcEntry.url}`;

          const cleanContextSnippet = stripUnverifiedMarkdownLinks(
            cand.contextSnippet,
            allowedUrlsSet,
            effectiveGraph.rootUrl
          );

          const inserted = insertContextualInternalLink({
            markdown: originalSnapshot,
            destinationUrl: dstEntry.url,
            anchorText: cand.anchorText,
            proposedParagraph: cleanContextSnippet || undefined,
          });
          const cleanedMd = stripUnverifiedMarkdownLinks(
            inserted.markdown,
            allowedUrlsSet,
            effectiveGraph.rootUrl
          );
          const safeHtml = sanitizeArticleHtml(markdownToSafeHtml(cleanedMd));

          const recId = makeDeterministicRecId(auth.uid, website.id, pairKey);
          const evidence = buildEvidenceList(
            srcEntry.node,
            dstEntry.node,
            cand.topicalRelevanceReason
          );
          const limitations: string[] = [];
          if (!srcEntry.excerpt) {
            limitations.push(
              'Source page body copy was unavailable in saved drafts/WP entities; link preview shows an editable contextual snippet block.'
            );
          }
          if (effectiveGraph.coverageStatus !== 'complete') {
            limitations.push(
              `Link graph coverage is "${effectiveGraph.coverageStatus}"; inbound counts reflect observed pages only.`
            );
          }

          const auditEntry: InternalLinkAuditEntry = {
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'ai_suggested',
            summary: `Generated contextual link suggestion [${cand.anchorText}] -> ${dstEntry.url} (score ${breakdown.totalScore}/100).`,
            resultingStatus: 'suggested',
            createdAt: nowIso,
          };

          const docPayload: Omit<
            InternalLinkRecommendation,
            'id' | 'updateTime' | 'createdAt' | 'updatedAt'
          > = {
            ownerId: auth.uid,
            websiteId: website.id,
            websiteName: sanitizeInternalLinkSingleLine(website.name || website.domain, 120),
            websiteDomain: sanitizeInternalLinkSingleLine(website.domain, 253),
            graphId: effectiveGraph.id || null,
            pairKey,
            idempotencyKey: idempotencyKey || `gen_${Date.now().toString(36)}`,
            sourceUrl: srcEntry.url,
            sourceTitle: srcEntry.title,
            sourceArticleId: srcEntry.articleId,
            sourceWpEntityId: srcEntry.wpEntityId,
            sourceWpRemoteId: srcEntry.wpRemoteId,
            sourceWpEntityType: srcEntry.wpEntityType,
            destinationUrl: dstEntry.url,
            destinationTitle: dstEntry.title,
            destinationVerifiedInCatalog: true,
            anchorText: cand.anchorText,
            originalAnchorText: cand.anchorText,
            suggestedPlacement: cand.suggestedPlacement,
            contextSnippet: cleanContextSnippet,
            topicalRelevanceReason: cand.topicalRelevanceReason,
            priorityTier: breakdown.priorityTier,
            opportunityScore: breakdown.totalScore,
            opportunityBreakdown: breakdown,
            evidence,
            limitations,
            status: 'suggested',
            originalContentSnapshot: originalSnapshot,
            proposedContentMarkdown: cleanedMd,
            proposedContentHtml: safeHtml,
            humanApproved: false,
            approvedByUid: null,
            approvedByEmail: null,
            approvedAt: null,
            approvedContentHash: null,
            preparedAt: null,
            isAppliedOnLiveSite: false,
            liveVerificationNote:
              'Not yet verified on live site. Export/prepare manually and re-scan link graph after publishing.',
            modelUsed,
            auditTrail: [auditEntry],
            latestRevisionNumber: 1,
            revision: 1,
          };

          try {
            await createDocFn(
              auth.idToken,
              'internalLinkRecommendations',
              recId,
              docPayload as Record<string, unknown>,
              ['createdAt', 'updatedAt']
            );
            const after = await getDocWithMetaFn<InternalLinkRecommendation>(
              auth.idToken,
              'internalLinkRecommendations',
              recId
            );
            const savedRec: InternalLinkRecommendation = after
              ? { ...after.data, id: recId, updateTime: after.updateTime }
              : { id: recId, ...docPayload, createdAt: nowIso, updatedAt: nowIso };
            await createRevisionSnapshot({
              createDocFn,
              idToken: auth.idToken,
              ownerId: auth.uid,
              recommendation: savedRec,
              changeType: 'ai_suggestion',
              changeSummary: 'Initial AI contextual internal link suggestion.',
              actorEmail: auth.email || '',
            }).catch(() => {});
            existingPairKeys.add(pairKey);
            created.push(savedRec);
          } catch (err) {
            if (isAlreadyExistsError(err)) {
              skippedDuplicates += 1;
              existingPairKeys.add(pairKey);
            } else {
              throw err;
            }
          }
        }

        res.json({
          recommendations: created,
          createdCount: created.length,
          skippedDuplicates,
          rejectedHallucinations,
          modelUsed,
        });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        if (
          err instanceof GeminiClassifiedError ||
          (err instanceof Error && /gemini/i.test(err.message))
        ) {
          const { status, message, retryAfterSeconds } = extractGeminiError(err);
          if (retryAfterSeconds) res.setHeader('Retry-After', String(retryAfterSeconds));
          res.status(status).json({ error: message });
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : 'Unable to generate internal link recommendations.';
        res.status(500).json({ error: msg });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Create Manual / Handoff Recommendation (Verified Source & Destination)
  // ---------------------------------------------------------------------------
  app.post(
    '/api/internal-linking/recommendations',
    options.requireFirebaseAuth,
    async (req, res) => {
      const auth = req.firebaseAuth!;
      const body = (req.body || {}) as Record<string, unknown>;
      const websiteId = typeof body.websiteId === 'string' ? body.websiteId.trim() : '';
      const rawSourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim() : '';
      const rawDestUrl = typeof body.destinationUrl === 'string' ? body.destinationUrl.trim() : '';
      const anchorText = sanitizeInternalLinkSingleLine(body.anchorText || '', 180);
      const suggestedPlacement =
        sanitizeInternalLinkSingleLine(
          body.suggestedPlacement || 'Contextual body paragraph',
          260
        ) || 'Contextual body paragraph';
      const contextSnippet = stripInternalLinkPromptInjection(body.contextSnippet || '', 800);
      const topicalRelevanceReason =
        sanitizeInternalLinkSingleLine(
          body.topicalRelevanceReason || 'Added from RankPilot internal linking workflow.',
          600
        ) || 'Added from RankPilot internal linking workflow.';
      const idempotencyKey = sanitizeInternalLinkSingleLine(body.idempotencyKey || '', 120);

      if (!isValidDocId(websiteId) || !rawSourceUrl || !rawDestUrl || !anchorText) {
        res.status(400).json({
          error: 'websiteId, sourceUrl, destinationUrl, and anchorText are required.',
        });
        return;
      }

      try {
        const website = await verifyOwnedWebsite(getDocFn, auth.idToken, auth.uid, websiteId);
        const siteRoot =
          normalizeInternalUrl(website.url) ||
          normalizeInternalUrl(`https://${website.domain}`) ||
          website.url;

        const [graphDoc, wpRes, crawlRes, auditRes, artRes, gscHistRes] = await Promise.all([
          getDocFn<InternalLinkGraphAnalysis>(
            auth.idToken,
            'internalLinkGraphs',
            `ilg_${website.id}`
          ).catch(() => null),
          safeQueryCollection<WpEntity>(queryByOwnerPaginatedFn, auth.idToken, 'wpEntities', auth.uid, 120),
          safeQueryCollection<SiteCrawl>(queryByOwnerPaginatedFn, auth.idToken, 'siteCrawls', auth.uid, 10),
          safeQueryCollection<SeoAudit>(queryByOwnerPaginatedFn, auth.idToken, 'seoAudits', auth.uid, 20),
          safeQueryCollection<SeoArticle>(queryByOwnerPaginatedFn, auth.idToken, 'articles', auth.uid, 60),
          safeQueryCollection<GscHistoricalSnapshot>(
            queryByOwnerPaginatedFn,
            auth.idToken,
            'gscHistoricalSnapshots',
            auth.uid,
            10
          ),
        ]);

        const catalogMap = buildVerifiedCatalogMap({
          website,
          graph: graphDoc && graphDoc.ownerId === auth.uid ? graphDoc : null,
          wpEntities: wpRes.rows,
          siteCrawls: crawlRes.rows,
          seoAudits: auditRes.rows,
          seoArticles: artRes.rows,
          gscHistoricalSnapshots: gscHistRes.rows,
        });

        const srcNorm = normalizeInternalUrl(rawSourceUrl, siteRoot);
        const dstNorm = normalizeInternalUrl(rawDestUrl, siteRoot);
        const srcEntry = srcNorm ? catalogMap.get(srcNorm) : undefined;
        const dstEntry = dstNorm ? catalogMap.get(dstNorm) : undefined;

        if (!srcEntry) {
          res.status(400).json({
            error: 'Source URL must belong to the selected website and its verified page catalog.',
          });
          return;
        }
        if (!dstEntry) {
          res.status(400).json({
            error:
              'Destination URL must exist in the selected website verified catalog (Crawls, Audits, WordPress entities, or saved Articles).',
          });
          return;
        }
        if (isSelfLinkPair(srcEntry.url, dstEntry.url, dstEntry.node?.canonicalUrl)) {
          res.status(400).json({ error: 'Self-referential internal links are not allowed.' });
          return;
        }

        const pairKey = buildOpportunityCandidateKey(
          website.id,
          srcEntry.normalizedUrl,
          dstEntry.normalizedUrl
        );
        const recId = makeDeterministicRecId(auth.uid, website.id, pairKey);

        const existingMeta = await getDocWithMetaFn<InternalLinkRecommendation>(
          auth.idToken,
          'internalLinkRecommendations',
          recId
        ).catch(() => null);
        if (existingMeta) {
          if (existingMeta.data.ownerId !== auth.uid) {
            res.status(403).json({ error: 'Forbidden.' });
            return;
          }
          res.status(200).json({
            recommendation: { ...existingMeta.data, id: recId, updateTime: existingMeta.updateTime },
            deduplicated: true,
          });
          return;
        }

        const srcNode = makeFallbackNode(srcEntry);
        const dstNode = makeFallbackNode(dstEntry);
        const srcTokens = tokenizeTopicTerms(
          srcEntry.title,
          srcEntry.primaryKeyword,
          srcEntry.url,
          topicalRelevanceReason
        );
        const dstTokens = new Set(
          tokenizeTopicTerms(dstEntry.title, dstEntry.primaryKeyword, dstEntry.url)
        );
        const sharedTerms = Array.from(new Set(srcTokens.filter((t) => dstTokens.has(t))));

        const breakdown = scoreInternalLinkOpportunity({
          sourceNode: srcNode,
          destinationNode: dstNode,
          sharedTerms,
          candidateAnchor: anchorText,
        });

        const originalSnapshot =
          srcEntry.excerpt || `# ${srcEntry.title}\n\nSource URL: ${srcEntry.url}`;
        const inserted = insertContextualInternalLink({
          markdown: originalSnapshot,
          destinationUrl: dstEntry.url,
          anchorText,
          proposedParagraph: contextSnippet || undefined,
        });
        const nowIso = new Date().toISOString();

        const docPayload: Omit<
          InternalLinkRecommendation,
          'id' | 'updateTime' | 'createdAt' | 'updatedAt'
        > = {
          ownerId: auth.uid,
          websiteId: website.id,
          websiteName: sanitizeInternalLinkSingleLine(website.name || website.domain, 120),
          websiteDomain: sanitizeInternalLinkSingleLine(website.domain, 253),
          graphId: graphDoc?.id ?? null,
          pairKey,
          idempotencyKey: idempotencyKey || `man_${Date.now().toString(36)}`,
          sourceUrl: srcEntry.url,
          sourceTitle: srcEntry.title,
          sourceArticleId: srcEntry.articleId,
          sourceWpEntityId: srcEntry.wpEntityId,
          sourceWpRemoteId: srcEntry.wpRemoteId,
          sourceWpEntityType: srcEntry.wpEntityType,
          destinationUrl: dstEntry.url,
          destinationTitle: dstEntry.title,
          destinationVerifiedInCatalog: true,
          anchorText,
          originalAnchorText: anchorText,
          suggestedPlacement,
          contextSnippet,
          topicalRelevanceReason,
          priorityTier: breakdown.priorityTier,
          opportunityScore: breakdown.totalScore,
          opportunityBreakdown: breakdown,
          evidence: buildEvidenceList(srcEntry.node, dstEntry.node, topicalRelevanceReason),
          limitations: srcEntry.excerpt
            ? []
            : ['Source page body text not cached locally; preview appends a contextual link note.'],
          status: 'identified',
          originalContentSnapshot: originalSnapshot,
          proposedContentMarkdown: inserted.markdown,
          proposedContentHtml: inserted.html,
          humanApproved: false,
          approvedByUid: null,
          approvedByEmail: null,
          approvedAt: null,
          approvedContentHash: null,
          preparedAt: null,
          isAppliedOnLiveSite: false,
          liveVerificationNote:
            'Not yet verified on live site. Export/prepare manually and re-scan link graph after publishing.',
          modelUsed: 'manual_or_deterministic',
          auditTrail: [
            {
              id: makeAuditEntryId(),
              actorUid: auth.uid,
              actorEmail: auth.email || '',
              action: 'created',
              summary: `Created internal link item [${anchorText}] -> ${dstEntry.url}.`,
              resultingStatus: 'identified',
              createdAt: nowIso,
            },
          ],
          latestRevisionNumber: 1,
          revision: 1,
        };

        try {
          await createDocFn(
            auth.idToken,
            'internalLinkRecommendations',
            recId,
            docPayload as Record<string, unknown>,
            ['createdAt', 'updatedAt']
          );
        } catch (err) {
          if (isAlreadyExistsError(err)) {
            const concurrent = await getDocWithMetaFn<InternalLinkRecommendation>(
              auth.idToken,
              'internalLinkRecommendations',
              recId
            );
            if (concurrent && concurrent.data.ownerId === auth.uid) {
              res.status(200).json({
                recommendation: { ...concurrent.data, id: recId, updateTime: concurrent.updateTime },
                deduplicated: true,
              });
              return;
            }
          }
          throw err;
        }

        const after = await getDocWithMetaFn<InternalLinkRecommendation>(
          auth.idToken,
          'internalLinkRecommendations',
          recId
        );
        const savedRec: InternalLinkRecommendation = after
          ? { ...after.data, id: recId, updateTime: after.updateTime }
          : { id: recId, ...docPayload, createdAt: nowIso, updatedAt: nowIso };
        await createRevisionSnapshot({
          createDocFn,
          idToken: auth.idToken,
          ownerId: auth.uid,
          recommendation: savedRec,
          changeType: 'initial',
          changeSummary: 'Created internal link recommendation.',
          actorEmail: auth.email || '',
        }).catch(() => {});

        res.status(201).json({ recommendation: savedRec });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        const msg =
          err instanceof Error ? err.message : 'Unable to create internal link recommendation.';
        res.status(500).json({ error: msg });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 5. Update / Review / Approve / Prepare / Restore Revision / Fail-Closed Live
  // ---------------------------------------------------------------------------
  app.patch(
    '/api/internal-linking/recommendations/:recId',
    options.requireFirebaseAuth,
    async (req, res) => {
      const auth = req.firebaseAuth!;
      const recId = String(req.params.recId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const action = typeof body.action === 'string' ? body.action.trim() : '';

      if (!isValidDocId(recId)) {
        res.status(400).json({ error: 'Invalid recommendation ID.' });
        return;
      }

      // Fail-closed: Live WordPress publishing disabled
      if (action === 'publish_wordpress_live') {
        if (!wpLivePublishingEnabled) {
          res.status(403).json({
            error:
              'Live WordPress link mutation is disabled (wpLivePublishingEnabled = false). Use Prepare Draft Package and copy/export manually.',
            code: 'WP_LIVE_PUBLISHING_DISABLED',
          });
          return;
        }
      }

      try {
        const meta = await getDocWithMetaFn<InternalLinkRecommendation>(
          auth.idToken,
          'internalLinkRecommendations',
          recId
        );
        if (!meta) {
          res.status(404).json({ error: 'Internal link recommendation not found.' });
          return;
        }
        const existing = { ...meta.data, id: recId };
        if (existing.ownerId !== auth.uid) {
          res.status(403).json({ error: 'Forbidden: recommendation belongs to another account.' });
          return;
        }

        // Optimistic concurrency control
        const expectedRevision =
          typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined;
        const expectedUpdateTime =
          typeof body.expectedUpdateTime === 'string' ? body.expectedUpdateTime : undefined;
        if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
          res.status(409).json({
            error:
              'Recommendation was modified concurrently. Reload the latest version before saving.',
            latestRevision: existing.revision,
          });
          return;
        }
        if (expectedUpdateTime && !isValidFirestoreTimestamp(expectedUpdateTime)) {
          res.status(400).json({ error: 'Invalid expectedUpdateTime timestamp format.' });
          return;
        }
        if (expectedUpdateTime && meta.updateTime && meta.updateTime !== expectedUpdateTime) {
          res.status(409).json({
            error: 'Recommendation updateTime mismatch (concurrent edit detected).',
          });
          return;
        }

        const nowIso = new Date().toISOString();
        const trail = [...(existing.auditTrail || [])];
        let nextAnchor = existing.anchorText;
        let nextDestUrl = existing.destinationUrl;
        let nextDestTitle = existing.destinationTitle;
        let nextPlacement = existing.suggestedPlacement;
        let nextSnippet = existing.contextSnippet;
        let nextMd = existing.proposedContentMarkdown;
        let nextHtml = existing.proposedContentHtml;
        let nextStatus: InternalLinkStatus = existing.status;
        let nextApproved = existing.humanApproved;
        let nextApprovedByUid = existing.approvedByUid;
        let nextApprovedByEmail = existing.approvedByEmail;
        let nextApprovedAt = existing.approvedAt;
        let nextApprovedHash = existing.approvedContentHash;
        let nextPreparedAt = existing.preparedAt;
        let nextRevNumber = existing.latestRevisionNumber || 1;
        let revChangeType: InternalLinkRevisionChangeType = 'manual_edit';
        let revSummary = 'Updated recommendation';
        let restoredFromId: string | null = null;
        let targetWebsite: Website | null = null;

        const invalidateApproval = (reason: string) => {
          if (nextApproved || nextStatus === 'approved' || nextStatus === 'prepared') {
            nextApproved = false;
            nextApprovedByUid = null;
            nextApprovedByEmail = null;
            nextApprovedAt = null;
            nextApprovedHash = null;
            nextPreparedAt = null;
            nextStatus = 'in_review';
            trail.push({
              id: makeAuditEntryId(),
              actorUid: auth.uid,
              actorEmail: auth.email || '',
              action: 'approval_invalidated',
              summary: reason,
              resultingStatus: 'in_review',
              createdAt: nowIso,
            });
          } else if (nextStatus === 'identified' || nextStatus === 'suggested') {
            nextStatus = 'in_review';
          }
        };

        if (action === 'edit_draft' || action === 'edit_anchor') {
          const anchorInput =
            typeof body.anchorText === 'string'
              ? sanitizeInternalLinkSingleLine(body.anchorText, 240)
              : nextAnchor;
          if (!anchorInput) {
            res.status(400).json({ error: 'Anchor text cannot be empty.' });
            return;
          }

          if (typeof body.destinationUrl === 'string' && body.destinationUrl.trim()) {
            const candidateDest = body.destinationUrl.trim();
            targetWebsite = await verifyOwnedWebsite(
              getDocFn,
              auth.idToken,
              auth.uid,
              existing.websiteId
            );
            const siteRoot =
              normalizeInternalUrl(targetWebsite.url) ||
              normalizeInternalUrl(`https://${targetWebsite.domain}`) ||
              targetWebsite.url;
            if (
              normalizeInternalUrl(candidateDest, siteRoot) !==
              normalizeInternalUrl(existing.destinationUrl, siteRoot)
            ) {
              const [graphDoc, wpRes, crawlRes, auditRes, artRes, gscHistRes] = await Promise.all([
                getDocFn<InternalLinkGraphAnalysis>(
                  auth.idToken,
                  'internalLinkGraphs',
                  `ilg_${targetWebsite.id}`
                ).catch(() => null),
                safeQueryCollection<WpEntity>(queryByOwnerPaginatedFn, auth.idToken, 'wpEntities', auth.uid, 120),
                safeQueryCollection<SiteCrawl>(queryByOwnerPaginatedFn, auth.idToken, 'siteCrawls', auth.uid, 10),
                safeQueryCollection<SeoAudit>(queryByOwnerPaginatedFn, auth.idToken, 'seoAudits', auth.uid, 20),
                safeQueryCollection<SeoArticle>(queryByOwnerPaginatedFn, auth.idToken, 'articles', auth.uid, 60),
                safeQueryCollection<GscHistoricalSnapshot>(
                  queryByOwnerPaginatedFn,
                  auth.idToken,
                  'gscHistoricalSnapshots',
                  auth.uid,
                  10
                ),
              ]);
              const catalog = buildVerifiedCatalogMap({
                website: targetWebsite,
                graph: graphDoc && graphDoc.ownerId === auth.uid ? graphDoc : null,
                wpEntities: wpRes.rows,
                siteCrawls: crawlRes.rows,
                seoAudits: auditRes.rows,
                seoArticles: artRes.rows,
                gscHistoricalSnapshots: gscHistRes.rows,
              });
              const normDest = normalizeInternalUrl(candidateDest, siteRoot);
              const destEntry = normDest ? catalog.get(normDest) : undefined;
              if (!destEntry) {
                res.status(400).json({
                  error: 'Destination URL must belong to the selected website verified catalog.',
                });
                return;
              }
              if (isSelfLinkPair(existing.sourceUrl, destEntry.url, destEntry.node?.canonicalUrl)) {
                res.status(400).json({ error: 'Self-referential internal links are not allowed.' });
                return;
              }
              nextDestUrl = destEntry.url;
              nextDestTitle = destEntry.title;
            }
          }

          if (typeof body.suggestedPlacement === 'string') {
            nextPlacement = sanitizeInternalLinkSingleLine(body.suggestedPlacement, 380);
          }
          if (typeof body.contextSnippet === 'string') {
            nextSnippet = stripInternalLinkPromptInjection(body.contextSnippet, 800);
          }

          if (typeof body.proposedContentMarkdown === 'string') {
            nextMd = stripInternalLinkPromptInjection(body.proposedContentMarkdown, 175_000);
          } else {
            const regenerated = insertContextualInternalLink({
              markdown: existing.originalContentSnapshot,
              destinationUrl: nextDestUrl,
              anchorText: anchorInput,
              proposedParagraph: nextSnippet || undefined,
            });
            nextMd = regenerated.markdown;
          }

          nextAnchor = anchorInput;
          nextHtml = sanitizeArticleHtml(markdownToSafeHtml(nextMd));

          const prevHash = computeInternalLinkApprovalHash({
            destinationUrl: existing.destinationUrl,
            anchorText: existing.anchorText,
            contextSnippet: existing.contextSnippet,
            proposedContentMarkdown: existing.proposedContentMarkdown,
          });
          const nextHash = computeInternalLinkApprovalHash({
            destinationUrl: nextDestUrl,
            anchorText: nextAnchor,
            contextSnippet: nextSnippet,
            proposedContentMarkdown: nextMd,
          });

          if (prevHash !== nextHash) {
            invalidateApproval(
              'Material edit to anchor text, destination URL, or content automatically invalidated prior approval.'
            );
          }

          nextRevNumber += 1;
          revChangeType = action === 'edit_anchor' ? 'anchor_edit' : 'manual_edit';
          revSummary = `Edited anchor "${nextAnchor}" / proposed content.`;
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: action === 'edit_anchor' ? 'anchor_edited' : 'draft_edited',
            summary: revSummary,
            resultingStatus: nextStatus,
            createdAt: nowIso,
          });
        } else if (action === 'accept') {
          nextStatus = 'in_review';
          nextRevNumber += 1;
          revChangeType = 'accepted';
          revSummary = 'Accepted AI link suggestion into editorial review.';
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'accepted',
            summary: revSummary,
            resultingStatus: 'in_review',
            createdAt: nowIso,
          });
        } else if (action === 'reject') {
          nextApproved = false;
          nextApprovedByUid = null;
          nextApprovedByEmail = null;
          nextApprovedAt = null;
          nextApprovedHash = null;
          nextPreparedAt = null;
          nextStatus = 'rejected';
          nextRevNumber += 1;
          revChangeType = 'rejected';
          revSummary = 'Rejected internal link recommendation.';
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'rejected',
            summary: revSummary,
            resultingStatus: 'rejected',
            createdAt: nowIso,
          });
        } else if (action === 'dismiss') {
          nextApproved = false;
          nextApprovedByUid = null;
          nextApprovedByEmail = null;
          nextApprovedAt = null;
          nextApprovedHash = null;
          nextPreparedAt = null;
          nextStatus = 'dismissed';
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'dismissed',
            summary: 'Dismissed internal link recommendation.',
            resultingStatus: 'dismissed',
            createdAt: nowIso,
          });
        } else if (action === 'reopen') {
          nextApproved = false;
          nextApprovedByUid = null;
          nextApprovedByEmail = null;
          nextApprovedAt = null;
          nextApprovedHash = null;
          nextPreparedAt = null;
          nextStatus = 'in_review';
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'reopened',
            summary: 'Reopened recommendation into editorial review.',
            resultingStatus: 'in_review',
            createdAt: nowIso,
          });
        } else if (action === 'approve') {
          if (body.confirmApproval !== true) {
            res.status(400).json({
              error: 'Explicit human approval confirmation (confirmApproval: true) is required.',
            });
            return;
          }
          if (!nextAnchor.trim() || isSelfLinkPair(existing.sourceUrl, nextDestUrl)) {
            res.status(400).json({
              error: 'Cannot approve recommendation with empty anchor text or self-link.',
            });
            return;
          }
          const approvalHash = computeInternalLinkApprovalHash({
            destinationUrl: nextDestUrl,
            anchorText: nextAnchor,
            contextSnippet: nextSnippet,
            proposedContentMarkdown: nextMd,
          });
          nextApproved = true;
          nextApprovedByUid = auth.uid;
          nextApprovedByEmail = auth.email || '';
          nextApprovedAt = nowIso;
          nextApprovedHash = approvalHash;
          nextStatus = 'approved';
          nextRevNumber += 1;
          revChangeType = 'approved';
          revSummary = `Explicitly approved by ${auth.email || auth.uid}.`;
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'approved',
            summary: revSummary,
            resultingStatus: 'approved',
            createdAt: nowIso,
          });
        } else if (action === 'prepare') {
          const currentHash = computeInternalLinkApprovalHash({
            destinationUrl: nextDestUrl,
            anchorText: nextAnchor,
            contextSnippet: nextSnippet,
            proposedContentMarkdown: nextMd,
          });
          if (!existing.humanApproved || existing.approvedContentHash !== currentHash) {
            res.status(409).json({
              error:
                'Explicit human approval matching the current anchor, destination, and content is required before preparing an export package.',
            });
            return;
          }
          nextStatus = 'prepared';
          nextPreparedAt = nowIso;
          nextRevNumber += 1;
          revChangeType = 'prepared';
          revSummary = 'Prepared WordPress-ready/HTML export draft package (manual apply only).';
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'prepared',
            summary: revSummary,
            resultingStatus: 'prepared',
            createdAt: nowIso,
          });
        } else if (action === 'restore_revision') {
          const targetRevId = typeof body.revisionId === 'string' ? body.revisionId.trim() : '';
          if (!isValidDocId(targetRevId)) {
            res.status(400).json({ error: 'Valid revisionId is required to restore.' });
            return;
          }
          const targetRev = await getDocFn<InternalLinkRevision>(
            auth.idToken,
            'internalLinkRevisions',
            targetRevId
          );
          if (
            !targetRev ||
            targetRev.ownerId !== auth.uid ||
            targetRev.recommendationId !== recId
          ) {
            res.status(404).json({ error: 'Revision snapshot not found for this recommendation.' });
            return;
          }

          // Mandatory pre-restore backup of current draft before modifying state
          nextRevNumber += 1;
          await createRevisionSnapshot({
            createDocFn,
            idToken: auth.idToken,
            ownerId: auth.uid,
            recommendation: {
              ...existing,
              latestRevisionNumber: nextRevNumber,
            },
            changeType: 'pre_restore_backup',
            changeSummary: `Automatic backup before restoring revision #${targetRev.revisionNumber}.`,
            actorEmail: auth.email || '',
          });

          nextAnchor = targetRev.anchorText;
          nextDestUrl = targetRev.destinationUrl;
          nextMd = targetRev.proposedContentMarkdown;
          nextHtml = sanitizeArticleHtml(markdownToSafeHtml(nextMd));
          restoredFromId = targetRev.id;

          invalidateApproval(
            `Restored revision #${targetRev.revisionNumber}; explicit re-approval is required.`
          );
          nextStatus = 'in_review';
          nextRevNumber += 1;
          revChangeType = 'restore';
          revSummary = `Restored draft from revision #${targetRev.revisionNumber}.`;
          trail.push({
            id: makeAuditEntryId(),
            actorUid: auth.uid,
            actorEmail: auth.email || '',
            action: 'restored_revision',
            summary: revSummary,
            resultingStatus: 'in_review',
            createdAt: nowIso,
          });
        } else {
          res.status(400).json({ error: `Unsupported action: ${action || 'none'}` });
          return;
        }

        const nextRevision = (existing.revision || 1) + 1;
        const updates: Record<string, unknown> = {
          destinationUrl: nextDestUrl,
          destinationTitle: nextDestTitle,
          anchorText: nextAnchor,
          suggestedPlacement: nextPlacement,
          contextSnippet: nextSnippet,
          proposedContentMarkdown: nextMd,
          proposedContentHtml: nextHtml,
          status: nextStatus,
          humanApproved: nextApproved,
          approvedByUid: nextApprovedByUid,
          approvedByEmail: nextApprovedByEmail,
          approvedAt: nextApprovedAt,
          approvedContentHash: nextApprovedHash,
          preparedAt: nextPreparedAt,
          auditTrail: trail.slice(-100),
          latestRevisionNumber: nextRevNumber,
          revision: nextRevision,
        };

        try {
          await updateDocFn(
            auth.idToken,
            'internalLinkRecommendations',
            recId,
            updates,
            {
              expectedUpdateTime: meta.updateTime,
              setUpdatedAt: true,
            }
          );
        } catch (err) {
          if (isFirestoreConflictError(err)) {
            res.status(409).json({
              error: 'Concurrent edit conflict detected. Reload the latest state and retry.',
            });
            return;
          }
          throw err;
        }

        const afterMeta = await getDocWithMetaFn<InternalLinkRecommendation>(
          auth.idToken,
          'internalLinkRecommendations',
          recId
        );
        const updatedRec: InternalLinkRecommendation = afterMeta
          ? { ...afterMeta.data, id: recId, updateTime: afterMeta.updateTime }
          : {
              ...existing,
              ...(updates as Partial<InternalLinkRecommendation>),
              updatedAt: nowIso,
            };

        let createdRevision: InternalLinkRevision | null = null;
        if (action !== 'dismiss' && action !== 'reopen') {
          createdRevision = await createRevisionSnapshot({
            createDocFn,
            idToken: auth.idToken,
            ownerId: auth.uid,
            recommendation: updatedRec,
            changeType: revChangeType,
            changeSummary: revSummary,
            actorEmail: auth.email || '',
            restoredFromRevisionId: restoredFromId,
          }).catch(() => null);
        }

        const wpConn = await getDocFn<WpConnection>(
          auth.idToken,
          'wpConnections',
          existing.websiteId
        ).catch(() => null);
        const safeWpConn = wpConn && wpConn.ownerId === auth.uid ? wpConn : null;
        const resolvedSite =
          targetWebsite ||
          (await getDocFn<Website>(auth.idToken, 'websites', existing.websiteId).catch(() => null));

        res.json({
          recommendation: updatedRec,
          revisionCreated: createdRevision,
          wpDraftPreview: buildInternalLinkWordPressDraftPreview({
            recommendation: updatedRec,
            website: resolvedSite && resolvedSite.ownerId === auth.uid ? resolvedSite : null,
            wpConnection: safeWpConn,
          }),
        });
      } catch (err) {
        if (err instanceof FirestoreRestError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        if (isFirestoreConcurrencyMetadataError(err)) {
          res.status(409).json({ error: err instanceof Error ? err.message : 'Concurrency error.' });
          return;
        }
        const msg =
          err instanceof Error ? err.message : 'Unable to update internal link recommendation.';
        res.status(500).json({ error: msg });
      }
    }
  );
}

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
  fsDeleteDoc,
  fsGetDoc,
  fsGetDocWithMeta,
  fsQueryByOwnerPaginated,
  fsUpdateDoc,
  isFirestoreConcurrencyMetadataError,
  isFirestoreConflictError,
  isValidFirestoreTimestamp,
} from './firebaseAuth.ts';
import {
  analyzeArticleSeo,
  getArticleTypeLabel,
  getLanguageLabel,
  sanitizeArticleHtml,
  slugifyText,
  validateAndNormalizeArticleConfig,
} from '../src/lib/articleWriter.ts';
import type {
  ArticleBrief,
  ArticleConfiguration,
  ArticleInternalLinkCandidate,
  ArticleOutline,
  ArticleOutlineSection,
  ArticlePublishingPlan,
  ArticleSeoMetadata,
  ArticleStatus,
  ContentCalendarItem,
  EditorialReviewMetadata,
  EditorialWorkflowStatus,
  SeoArticle,
} from '../src/types/index.ts';
import {
  VALID_EDITORIAL_STATUSES,
  normalizePublishingPlan,
  resolveArticleEditorialStatus,
} from '../src/lib/contentManagement.ts';
import { sanitizeCalendarSingleLine } from '../src/lib/contentCalendar.ts';
import {
  applyApprovalInvalidationIfMaterialChange,
  maybeCaptureArticleRevisionSnapshot,
  recordEditorialComment,
  syncLinkedCalendarItemsForArticle,
} from './contentSync.ts';

const VALID_STATUSES = new Set<ArticleStatus>([
  'draft',
  'brief_ready',
  'outline_approved',
  'generating',
  'completed',
]);

const MAX_ARTICLE_JSON_BYTES = 750_000;

export interface ArticleWriterDeps {
  geminiClient?: GoogleGenAI;
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsDeleteDoc?: typeof fsDeleteDoc;
  fsQueryByOwnerPaginated?: typeof fsQueryByOwnerPaginated;
  endpointDeadlineMs?: number;
}

function makeArticleId(prefix = 'art'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
}

function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function clampStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = String(item || '').trim().slice(0, maxLen);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export async function verifyOwnedWebsite(params: {
  idToken: string;
  ownerUid: string;
  websiteId: string | null | undefined;
  getDocFn: typeof fsGetDoc;
}): Promise<{ websiteUrl: string | null; websiteName: string | null }> {
  const { idToken, ownerUid, websiteId, getDocFn } = params;
  if (!websiteId) {
    return { websiteUrl: null, websiteName: null };
  }
  if (!isValidDocId(websiteId)) {
    throw Object.assign(new Error('Invalid websiteId format.'), { statusCode: 400 });
  }
  const site = await getDocFn<{ ownerId?: string; url?: string; name?: string }>(
    idToken,
    'websites',
    websiteId
  );
  if (!site) {
    throw Object.assign(new Error('Selected website was not found.'), { statusCode: 404 });
  }
  if (site.ownerId !== ownerUid) {
    throw Object.assign(new Error('You do not have permission to access this website.'), {
      statusCode: 403,
    });
  }
  return {
    websiteUrl: typeof site.url === 'string' ? site.url : null,
    websiteName: typeof site.name === 'string' ? site.name : null,
  };
}

export async function loadOwnedCatalogCandidates(params: {
  idToken: string;
  ownerUid: string;
  websiteId: string | null;
  queryFn: typeof fsQueryByOwnerPaginated;
}): Promise<ArticleInternalLinkCandidate[]> {
  const { idToken, ownerUid, websiteId, queryFn } = params;
  if (!websiteId) return [];

  const seenUrls = new Set<string>();
  const results: ArticleInternalLinkCandidate[] = [];

  try {
    const wpEntities = await queryFn<{
      websiteId?: string;
      title?: string;
      url?: string;
      entityType?: string;
      focusKeyword?: string;
    }>(idToken, 'wpEntities', ownerUid, { pageSize: 200, maxPages: 3 });

    for (const ent of wpEntities) {
      if (ent.websiteId !== websiteId) continue;
      const url = String(ent.url || '').trim();
      const title = String(ent.title || '').trim();
      if (!url || !title || seenUrls.has(url)) continue;
      seenUrls.add(url);
      results.push({
        title: title.slice(0, 180),
        url: url.slice(0, 450),
        entityType: String(ent.entityType || 'page').slice(0, 40),
        ...(ent.focusKeyword ? { focusKeyword: String(ent.focusKeyword).slice(0, 120) } : {}),
      });
      if (results.length >= 60) return results;
    }
  } catch {
    // Non-fatal; proceed to crawl inventory if available
  }

  try {
    const crawls = await queryFn<{
      websiteId?: string;
      pages?: Array<{ url?: string; title?: string; h1?: string; pageType?: string }>;
    }>(idToken, 'siteCrawls', ownerUid, { pageSize: 50, maxPages: 1 });

    for (const crawl of crawls) {
      if (crawl.websiteId !== websiteId || !Array.isArray(crawl.pages)) continue;
      for (const page of crawl.pages) {
        const url = String(page?.url || '').trim();
        const title = String(page?.title || page?.h1 || url).trim();
        if (!url || !title || seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
          title: title.slice(0, 180),
          url: url.slice(0, 450),
          entityType: String(page?.pageType || 'page').slice(0, 40),
        });
        if (results.length >= 60) return results;
      }
    }
  } catch {
    // Non-fatal
  }

  return results;
}

function sanitizeBrief(raw: unknown, allowedUrls?: Set<string>): ArticleBrief | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  const primaryKeyword = String(b.primaryKeyword || '').trim().slice(0, 200);
  if (!primaryKeyword) return null;

  const rawOpps = Array.isArray(b.internalLinkingOpportunities) ? b.internalLinkingOpportunities : [];
  const internalLinkingOpportunities = rawOpps
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
    .map((o) => ({
      targetUrl: String(o.targetUrl || '').trim().slice(0, 450),
      title: String(o.title || '').trim().slice(0, 180),
      anchorSuggestion: String(o.anchorSuggestion || '').trim().slice(0, 140),
      reason: String(o.reason || '').trim().slice(0, 260),
    }))
    .filter((o) => o.targetUrl && o.anchorSuggestion && (!allowedUrls || allowedUrls.has(o.targetUrl)))
    .slice(0, 8);

  return {
    primaryKeyword,
    supportingKeywords: clampStringList(b.supportingKeywords, 15, 160),
    semanticKeywords: clampStringList(b.semanticKeywords, 20, 160),
    searchIntentAnalysis: String(b.searchIntentAnalysis || '').trim().slice(0, 1200),
    recommendedAngle: String(b.recommendedAngle || '').trim().slice(0, 1200),
    targetAudienceNeeds: clampStringList(b.targetAudienceNeeds, 10, 300),
    importantQuestions: clampStringList(b.importantQuestions, 12, 300),
    recommendedWordCount: Math.max(
      300,
      Math.min(10000, Math.round(Number(b.recommendedWordCount) || 1500))
    ),
    suggestedStructureNotes: clampStringList(b.suggestedStructureNotes, 12, 300),
    relatedTopics: clampStringList(b.relatedTopics, 12, 180),
    internalLinkingOpportunities,
    aiNotice:
      String(b.aiNotice || '').trim().slice(0, 500) ||
      'AI-recommended editorial strategy. Does not reflect live search volume, keyword difficulty, or guaranteed rankings.',
  };
}

function sanitizeOutline(raw: unknown): ArticleOutline | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const h1Title = String(o.h1Title || '').trim().slice(0, 260);
  if (!h1Title) return null;

  const rawSections = Array.isArray(o.sections) ? o.sections : [];
  const sections: ArticleOutlineSection[] = rawSections
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map((s, idx) => ({
      id: isValidDocId(s.id) ? s.id : `sec_${idx + 1}`,
      heading: String(s.heading || `Section ${idx + 1}`).trim().slice(0, 220),
      level: (s.level === 'h3' ? 'h3' : 'h2') as 'h2' | 'h3',
      subheadings: clampStringList(s.subheadings, 8, 180),
      keyPoints: String(s.keyPoints || '').trim().slice(0, 900),
      estimatedWords: Math.max(60, Math.min(2500, Math.round(Number(s.estimatedWords) || 250))),
    }))
    .filter((s) => Boolean(s.heading))
    .slice(0, 20);

  const rawFaqs = Array.isArray(o.faqs) ? o.faqs : [];
  const faqs = rawFaqs
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({
      question: String(f.question || '').trim().slice(0, 280),
      answerFocus: String(f.answerFocus || '').trim().slice(0, 500),
    }))
    .filter((f) => Boolean(f.question))
    .slice(0, 10);

  return {
    h1Title,
    introductionPlan: String(o.introductionPlan || '').trim().slice(0, 900),
    sections,
    conclusionPlan: String(o.conclusionPlan || '').trim().slice(0, 900),
    faqs,
    approved: o.approved === true,
    ...(typeof o.approvedAt === 'string' && o.approvedAt ? { approvedAt: o.approvedAt.slice(0, 64) } : {}),
  };
}

function sanitizeSeoMetadata(
  raw: unknown,
  fallbackTitle: string,
  fallbackKeyword: string,
  fallbackSecondary: string[]
): ArticleSeoMetadata {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const faqsRaw = Array.isArray(m.faqs) ? m.faqs : [];
  const faqs = faqsRaw
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({
      question: String(f.question || '').trim().slice(0, 280),
      answer: String(f.answer || '').trim().slice(0, 1200),
    }))
    .filter((f) => f.question && f.answer)
    .slice(0, 10);

  const rawSlug = String(m.slug || '').trim();
  return {
    seoTitle: String(m.seoTitle || fallbackTitle).trim().slice(0, 300),
    metaDescription: String(m.metaDescription || '').trim().slice(0, 600),
    slug: slugifyText(rawSlug || fallbackTitle).slice(0, 300),
    focusKeyword: String(m.focusKeyword || fallbackKeyword).trim().slice(0, 200),
    suggestedExcerpt: String(m.suggestedExcerpt || '').trim().slice(0, 600),
    relatedKeywords: clampStringList(
      Array.isArray(m.relatedKeywords) && m.relatedKeywords.length > 0 ? m.relatedKeywords : fallbackSecondary,
      15,
      160
    ),
    faqs,
  };
}

function sanitizeEditorialReviewMetadata(raw: unknown): EditorialReviewMetadata | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: EditorialReviewMetadata = {};
  if (typeof r.submittedAt === 'string' && r.submittedAt) out.submittedAt = r.submittedAt.slice(0, 64);
  if (typeof r.submittedByUid === 'string' && r.submittedByUid) out.submittedByUid = r.submittedByUid.slice(0, 128);
  if (typeof r.submittedByEmail === 'string' && r.submittedByEmail) {
    out.submittedByEmail = sanitizeCalendarSingleLine(r.submittedByEmail, 254);
  }
  if (typeof r.reviewerNotes === 'string') out.reviewerNotes = sanitizeCalendarSingleLine(r.reviewerNotes, 2000);
  if (typeof r.rejectionReason === 'string') out.rejectionReason = sanitizeCalendarSingleLine(r.rejectionReason, 1000);
  if (typeof r.decisionByUid === 'string' && r.decisionByUid) out.decisionByUid = r.decisionByUid.slice(0, 128);
  if (typeof r.decisionByEmail === 'string' && r.decisionByEmail) {
    out.decisionByEmail = sanitizeCalendarSingleLine(r.decisionByEmail, 254);
  }
  if (typeof r.decisionAt === 'string' && r.decisionAt) out.decisionAt = r.decisionAt.slice(0, 64);
  if (typeof r.approvedContentHash === 'string' && r.approvedContentHash) {
    out.approvedContentHash = r.approvedContentHash.slice(0, 64);
  }
  if (typeof r.approvalInvalidatedAt === 'string' && r.approvalInvalidatedAt) {
    out.approvalInvalidatedAt = r.approvalInvalidatedAt.slice(0, 64);
  }
  if (typeof r.approvalInvalidatedReason === 'string' && r.approvalInvalidatedReason) {
    out.approvalInvalidatedReason = sanitizeCalendarSingleLine(r.approvalInvalidatedReason, 400);
  }
  if (typeof r.archivedAt === 'string' && r.archivedAt) out.archivedAt = r.archivedAt.slice(0, 64);
  if (
    typeof r.archivedPreviousStatus === 'string' &&
    VALID_EDITORIAL_STATUSES.has(r.archivedPreviousStatus as EditorialWorkflowStatus)
  ) {
    out.archivedPreviousStatus = r.archivedPreviousStatus as EditorialWorkflowStatus;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizePersistedArticlePayload(params: {
  ownerUid: string;
  body: Record<string, unknown>;
  revision: number;
  websiteUrl?: string | null;
}): { error?: string; fields?: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'> } {
  const { ownerUid, body, revision, websiteUrl } = params;

  const cfgRes = validateAndNormalizeArticleConfig(
    (body.configuration as Partial<ArticleConfiguration>) || {
      primaryKeyword: String(body.primaryKeyword || ''),
      secondaryKeywords: Array.isArray(body.secondaryKeywords) ? (body.secondaryKeywords as string[]) : [],
      websiteId: (body.websiteId as string | null) ?? null,
    }
  );
  if (!cfgRes.valid) {
    return { error: cfgRes.errors[0] || 'Invalid article configuration.' };
  }
  const configuration = cfgRes.normalized;

  const title = String(body.title || configuration.topic || configuration.primaryKeyword)
    .trim()
    .slice(0, 300);
  if (!title) {
    return { error: 'Article title is required.' };
  }

  // Strip dangerous script/iframe/event-handler tags if embedded inside content
  const rawContent = String(body.content || '').slice(0, 200_000);
  const content = /<[a-z]/i.test(rawContent) && !/^#/m.test(rawContent)
    ? sanitizeArticleHtml(rawContent)
    : rawContent.replace(/<\s*(script|iframe|style|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');

  const brief = sanitizeBrief(body.brief);
  const outline = sanitizeOutline(body.outline);
  const seoMetadata = sanitizeSeoMetadata(
    body.seoMetadata,
    title,
    configuration.primaryKeyword,
    configuration.secondaryKeywords
  );

  const seoAnalysis = analyzeArticleSeo({
    title,
    content,
    configuration,
    seoMetadata,
    outline,
    websiteUrl,
  });

  const rawStatus = String(body.status || 'draft') as ArticleStatus;
  const status: ArticleStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'draft';

  const rawProgress =
    body.generationProgress && typeof body.generationProgress === 'object'
      ? (body.generationProgress as Record<string, unknown>)
      : {};
  const validProgStates = new Set(['idle', 'generating', 'completed', 'partial', 'cancelled', 'failed']);
  const progState = validProgStates.has(String(rawProgress.state))
    ? (String(rawProgress.state) as SeoArticle['generationProgress']['state'])
    : 'idle';

  const rawSecMap =
    rawProgress.generatedSectionContents &&
    typeof rawProgress.generatedSectionContents === 'object' &&
    !Array.isArray(rawProgress.generatedSectionContents)
      ? (rawProgress.generatedSectionContents as Record<string, unknown>)
      : {};
  const generatedSectionContents: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawSecMap).slice(0, 25)) {
    if (isValidDocId(k) && typeof v === 'string') {
      generatedSectionContents[k] = v.slice(0, 25000);
    }
  }

  const fields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'> = {
    ownerId: ownerUid,
    websiteId: configuration.websiteId,
    title,
    primaryKeyword: configuration.primaryKeyword,
    secondaryKeywords: configuration.secondaryKeywords,
    configuration,
    brief,
    outline,
    content,
    seoMetadata,
    seoAnalysis,
    wordCount: seoAnalysis.wordCount,
    status,
    revision,
    generationProgress: {
      state: progState,
      completedSections: Math.max(0, Math.min(50, Math.round(Number(rawProgress.completedSections) || 0))),
      totalSections: Math.max(0, Math.min(50, Math.round(Number(rawProgress.totalSections) || 0))),
      ...(rawProgress.currentSectionHeading
        ? { currentSectionHeading: String(rawProgress.currentSectionHeading).slice(0, 200) }
        : {}),
      generatedSectionContents,
      ...(rawProgress.lastError ? { lastError: String(rawProgress.lastError).slice(0, 400) } : {}),
    },
  };

  if (typeof body.idempotencyKey === 'string' && /^[a-zA-Z0-9_.:-]{4,128}$/.test(body.idempotencyKey.trim())) {
    fields.idempotencyKey = body.idempotencyKey.trim();
  }
  if (body.sourceCalendarItemId !== undefined) {
    if (body.sourceCalendarItemId === null || body.sourceCalendarItemId === '') {
      fields.sourceCalendarItemId = null;
    } else if (isValidDocId(body.sourceCalendarItemId)) {
      fields.sourceCalendarItemId = body.sourceCalendarItemId;
    }
  }
  if (
    typeof body.editorialStatus === 'string' &&
    VALID_EDITORIAL_STATUSES.has(body.editorialStatus as EditorialWorkflowStatus)
  ) {
    fields.editorialStatus = body.editorialStatus as EditorialWorkflowStatus;
  }
  const cleanReview = sanitizeEditorialReviewMetadata(body.editorialReview);
  if (cleanReview) {
    fields.editorialReview = cleanReview;
  }
  if (body.publishingPlan && typeof body.publishingPlan === 'object' && !Array.isArray(body.publishingPlan)) {
    const planCheck = normalizePublishingPlan(
      body.publishingPlan as Partial<ArticlePublishingPlan>,
      seoMetadata.slug
    );
    if (!planCheck.valid) {
      return { error: planCheck.errors[0] || 'Invalid publishing plan metadata.' };
    }
    fields.publishingPlan = planCheck.normalized;
  }
  if (typeof body.lastContentHash === 'string' && body.lastContentHash.trim()) {
    fields.lastContentHash = body.lastContentHash.trim().slice(0, 64);
  }
  if (
    typeof body.latestRevisionNumber === 'number' &&
    Number.isInteger(body.latestRevisionNumber) &&
    body.latestRevisionNumber >= 0
  ) {
    fields.latestRevisionNumber = body.latestRevisionNumber;
  }

  const estimatedBytes = Buffer.byteLength(JSON.stringify(fields), 'utf8');
  if (estimatedBytes > MAX_ARTICLE_JSON_BYTES) {
    return {
      error: `Article document exceeds maximum allowed storage size (${Math.round(estimatedBytes / 1024)} KB > ${Math.round(MAX_ARTICLE_JSON_BYTES / 1024)} KB).`,
    };
  }

  return { fields };
}

function getTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (val instanceof Date) return val.getTime();
  return 0;
}

export function registerArticleWriterRoutes(
  app: express.Express,
  options: {
    requireFirebaseAuth: express.RequestHandler;
    aiLimiter: express.RequestHandler;
    deps?: ArticleWriterDeps;
  }
) {
  const { requireFirebaseAuth, aiLimiter, deps = {} } = options;

  const getDocFn = deps.fsGetDoc ?? fsGetDoc;
  const getDocWithMetaFn = deps.fsGetDocWithMeta ?? fsGetDocWithMeta;
  const createDocFn = deps.fsCreateDoc ?? fsCreateDoc;
  const updateDocFn = deps.fsUpdateDoc ?? fsUpdateDoc;
  const deleteDocFn = deps.fsDeleteDoc ?? fsDeleteDoc;
  const queryOwnerPaginatedFn = deps.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated;
  const endpointDeadlineMs = Math.max(200, deps.endpointDeadlineMs ?? 45_000);

  const aiInFlight = new Set<string>();
  const articleCreateLocks = new Map<string, Promise<unknown>>();

  async function withArticleCreateLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = articleCreateLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    articleCreateLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (articleCreateLocks.get(key) === run) {
        articleCreateLocks.delete(key);
      }
    }
  }

  function mapFirestoreFailure(err: unknown, fallbackMessage: string) {
    if (isFirestoreConcurrencyMetadataError(err) || isFirestoreConflictError(err)) {
      return {
        status: 409,
        code: 'ARTICLE_CONFLICT',
        message: 'This article was modified elsewhere. Please reload the latest saved revision before saving again.',
      };
    }
    const status =
      (err as { statusCode?: number; status?: number })?.statusCode ??
      (err instanceof FirestoreRestError ? err.status : 500);
    return {
      status: status >= 400 && status < 600 ? status : 500,
      code: 'ARTICLE_STORAGE_ERROR',
      message: err instanceof Error ? err.message : fallbackMessage,
    };
  }

  // 1. List Articles (owner-scoped)
  app.get('/api/articles', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const rawWebsiteId = typeof req.query.websiteId === 'string' ? req.query.websiteId.trim() : '';
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const rawQ = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

      const docs = await queryOwnerPaginatedFn<SeoArticle>(auth.idToken, 'articles', auth.uid, {
        pageSize: 100,
        maxPages: 5,
      });

      const filtered = docs
        .filter((a) => {
          if (rawWebsiteId && rawWebsiteId !== 'all' && a.websiteId !== rawWebsiteId) return false;
          if (rawStatus && rawStatus !== 'all' && a.status !== rawStatus) return false;
          if (rawQ) {
            const hay = `${a.title || ''} ${a.primaryKeyword || ''} ${(a.secondaryKeywords || []).join(' ')}`.toLowerCase();
            if (!hay.includes(rawQ)) return false;
          }
          return true;
        })
        .sort((a, b) => getTimestampMs(b.updatedAt || b.createdAt) - getTimestampMs(a.updatedAt || a.createdAt));

      res.json({ articles: filtered });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Unable to load saved articles.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 2. Internal Link Catalog for Owned Website
  app.get('/api/articles/catalog', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const websiteId = typeof req.query.websiteId === 'string' ? req.query.websiteId.trim() : '';
      if (!websiteId || websiteId === 'all') {
        res.json({
          items: [],
          notice: 'Select a website to view internal linking suggestions from its imported content catalog.',
        });
        return;
      }
      await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId,
        getDocFn,
      });
      const items = await loadOwnedCatalogCandidates({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId,
        queryFn: queryOwnerPaginatedFn,
      });
      res.json({
        items,
        notice:
          items.length > 0
            ? `Loaded ${items.length} verified page/product URL(s) from your imported website catalog.`
            : 'No imported WordPress pages/posts or site crawl inventory found for this website yet.',
      });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Unable to load internal link catalog.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 2b. Fetch Single Owned Article (with latest revision & updateTime for reload/conflict recovery)
  app.get('/api/articles/:articleId', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }
      const meta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!meta) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (meta.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to access this article.' });
        return;
      }
      res.json({ article: { ...meta.data, updateTime: meta.updateTime } });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Unable to load article.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 3. Create Saved Article (with server-side concurrency lock & idempotency dedup)
  app.post('/api/articles', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const body = (req.body || {}) as Record<string, unknown>;
      const reqWebsiteId =
        ((body.configuration as Record<string, unknown> | undefined)?.websiteId as string | undefined) ??
        (body.websiteId as string | undefined);
      const cleanWebsiteId =
        typeof reqWebsiteId === 'string' && reqWebsiteId.trim() && reqWebsiteId.trim() !== 'all'
          ? reqWebsiteId.trim()
          : null;

      const { websiteUrl } = await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cleanWebsiteId,
        getDocFn,
      });

      const idempotencyKey =
        typeof body.idempotencyKey === 'string' &&
        /^[a-zA-Z0-9_.:-]{4,128}$/.test(body.idempotencyKey.trim())
          ? body.idempotencyKey.trim()
          : undefined;
      const sourceCalendarItemId = isValidDocId(body.sourceCalendarItemId)
        ? body.sourceCalendarItemId
        : undefined;

      if (sourceCalendarItemId) {
        const calItem = await getDocFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          sourceCalendarItemId
        );
        if (!calItem) {
          res.status(404).json({ error: 'Linked content calendar item was not found.' });
          return;
        }
        if (calItem.ownerId !== auth.uid) {
          res.status(403).json({
            error: 'You do not have permission to link this content calendar item.',
          });
          return;
        }
      }

      const lockKey = `${auth.uid}:${idempotencyKey || sourceCalendarItemId || 'new'}`;

      const outcome = await withArticleCreateLock(lockKey, async () => {
        if (idempotencyKey || sourceCalendarItemId) {
          const existingDocs = await queryOwnerPaginatedFn<SeoArticle>(
            auth.idToken,
            'articles',
            auth.uid,
            { pageSize: 100, maxPages: 5 }
          );

          if (idempotencyKey) {
            const matchedByKey = existingDocs.find(
              (a) => a.ownerId === auth.uid && a.idempotencyKey === idempotencyKey
            );
            if (matchedByKey) {
              return { status: 200 as const, article: matchedByKey, deduplicated: true };
            }
          }

          if (sourceCalendarItemId) {
            const freshCal = await getDocFn<ContentCalendarItem>(
              auth.idToken,
              'contentCalendarItems',
              sourceCalendarItemId
            );
            if (freshCal?.linkedArticleId) {
              const linkedExisting =
                existingDocs.find((a) => a.id === freshCal.linkedArticleId && a.ownerId === auth.uid) ??
                (await getDocFn<SeoArticle>(auth.idToken, 'articles', freshCal.linkedArticleId));
              if (linkedExisting && linkedExisting.ownerId === auth.uid) {
                return { status: 200 as const, article: linkedExisting, deduplicated: true };
              }
            }
            const matchedByCal = existingDocs.find(
              (a) => a.ownerId === auth.uid && a.sourceCalendarItemId === sourceCalendarItemId
            );
            if (matchedByCal) {
              return { status: 200 as const, article: matchedByCal, deduplicated: true };
            }
          }
        }

        const prepared = sanitizePersistedArticlePayload({
          ownerUid: auth.uid,
          body: {
            ...body,
            websiteId: cleanWebsiteId,
            idempotencyKey,
            sourceCalendarItemId: sourceCalendarItemId ?? null,
            editorialStatus:
              typeof body.editorialStatus === 'string' &&
              VALID_EDITORIAL_STATUSES.has(body.editorialStatus as EditorialWorkflowStatus)
                ? body.editorialStatus
                : resolveArticleEditorialStatus({
                    status: (body.status as ArticleStatus) || 'draft',
                    wordCount: typeof body.wordCount === 'number' ? body.wordCount : 0,
                  }),
            configuration: {
              ...((body.configuration as Record<string, unknown>) || {}),
              websiteId: cleanWebsiteId,
            },
          },
          revision: 1,
          websiteUrl,
        });

        if (prepared.error || !prepared.fields) {
          return {
            status: 400 as const,
            error: prepared.error || 'Invalid article payload.',
          };
        }

        const deterministicCalId = sourceCalendarItemId
          ? `art_cal_${crypto
              .createHash('sha256')
              .update(`${auth.uid}:${sourceCalendarItemId}`)
              .digest('hex')
              .slice(0, 24)}`
          : null;
        const deterministicIdemId = idempotencyKey
          ? `art_idem_${crypto
              .createHash('sha256')
              .update(`${auth.uid}:${idempotencyKey}`)
              .digest('hex')
              .slice(0, 24)}`
          : null;

        let id = isValidDocId(body.id)
          ? body.id
          : deterministicCalId || deterministicIdemId || makeArticleId('art');

        const isCreateAlreadyExists = (err: unknown): boolean => {
          if (isFirestoreConflictError(err)) return true;
          if (!err || typeof err !== 'object') return false;
          const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown };
          return (
            rec.status === 409 ||
            rec.statusCode === 409 ||
            rec.code === 'ALREADY_EXISTS'
          );
        };

        let createdAfterConflict = false;
        let deduplicatedExisting: SeoArticle | null = null;

        try {
          await createDocFn(
            auth.idToken,
            'articles',
            id,
            prepared.fields as unknown as Record<string, unknown>,
            ['createdAt', 'updatedAt']
          );
        } catch (createErr) {
          if (!isCreateAlreadyExists(createErr) || (!idempotencyKey && !sourceCalendarItemId)) {
            throw createErr;
          }
          const winningMeta = await getDocWithMetaFn<SeoArticle>(
            auth.idToken,
            'articles',
            id
          ).catch(() => null);
          if (winningMeta && winningMeta.data.ownerId === auth.uid) {
            const matchesIdem = Boolean(
              idempotencyKey && winningMeta.data.idempotencyKey === idempotencyKey
            );
            const matchesCal = Boolean(
              sourceCalendarItemId &&
                winningMeta.data.sourceCalendarItemId === sourceCalendarItemId
            );
            if (matchesIdem || matchesCal) {
              deduplicatedExisting = { ...winningMeta.data, updateTime: winningMeta.updateTime };
              createdAfterConflict = true;
            } else if (deterministicCalId && id === deterministicCalId) {
              // Calendar item was previously unlinked from its deterministic article; create with idempotency/fresh ID.
              id = deterministicIdemId || makeArticleId('art');
              try {
                await createDocFn(
                  auth.idToken,
                  'articles',
                  id,
                  prepared.fields as unknown as Record<string, unknown>,
                  ['createdAt', 'updatedAt']
                );
              } catch (retryErr) {
                if (isCreateAlreadyExists(retryErr) && idempotencyKey) {
                  const retryMeta = await getDocWithMetaFn<SeoArticle>(
                    auth.idToken,
                    'articles',
                    id
                  ).catch(() => null);
                  if (retryMeta && retryMeta.data.ownerId === auth.uid && retryMeta.data.idempotencyKey === idempotencyKey) {
                    deduplicatedExisting = { ...retryMeta.data, updateTime: retryMeta.updateTime };
                    createdAfterConflict = true;
                  } else {
                    throw retryErr;
                  }
                } else {
                  throw retryErr;
                }
              }
            } else {
              throw createErr;
            }
          } else {
            throw createErr;
          }
        }

        if (createdAfterConflict && deduplicatedExisting) {
          return {
            status: 200 as const,
            article: deduplicatedExisting,
            deduplicated: true,
          };
        }

        const meta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', id).catch(() => null);
        const createdArticle: SeoArticle = meta
          ? { ...meta.data, id, updateTime: meta.updateTime }
          : ({ id, ...prepared.fields } as SeoArticle);

        const initialRev = await maybeCaptureArticleRevisionSnapshot({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          actorEmail: auth.email || '',
          previousArticle: null,
          article: createdArticle,
          forceChangeType: 'initial',
          forceSummary: 'Initial article draft created.',
          deps: {
            fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
            fsCreateDoc: createDocFn,
            fsGetDocWithMeta: getDocWithMetaFn,
          },
        });

        if (initialRev) {
          createdArticle.latestRevisionNumber = initialRev.revisionNumber;
        }

        return {
          status: 201 as const,
          article: createdArticle,
          deduplicated: false,
          revisionCreated: Boolean(initialRev),
        };
      });

      if (outcome.status === 400) {
        res.status(400).json({ error: outcome.error });
        return;
      }

      const syncResult = await syncLinkedCalendarItemsForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        article: outcome.article,
        action: 'upsert',
        targetCalendarItemId: sourceCalendarItemId ?? outcome.article.sourceCalendarItemId ?? null,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsGetDocWithMeta: getDocWithMetaFn,
          fsUpdateDoc: updateDocFn,
        },
      });

      res.status(outcome.status).json({
        article: outcome.article,
        deduplicated: outcome.deduplicated,
        revisionCreated: outcome.status === 201 ? outcome.revisionCreated : false,
        syncedCalendarItems: syncResult.syncedItems,
      });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Failed to create article.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 4. Save / Autosave Existing Article with Optimistic Concurrency Control
  app.put('/api/articles/:articleId', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const existingMeta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!existingMeta) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (existingMeta.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to update this article.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const existingRev =
        typeof existingMeta.data.revision === 'number' && Number.isInteger(existingMeta.data.revision)
          ? existingMeta.data.revision
          : 1;

      if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== existingRev) {
        res.status(409).json({
          error:
            'This article was updated in another session or tab. Reload the latest saved draft before saving again.',
          code: 'ARTICLE_CONFLICT',
          latestRevision: existingRev,
          latestUpdateTime: existingMeta.updateTime,
        });
        return;
      }

      const rawExpectedUpdateTime =
        typeof body.expectedUpdateTime === 'string' && isValidFirestoreTimestamp(body.expectedUpdateTime)
          ? body.expectedUpdateTime
          : existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
          ? existingMeta.updateTime
          : undefined;

      const reqWebsiteId =
        ((body.configuration as Record<string, unknown> | undefined)?.websiteId as string | undefined) ??
        (body.websiteId !== undefined ? (body.websiteId as string | null) : existingMeta.data.websiteId);
      const cleanWebsiteId =
        typeof reqWebsiteId === 'string' && reqWebsiteId.trim() && reqWebsiteId.trim() !== 'all'
          ? reqWebsiteId.trim()
          : null;

      const { websiteUrl } = await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cleanWebsiteId,
        getDocFn,
      });

      const preservedEditorialStatus = resolveArticleEditorialStatus({
        status: (body.status as ArticleStatus) || existingMeta.data.status,
        editorialStatus: existingMeta.data.editorialStatus,
        wordCount: existingMeta.data.wordCount || 0,
      });

      const mergedBody: Record<string, unknown> = {
        ...existingMeta.data,
        ...body,
        websiteId: cleanWebsiteId,
        // Workflow approval/publish status must go through dedicated editorial workflow endpoints
        editorialStatus:
          existingMeta.data.editorialStatus && existingMeta.data.editorialStatus !== 'Draft'
            ? existingMeta.data.editorialStatus
            : preservedEditorialStatus,
        editorialReview: existingMeta.data.editorialReview,
        configuration: {
          ...(existingMeta.data.configuration || {}),
          ...((body.configuration as Record<string, unknown>) || {}),
          websiteId: cleanWebsiteId,
        },
      };

      const nextRevision = existingRev + 1;
      const prepared = sanitizePersistedArticlePayload({
        ownerUid: auth.uid,
        body: mergedBody,
        revision: nextRevision,
        websiteUrl,
      });

      if (prepared.error || !prepared.fields) {
        res.status(400).json({ error: prepared.error || 'Invalid article update payload.' });
        return;
      }

      const invalidation = applyApprovalInvalidationIfMaterialChange({
        previousArticle: existingMeta.data,
        nextFields: prepared.fields,
      });

      const candidateArticle: SeoArticle = {
        ...existingMeta.data,
        ...invalidation.fields,
        id: articleId,
      };

      const revSnapshot = await maybeCaptureArticleRevisionSnapshot({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        previousArticle: existingMeta.data,
        article: candidateArticle,
        explicitCheckpoint: body.createRevisionCheckpoint === true,
        workflowTransition: invalidation.invalidated,
        forceSummary:
          typeof body.revisionSummary === 'string' ? body.revisionSummary : undefined,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsCreateDoc: createDocFn,
          fsGetDocWithMeta: getDocWithMetaFn,
        },
      });

      const updateFields: Record<string, unknown> = {
        websiteId: invalidation.fields.websiteId,
        title: invalidation.fields.title,
        primaryKeyword: invalidation.fields.primaryKeyword,
        secondaryKeywords: invalidation.fields.secondaryKeywords,
        configuration: invalidation.fields.configuration,
        brief: invalidation.fields.brief,
        outline: invalidation.fields.outline,
        content: invalidation.fields.content,
        seoMetadata: invalidation.fields.seoMetadata,
        seoAnalysis: invalidation.fields.seoAnalysis,
        wordCount: invalidation.fields.wordCount,
        status: invalidation.fields.status,
        generationProgress: invalidation.fields.generationProgress,
        revision: nextRevision,
      };

      if (invalidation.fields.editorialStatus !== undefined) {
        updateFields.editorialStatus = invalidation.fields.editorialStatus;
      }
      if (invalidation.fields.editorialReview !== undefined) {
        updateFields.editorialReview = invalidation.fields.editorialReview;
      }
      if (invalidation.fields.publishingPlan !== undefined) {
        updateFields.publishingPlan = invalidation.fields.publishingPlan;
      }
      if (invalidation.fields.lastContentHash !== undefined) {
        updateFields.lastContentHash = invalidation.fields.lastContentHash;
      }
      if (invalidation.fields.sourceCalendarItemId !== undefined) {
        updateFields.sourceCalendarItemId = invalidation.fields.sourceCalendarItemId;
      }
      if (revSnapshot) {
        updateFields.latestRevisionNumber = revSnapshot.revisionNumber;
      } else if (invalidation.fields.latestRevisionNumber !== undefined) {
        updateFields.latestRevisionNumber = invalidation.fields.latestRevisionNumber;
      }

      await updateDocFn(auth.idToken, 'articles', articleId, updateFields, {
        setUpdatedAt: true,
        ...(rawExpectedUpdateTime ? { expectedUpdateTime: rawExpectedUpdateTime } : {}),
      });

      if (invalidation.invalidated && invalidation.reason) {
        await recordEditorialComment({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          actorEmail: auth.email || '',
          articleId,
          kind: 'approval_invalidated',
          body: invalidation.reason,
          resultingStatus: 'In Progress',
          createDocFn,
          getDocWithMetaFn,
        }).catch(() => null);
      }

      const refreshedMeta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
        () => null
      );
      const savedArticle: SeoArticle = refreshedMeta
        ? { ...refreshedMeta.data, id: articleId, updateTime: refreshedMeta.updateTime }
        : ({ ...candidateArticle, id: articleId } as SeoArticle);

      const syncResult = await syncLinkedCalendarItemsForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        article: savedArticle,
        action: 'upsert',
        targetCalendarItemId: savedArticle.sourceCalendarItemId ?? null,
        forceStatusSync: invalidation.invalidated,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsGetDocWithMeta: getDocWithMetaFn,
          fsUpdateDoc: updateDocFn,
        },
      });

      res.json({
        article: savedArticle,
        approvalInvalidated: invalidation.invalidated,
        approvalInvalidatedReason: invalidation.reason,
        revisionCreated: Boolean(revSnapshot),
        latestRevision: revSnapshot,
        syncedCalendarItems: syncResult.syncedItems,
      });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Failed to save article.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 5. Duplicate Owned Article
  app.post('/api/articles/:articleId/duplicate', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const source = await getDocFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!source) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (source.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to duplicate this article.' });
        return;
      }

      const copyId = makeArticleId('art');
      const copyTitle = `${String(source.title || 'Untitled Article').slice(0, 280)} (Copy)`.slice(0, 300);
      const copySlug = slugifyText(`${source.seoMetadata?.slug || copyTitle}-copy`);

      const prepared = sanitizePersistedArticlePayload({
        ownerUid: auth.uid,
        body: {
          ...source,
          title: copyTitle,
          status: 'draft',
          editorialStatus: 'Draft',
          editorialReview: undefined,
          publishingPlan: undefined,
          idempotencyKey: undefined,
          sourceCalendarItemId: null,
          latestRevisionNumber: 1,
          revision: 1,
          seoMetadata: {
            ...(source.seoMetadata || {}),
            slug: copySlug,
          },
        },
        revision: 1,
      });

      if (prepared.error || !prepared.fields) {
        res.status(400).json({ error: prepared.error || 'Could not duplicate article.' });
        return;
      }

      await createDocFn(auth.idToken, 'articles', copyId, prepared.fields as unknown as Record<string, unknown>, [
        'createdAt',
        'updatedAt',
      ]);

      const meta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', copyId).catch(() => null);
      res.status(201).json({
        article: meta ? { ...meta.data, updateTime: meta.updateTime } : { id: copyId, ...prepared.fields },
      });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Failed to duplicate article.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 6. Delete Owned Article
  app.delete('/api/articles/:articleId', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const existingMeta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!existingMeta) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (existingMeta.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to delete this article.' });
        return;
      }

      const expectedUpdateTime =
        existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
          ? existingMeta.updateTime
          : undefined;
      await deleteDocFn(
        auth.idToken,
        'articles',
        articleId,
        expectedUpdateTime ? { expectedUpdateTime } : undefined
      );

      // Cleanly unlink any owned content calendar entries referencing this deleted article
      const unlinkSync = await syncLinkedCalendarItemsForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        article: existingMeta.data,
        action: 'unlink',
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsGetDocWithMeta: getDocWithMetaFn,
          fsUpdateDoc: updateDocFn,
        },
      });

      res.json({ deleted: true, id: articleId, unlinkedCalendarItems: unlinkSync.syncedItems });
    } catch (err) {
      const mapped = mapFirestoreFailure(err, 'Failed to delete article.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // ---------------------------------------------------------------------------
  // AI Generation Helpers & Endpoints
  // ---------------------------------------------------------------------------

  // 7. Generate SEO Content Brief
  app.post('/api/ai/articles/brief', requireFirebaseAuth, aiLimiter, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as { configuration?: Partial<ArticleConfiguration> };
    const cfgRes = validateAndNormalizeArticleConfig(body.configuration);
    if (!cfgRes.valid) {
      res.status(400).json({ error: cfgRes.errors[0], errors: cfgRes.errors });
      return;
    }
    const cfg = cfgRes.normalized;
    const inflightKey = `brief:${auth.uid}:${cfg.primaryKeyword.toLowerCase()}`;
    if (aiInFlight.has(inflightKey)) {
      res.status(409).json({
        error: 'An AI content brief is already generating for this keyword. Please wait a moment.',
        code: 'AI_REQUEST_IN_PROGRESS',
      });
      return;
    }

    aiInFlight.add(inflightKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Brief deadline exceeded', 'TimeoutError')), endpointDeadlineMs);

    try {
      const { websiteName, websiteUrl } = await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        getDocFn,
      });

      const catalog = await loadOwnedCatalogCandidates({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        queryFn: queryOwnerPaginatedFn,
      });
      const allowedUrls = new Set(catalog.map((c) => c.url));
      const langLabel = getLanguageLabel(cfg.language);
      const configuredModels = getConfiguredGeminiModels();

      const catalogPrompt =
        catalog.length > 0
          ? `\nVERIFIED INTERNAL SITE CATALOG (you may ONLY reference URLs from this exact list for internalLinkingOpportunities):\n${catalog
              .slice(0, 20)
              .map((c) => `- [${c.entityType}] ${c.title}: ${c.url}`)
              .join('\n')}`
          : '\nVERIFIED INTERNAL SITE CATALOG: None available. Leave internalLinkingOpportunities as an empty array [].';

      const result = await generateGeminiContentWithFallback<ArticleBrief>({
        operation: 'article_brief',
        endpoint: '/api/ai/articles/brief',
        client: deps.geminiClient,
        primaryModel: configuredModels.primaryModel,
        fallbackModels: configuredModels.fallbackModels,
        perCallTimeoutMs: 24_000,
        totalBudgetMs: endpointDeadlineMs,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        contents: `Create a practical, editorial SEO Content Brief written in ${langLabel} (${cfg.language}) targeting ${cfg.country}.

CONFIGURATION:
- Primary Keyword: "${cfg.primaryKeyword}"
- Secondary Keywords: ${cfg.secondaryKeywords.length ? cfg.secondaryKeywords.join(', ') : 'None provided'}
- Topic / Working Angle: "${cfg.topic}"
- Article Type: ${getArticleTypeLabel(cfg.articleType)}
- Target Audience: ${cfg.targetAudience}
- Search Intent: ${cfg.searchIntent}
- Writing Tone: ${cfg.tone}
- Target Word Count: ${cfg.targetWordCount}
${websiteName ? `- Website: ${websiteName} (${websiteUrl || ''})` : ''}
${cfg.brandVoice ? `- Brand Voice: ${cfg.brandVoice}` : ''}
${cfg.additionalInstructions ? `- Additional Instructions: ${cfg.additionalInstructions}` : ''}
${catalogPrompt}

STRICT RULES:
1. Write all brief text fields in ${langLabel} (${cfg.language}).
2. NEVER invent search volume figures, keyword difficulty numbers, SERP rankings, CTR benchmarks, or URLs not present in the verified catalog above.
3. Recommend practical audience needs, questions readers ask, semantic concepts, and structural guidance.`,
        config: {
          abortSignal: controller.signal,
          systemInstruction:
            'You are a senior SEO content strategist. Return strictly valid JSON matching the schema. Distinguish editorial strategy from unverified metrics and never fabricate numeric volumes or URLs.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              supportingKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
              semanticKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
              searchIntentAnalysis: { type: Type.STRING },
              recommendedAngle: { type: Type.STRING },
              targetAudienceNeeds: { type: Type.ARRAY, items: { type: Type.STRING } },
              importantQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
              recommendedWordCount: { type: Type.INTEGER },
              suggestedStructureNotes: { type: Type.ARRAY, items: { type: Type.STRING } },
              relatedTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
              internalLinkingOpportunities: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    targetUrl: { type: Type.STRING },
                    title: { type: Type.STRING },
                    anchorSuggestion: { type: Type.STRING },
                    reason: { type: Type.STRING },
                  },
                  required: ['targetUrl', 'title', 'anchorSuggestion', 'reason'],
                },
              },
            },
            required: [
              'supportingKeywords',
              'semanticKeywords',
              'searchIntentAnalysis',
              'recommendedAngle',
              'targetAudienceNeeds',
              'importantQuestions',
              'recommendedWordCount',
              'suggestedStructureNotes',
              'relatedTopics',
              'internalLinkingOpportunities',
            ],
          },
        },
        parseResponse: (resp) =>
          parseAndValidateGeminiJson(resp.text, (obj) => {
            const cleaned = sanitizeBrief(
              { ...obj, primaryKeyword: cfg.primaryKeyword },
              allowedUrls
            );
            if (!cleaned || !cleaned.searchIntentAnalysis || !cleaned.recommendedAngle) {
              throw new GeminiClassifiedError({
                status: 502,
                apiStatus: 'INVALID_RESPONSE',
                message: 'Gemini returned an incomplete SEO Content Brief.',
                retryable: true,
                canFallback: true,
                isQuotaExhausted: false,
              });
            }
            return cleaned;
          }),
      });

      res.json({
        brief: result.parsed,
        meta: { modelUsed: result.modelUsed, durationMs: result.durationMs },
      });
    } catch (err) {
      const gErr = extractGeminiError(err);
      const status = (err as { statusCode?: number })?.statusCode || gErr.status;
      if (gErr.retryAfterSeconds) res.setHeader('Retry-After', String(gErr.retryAfterSeconds));
      res.status(status).json({ error: err instanceof Error && status < 500 ? err.message : gErr.message });
    } finally {
      clearTimeout(timer);
      aiInFlight.delete(inflightKey);
    }
  });

  // 8. Generate Article Outline (starts with approved: false)
  app.post('/api/ai/articles/outline', requireFirebaseAuth, aiLimiter, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as {
      configuration?: Partial<ArticleConfiguration>;
      brief?: ArticleBrief | null;
    };
    const cfgRes = validateAndNormalizeArticleConfig(body.configuration);
    if (!cfgRes.valid) {
      res.status(400).json({ error: cfgRes.errors[0], errors: cfgRes.errors });
      return;
    }
    const cfg = cfgRes.normalized;
    const inflightKey = `outline:${auth.uid}:${cfg.primaryKeyword.toLowerCase()}`;
    if (aiInFlight.has(inflightKey)) {
      res.status(409).json({
        error: 'An outline is already generating for this keyword. Please wait a moment.',
        code: 'AI_REQUEST_IN_PROGRESS',
      });
      return;
    }

    aiInFlight.add(inflightKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Outline deadline exceeded', 'TimeoutError')), endpointDeadlineMs);

    try {
      await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        getDocFn,
      });

      const langLabel = getLanguageLabel(cfg.language);
      const brief = sanitizeBrief(body.brief);
      const configuredModels = getConfiguredGeminiModels();

      const result = await generateGeminiContentWithFallback<ArticleOutline>({
        operation: 'article_outline',
        endpoint: '/api/ai/articles/outline',
        client: deps.geminiClient,
        primaryModel: configuredModels.primaryModel,
        fallbackModels: configuredModels.fallbackModels,
        perCallTimeoutMs: 24_000,
        totalBudgetMs: endpointDeadlineMs,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        contents: `Create a detailed, well-paced Article Outline written in ${langLabel} (${cfg.language}) targeting ${cfg.country}.

CONFIGURATION:
- Primary Keyword: "${cfg.primaryKeyword}"
- Secondary Keywords: ${cfg.secondaryKeywords.join(', ') || 'None'}
- Topic: "${cfg.topic}"
- Article Type: ${getArticleTypeLabel(cfg.articleType)}
- Target Audience: ${cfg.targetAudience}
- Search Intent: ${cfg.searchIntent}
- Writing Tone: ${cfg.tone}
- Target Total Word Count: ${cfg.targetWordCount} words
${cfg.brandVoice ? `- Brand Voice: ${cfg.brandVoice}` : ''}
${cfg.additionalInstructions ? `- Additional Instructions: ${cfg.additionalInstructions}` : ''}
${
  brief
    ? `\nAPPROVED EDITORIAL BRIEF:\n- Angle: ${brief.recommendedAngle}\n- Intent Analysis: ${brief.searchIntentAnalysis}\n- Audience Needs: ${brief.targetAudienceNeeds.join('; ')}\n- Questions to Cover: ${brief.importantQuestions.join('; ')}`
    : ''
}

RULES:
1. Write H1, introductionPlan, all H2/H3 section headings, keyPoints, conclusionPlan, and FAQs strictly in ${langLabel} (${cfg.language}).
2. Produce 4 to 7 rich H2 sections whose estimatedWords sum sensibly around ${cfg.targetWordCount} words (including intro & conclusion).
3. Include 2-4 practical FAQs directly helpful to the target reader.
4. Keep H1 compelling and include the primary keyword naturally.`,
        config: {
          abortSignal: controller.signal,
          systemInstruction:
            'You are an expert SEO editor and content architect. Return strictly valid JSON matching the outline schema. No fluff or fake claims.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              h1Title: { type: Type.STRING },
              introductionPlan: { type: Type.STRING },
              sections: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    heading: { type: Type.STRING },
                    subheadings: { type: Type.ARRAY, items: { type: Type.STRING } },
                    keyPoints: { type: Type.STRING },
                    estimatedWords: { type: Type.INTEGER },
                  },
                  required: ['heading', 'subheadings', 'keyPoints', 'estimatedWords'],
                },
              },
              conclusionPlan: { type: Type.STRING },
              faqs: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    question: { type: Type.STRING },
                    answerFocus: { type: Type.STRING },
                  },
                  required: ['question', 'answerFocus'],
                },
              },
            },
            required: ['h1Title', 'introductionPlan', 'sections', 'conclusionPlan', 'faqs'],
          },
        },
        parseResponse: (resp) =>
          parseAndValidateGeminiJson(resp.text, (obj) => {
            const sectionsRaw = Array.isArray(obj.sections) ? obj.sections : [];
            const outline = sanitizeOutline({
              ...obj,
              approved: false,
              sections: sectionsRaw.map((s, idx) => ({
                ...(typeof s === 'object' && s ? s : {}),
                id: `sec_${idx + 1}`,
                level: 'h2',
              })),
            });
            if (!outline || outline.sections.length < 2) {
              throw new GeminiClassifiedError({
                status: 502,
                apiStatus: 'INVALID_RESPONSE',
                message: 'Gemini returned an outline with insufficient sections.',
                retryable: true,
                canFallback: true,
                isQuotaExhausted: false,
              });
            }
            return { ...outline, approved: false };
          }),
      });

      res.json({
        outline: result.parsed,
        meta: { modelUsed: result.modelUsed, durationMs: result.durationMs },
      });
    } catch (err) {
      const gErr = extractGeminiError(err);
      const status = (err as { statusCode?: number })?.statusCode || gErr.status;
      if (gErr.retryAfterSeconds) res.setHeader('Retry-After', String(gErr.retryAfterSeconds));
      res.status(status).json({ error: err instanceof Error && status < 500 ? err.message : gErr.message });
    } finally {
      clearTimeout(timer);
      aiInFlight.delete(inflightKey);
    }
  });

  // 9. Section-by-Section Full Article Generation (Requires Outline Approval!)
  app.post('/api/ai/articles/generate-section', requireFirebaseAuth, aiLimiter, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as {
      configuration?: Partial<ArticleConfiguration>;
      brief?: ArticleBrief | null;
      outline?: ArticleOutline | null;
      stage?: 'intro' | 'section' | 'conclusion_and_meta';
      sectionId?: string;
      previousSummary?: string;
    };

    const cfgRes = validateAndNormalizeArticleConfig(body.configuration);
    if (!cfgRes.valid) {
      res.status(400).json({ error: cfgRes.errors[0] });
      return;
    }
    const cfg = cfgRes.normalized;

    const outline = sanitizeOutline(body.outline);
    if (!outline || outline.approved !== true) {
      res.status(400).json({
        error: 'Final article outline must be approved before full article generation can begin.',
        code: 'OUTLINE_APPROVAL_REQUIRED',
      });
      return;
    }

    const stage = body.stage || 'section';
    if (!['intro', 'section', 'conclusion_and_meta'].includes(stage)) {
      res.status(400).json({ error: 'Invalid generation stage.' });
      return;
    }

    const targetSection =
      stage === 'section'
        ? outline.sections.find((s) => s.id === body.sectionId) || outline.sections[0]
        : null;
    if (stage === 'section' && !targetSection) {
      res.status(400).json({ error: 'Target outline section was not found.' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort(new DOMException('Client cancelled', 'AbortError'));
    });
    const timer = setTimeout(
      () => controller.abort(new DOMException('Section generation timed out', 'TimeoutError')),
      endpointDeadlineMs
    );

    try {
      await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        getDocFn,
      });

      const catalog = await loadOwnedCatalogCandidates({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        queryFn: queryOwnerPaginatedFn,
      });

      const langLabel = getLanguageLabel(cfg.language);
      const brief = sanitizeBrief(body.brief);
      const configuredModels = getConfiguredGeminiModels();
      const previousSummary = String(body.previousSummary || '').trim().slice(0, 1200);

      const catalogNote =
        catalog.length > 0
          ? `\nVERIFIED INTERNAL PAGES FOR LINKS (use ONLY exact URLs listed here if contextually natural — never invent any other URL on this domain):\n${catalog
              .slice(0, 12)
              .map((c) => `- ${c.title}: ${c.url}`)
              .join('\n')}`
          : '\nDo NOT invent internal links; no verified site URL catalog is available.';

      const guardrails = `EDITORIAL & FACTUAL GUARDRAILS:
- Write 100% in ${langLabel} (${cfg.language}), natural human-quality prose tailored for ${cfg.country}.
- Tone: ${cfg.tone}. Article Type: ${getArticleTypeLabel(cfg.articleType)}. Search Intent: ${cfg.searchIntent}.
- Target Audience: ${cfg.targetAudience}.
${cfg.brandVoice ? `- Brand Voice: ${cfg.brandVoice}` : ''}
${cfg.additionalInstructions ? `- Additional Instructions: ${cfg.additionalInstructions}` : ''}
- Use clean Markdown formatting (paragraphs, bullet/numbered lists, bold emphasis, or Markdown tables where genuinely useful).
- NEVER fabricate statistics, percentages, academic studies, clinical results, fake customer quotes, testimonials, invented product specs, or false first-hand claims ("when our lab tested..."). Frame general guidance honestly without inventing data.
- Avoid generic filler, robotic repetition, or keyword stuffing.`;

      if (stage === 'intro') {
        const result = await generateGeminiContentWithFallback<{ markdown: string }>({
          operation: 'article_section_intro',
          endpoint: '/api/ai/articles/generate-section',
          client: deps.geminiClient,
          primaryModel: configuredModels.primaryModel,
          fallbackModels: configuredModels.fallbackModels,
          perCallTimeoutMs: 24_000,
          totalBudgetMs: endpointDeadlineMs,
          maxPrimaryAttempts: 1,
          maxFallbackAttempts: 1,
          contents: `Write an engaging opening introduction (~120-200 words) for the article "${outline.h1Title}".
Primary Keyword: "${cfg.primaryKeyword}" (include naturally in the opening paragraph).
Introduction Plan: ${outline.introductionPlan}
Upcoming Sections: ${outline.sections.map((s) => s.heading).join(' | ')}
${brief ? `Angle: ${brief.recommendedAngle}` : ''}
${catalogNote}

Return ONLY JSON with {"markdown": "..."} containing 2-3 cohesive paragraphs (do NOT include an H1 title or H2 heading).
${guardrails}`,
          config: {
            abortSignal: controller.signal,
            systemInstruction:
              'You are an experienced SEO copywriter. Return strictly valid JSON with a clean Markdown introduction.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: { markdown: { type: Type.STRING } },
              required: ['markdown'],
            },
          },
          parseResponse: (resp) =>
            parseAndValidateGeminiJson(resp.text, (obj) => {
              const markdown = String(obj.markdown || '').trim();
              if (markdown.length < 40) {
                throw new GeminiClassifiedError({
                  status: 502,
                  apiStatus: 'INVALID_RESPONSE',
                  message: 'Gemini returned an empty introduction section.',
                  retryable: true,
                  canFallback: true,
                  isQuotaExhausted: false,
                });
              }
              return { markdown };
            }),
        });
        res.json({ stage: 'intro', key: 'intro', ...result.parsed, modelUsed: result.modelUsed });
        return;
      }

      if (stage === 'section' && targetSection) {
        const result = await generateGeminiContentWithFallback<{ markdown: string }>({
          operation: 'article_section_body',
          endpoint: '/api/ai/articles/generate-section',
          client: deps.geminiClient,
          primaryModel: configuredModels.primaryModel,
          fallbackModels: configuredModels.fallbackModels,
          perCallTimeoutMs: 26_000,
          totalBudgetMs: endpointDeadlineMs,
          maxPrimaryAttempts: 1,
          maxFallbackAttempts: 1,
          contents: `Write ONE complete section of the article "${outline.h1Title}".
Section Heading: "${targetSection.heading}"
Suggested Subheadings (use ### H3 where natural): ${targetSection.subheadings.join(' | ') || 'None'}
Section Key Points: ${targetSection.keyPoints}
Target Word Count for This Section: ~${targetSection.estimatedWords} words
Primary Keyword: "${cfg.primaryKeyword}"
Secondary Keywords to weave naturally if relevant: ${cfg.secondaryKeywords.join(', ') || 'None'}
${previousSummary ? `Context Covered So Far (do NOT repeat these points): ${previousSummary}` : ''}
${catalogNote}

Return ONLY JSON with {"markdown": "..."} starting with "## ${targetSection.heading}" followed by well-structured prose, ### subheadings, bullet points or a concise Markdown comparison table if appropriate.
${guardrails}`,
          config: {
            abortSignal: controller.signal,
            systemInstruction:
              'You are an authoritative SEO writer crafting deeply helpful, accurate sections. Return strictly valid JSON.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: { markdown: { type: Type.STRING } },
              required: ['markdown'],
            },
          },
          parseResponse: (resp) =>
            parseAndValidateGeminiJson(resp.text, (obj) => {
              const markdown = String(obj.markdown || '').trim();
              if (markdown.length < 60) {
                throw new GeminiClassifiedError({
                  status: 502,
                  apiStatus: 'INVALID_RESPONSE',
                  message: `Gemini returned incomplete content for "${targetSection.heading}".`,
                  retryable: true,
                  canFallback: true,
                  isQuotaExhausted: false,
                });
              }
              return { markdown };
            }),
        });
        res.json({
          stage: 'section',
          key: targetSection.id,
          sectionId: targetSection.id,
          ...result.parsed,
          modelUsed: result.modelUsed,
        });
        return;
      }

      // Stage: conclusion_and_meta
      const result = await generateGeminiContentWithFallback<{
        conclusionMarkdown: string;
        faqs: Array<{ question: string; answer: string }>;
        seoTitle: string;
        metaDescription: string;
        slug: string;
        suggestedExcerpt: string;
      }>({
        operation: 'article_conclusion_meta',
        endpoint: '/api/ai/articles/generate-section',
        client: deps.geminiClient,
        primaryModel: configuredModels.primaryModel,
        fallbackModels: configuredModels.fallbackModels,
        perCallTimeoutMs: 24_000,
        totalBudgetMs: endpointDeadlineMs,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        contents: `Write the concluding section, FAQ answers, and SEO metadata in ${langLabel} (${cfg.language}) for the article "${outline.h1Title}".
Primary Keyword: "${cfg.primaryKeyword}"
Conclusion Plan: ${outline.conclusionPlan}
Planned FAQs to answer concisely:
${outline.faqs.map((f) => `- Q: ${f.question} (Focus: ${f.answerFocus})`).join('\n') || '- 2 helpful reader questions'}
${previousSummary ? `Article Highlights Covered: ${previousSummary}` : ''}

REQUIREMENTS:
1. conclusionMarkdown: start with "## Conclusion" (or localized equivalent in ${langLabel}) and wrap up actionable next steps in ~100-180 words.
2. faqs: provide clear, helpful answers (40-90 words each).
3. seoTitle: compelling 48-60 character title featuring "${cfg.primaryKeyword}".
4. metaDescription: clear 130-155 character summary with "${cfg.primaryKeyword}".
5. slug: short lowercase ASCII hyphenated URL slug.
6. suggestedExcerpt: 1-2 concise sentences suitable for blog/WordPress excerpt.
${guardrails}`,
        config: {
          abortSignal: controller.signal,
          systemInstruction:
            'You are an SEO editor. Return strictly valid JSON with conclusion Markdown, FAQs, and metadata.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              conclusionMarkdown: { type: Type.STRING },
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
              seoTitle: { type: Type.STRING },
              metaDescription: { type: Type.STRING },
              slug: { type: Type.STRING },
              suggestedExcerpt: { type: Type.STRING },
            },
            required: [
              'conclusionMarkdown',
              'faqs',
              'seoTitle',
              'metaDescription',
              'slug',
              'suggestedExcerpt',
            ],
          },
        },
        parseResponse: (resp) =>
          parseAndValidateGeminiJson(resp.text, (obj) => {
            const conclusionMarkdown = String(obj.conclusionMarkdown || '').trim();
            if (!conclusionMarkdown) {
              throw new GeminiClassifiedError({
                status: 502,
                apiStatus: 'INVALID_RESPONSE',
                message: 'Gemini returned an empty conclusion section.',
                retryable: true,
                canFallback: true,
                isQuotaExhausted: false,
              });
            }
            const faqs = Array.isArray(obj.faqs)
              ? obj.faqs
                  .filter((f): f is { question: string; answer: string } =>
                    Boolean(f && typeof f === 'object' && f.question && f.answer)
                  )
                  .map((f) => ({
                    question: String(f.question).trim().slice(0, 280),
                    answer: String(f.answer).trim().slice(0, 1200),
                  }))
                  .slice(0, 8)
              : [];

            return {
              conclusionMarkdown,
              faqs,
              seoTitle: String(obj.seoTitle || outline.h1Title).trim().slice(0, 160),
              metaDescription: String(obj.metaDescription || '').trim().slice(0, 320),
              slug: slugifyText(String(obj.slug || outline.h1Title)),
              suggestedExcerpt: String(obj.suggestedExcerpt || '').trim().slice(0, 500),
            };
          }),
      });

      res.json({
        stage: 'conclusion_and_meta',
        key: 'conclusion',
        ...result.parsed,
        modelUsed: result.modelUsed,
      });
    } catch (err) {
      const gErr = extractGeminiError(err);
      const status = (err as { statusCode?: number })?.statusCode || gErr.status;
      if (gErr.retryAfterSeconds) res.setHeader('Retry-After', String(gErr.retryAfterSeconds));
      res.status(status).json({ error: err instanceof Error && status < 500 ? err.message : gErr.message });
    } finally {
      clearTimeout(timer);
    }
  });

  // 10. AI-Assisted Editorial Revisions & Metadata Generation (Review-Before-Accept)
  app.post('/api/ai/articles/revise', requireFirebaseAuth, aiLimiter, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as {
      action?:
        | 'rewrite_selection'
        | 'improve_readability'
        | 'expand'
        | 'shorten'
        | 'improve_intro'
        | 'improve_conclusion'
        | 'regenerate_section'
        | 'adjust_tone'
        | 'generate_seo_metadata';
      text?: string;
      articleTitle?: string;
      targetTone?: string;
      sectionHeading?: string;
      configuration?: Partial<ArticleConfiguration>;
    };

    const allowedActions = new Set([
      'rewrite_selection',
      'improve_readability',
      'expand',
      'shorten',
      'improve_intro',
      'improve_conclusion',
      'regenerate_section',
      'adjust_tone',
      'generate_seo_metadata',
    ]);
    if (!body.action || !allowedActions.has(body.action)) {
      res.status(400).json({ error: 'Invalid AI revision action.' });
      return;
    }

    const cfgRes = validateAndNormalizeArticleConfig(body.configuration);
    if (!cfgRes.valid) {
      res.status(400).json({ error: cfgRes.errors[0] });
      return;
    }
    const cfg = cfgRes.normalized;
    const sourceText = String(body.text || '').trim().slice(0, 35_000);
    if (!sourceText) {
      res.status(400).json({ error: 'Provide article or selection text to revise.' });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Revision deadline exceeded', 'TimeoutError')), endpointDeadlineMs);

    try {
      await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: cfg.websiteId,
        getDocFn,
      });

      const langLabel = getLanguageLabel(cfg.language);
      const configuredModels = getConfiguredGeminiModels();

      if (body.action === 'generate_seo_metadata') {
        const metaResult = await generateGeminiContentWithFallback<{
          seoTitle: string;
          metaDescription: string;
          slug: string;
          suggestedExcerpt: string;
          faqs: Array<{ question: string; answer: string }>;
        }>({
          operation: 'article_seo_metadata',
          endpoint: '/api/ai/articles/revise',
          client: deps.geminiClient,
          primaryModel: configuredModels.primaryModel,
          fallbackModels: configuredModels.fallbackModels,
          perCallTimeoutMs: 22_000,
          totalBudgetMs: endpointDeadlineMs,
          maxPrimaryAttempts: 1,
          maxFallbackAttempts: 1,
          contents: `Generate optimized SEO metadata in ${langLabel} (${cfg.language}) for this article:
Title: "${String(body.articleTitle || cfg.topic).slice(0, 240)}"
Primary Keyword: "${cfg.primaryKeyword}"
Article Excerpt: "${sourceText.slice(0, 5000)}"

Rules:
- seoTitle: 48-60 chars with primary keyword.
- metaDescription: 130-155 chars, enticing & natural.
- slug: clean ASCII lowercase hyphenated slug.
- suggestedExcerpt: 1-2 sentences.
- faqs: 2-3 high-value Q&A pairs aligned with the article.`,
          config: {
            abortSignal: controller.signal,
            systemInstruction:
              'You are an SEO metadata specialist. Return strictly valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                seoTitle: { type: Type.STRING },
                metaDescription: { type: Type.STRING },
                slug: { type: Type.STRING },
                suggestedExcerpt: { type: Type.STRING },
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
              },
              required: ['seoTitle', 'metaDescription', 'slug', 'suggestedExcerpt', 'faqs'],
            },
          },
          parseResponse: (resp) =>
            parseAndValidateGeminiJson(resp.text, (obj) => ({
              seoTitle: String(obj.seoTitle || '').trim().slice(0, 180),
              metaDescription: String(obj.metaDescription || '').trim().slice(0, 320),
              slug: slugifyText(String(obj.slug || body.articleTitle || cfg.primaryKeyword)),
              suggestedExcerpt: String(obj.suggestedExcerpt || '').trim().slice(0, 500),
              faqs: Array.isArray(obj.faqs)
                ? obj.faqs
                    .filter((f): f is { question: string; answer: string } =>
                      Boolean(f && typeof f === 'object' && f.question && f.answer)
                    )
                    .map((f) => ({
                      question: String(f.question).trim().slice(0, 280),
                      answer: String(f.answer).trim().slice(0, 1000),
                    }))
                    .slice(0, 6)
                : [],
            })),
        });

        res.json({
          action: body.action,
          suggestedMetadata: metaResult.parsed,
          modelUsed: metaResult.modelUsed,
        });
        return;
      }

      const actionDirectives: Record<string, string> = {
        rewrite_selection: 'Rewrite this passage cleanly for higher clarity, flow, and natural phrasing while preserving exact meaning.',
        improve_readability: 'Improve readability using shorter crisp paragraphs, active voice, and bullet points if appropriate.',
        expand: 'Expand this passage thoughtfully with deeper practical explanations and concrete actionable nuance without inventing stats or fake citations.',
        shorten: 'Tighten and condense this passage to remove fluff while keeping all core insights intact.',
        improve_intro: 'Strengthen this opening introduction with an engaging hook and natural placement of the primary keyword.',
        improve_conclusion: 'Strengthen this conclusion with a clear summary and helpful reader next step.',
        regenerate_section: `Rewrite and refresh this section (${body.sectionHeading || 'Article Section'}) while keeping the Markdown heading intact and avoiding fabricated claims.`,
        adjust_tone: `Adjust the writing tone to "${body.targetTone || cfg.tone}" while keeping the core information intact.`,
      };

      const revResult = await generateGeminiContentWithFallback<{ suggestedText: string; summaryNote: string }>({
        operation: 'article_revise',
        endpoint: '/api/ai/articles/revise',
        client: deps.geminiClient,
        primaryModel: configuredModels.primaryModel,
        fallbackModels: configuredModels.fallbackModels,
        perCallTimeoutMs: 22_000,
        totalBudgetMs: endpointDeadlineMs,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        contents: `Perform editorial revision in ${langLabel} (${cfg.language}).
Article Title: "${String(body.articleTitle || cfg.topic).slice(0, 240)}"
Primary Keyword: "${cfg.primaryKeyword}"
Task: ${actionDirectives[body.action]}
Guardrails: Never invent stats, quotes, studies, or fake first-hand claims. Return Markdown text only inside suggestedText.

ORIGINAL PASSAGE:
"""
${sourceText}
"""`,
        config: {
          abortSignal: controller.signal,
          systemInstruction:
            'You are a careful SEO copy editor. Return strictly valid JSON with suggestedText (clean Markdown) and a 1-sentence summaryNote.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              suggestedText: { type: Type.STRING },
              summaryNote: { type: Type.STRING },
            },
            required: ['suggestedText', 'summaryNote'],
          },
        },
        parseResponse: (resp) =>
          parseAndValidateGeminiJson(resp.text, (obj) => {
            const suggestedText = String(obj.suggestedText || '').trim();
            if (!suggestedText) {
              throw new GeminiClassifiedError({
                status: 502,
                apiStatus: 'INVALID_RESPONSE',
                message: 'Gemini returned an empty revision suggestion.',
                retryable: true,
                canFallback: true,
                isQuotaExhausted: false,
              });
            }
            return {
              suggestedText,
              summaryNote: String(obj.summaryNote || 'Editorial suggestion ready for review.').trim().slice(0, 300),
            };
          }),
      });

      res.json({
        action: body.action,
        suggestedText: revResult.parsed.suggestedText,
        summaryNote: revResult.parsed.summaryNote,
        modelUsed: revResult.modelUsed,
      });
    } catch (err) {
      const gErr = extractGeminiError(err);
      const status = (err as { statusCode?: number })?.statusCode || gErr.status;
      if (gErr.retryAfterSeconds) res.setHeader('Retry-After', String(gErr.retryAfterSeconds));
      res.status(status).json({ error: err instanceof Error && status < 500 ? err.message : gErr.message });
    } finally {
      clearTimeout(timer);
    }
  });
}

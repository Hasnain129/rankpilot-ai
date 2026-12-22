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
import { verifyOwnedWebsite } from './articleWriter.ts';
import {
  ARTICLE_SEARCH_INTENT_OPTIONS,
  ARTICLE_TYPE_OPTIONS,
  getArticleTypeLabel,
  getLanguageLabel,
} from '../src/lib/articleWriter.ts';
import {
  VALID_CALENDAR_PRIORITIES,
  VALID_CALENDAR_STATUSES,
  addDaysIso,
  clampCalendarKeywordList,
  deriveCalendarStatusFromArticle,
  detectDuplicateCalendarKeywords,
  isValidIsoDate,
  sanitizeCalendarSingleLine,
  sortCalendarItems,
  stripUnsafeCalendarText,
  validateAiContentPlanRequest,
  validateAndNormalizeCalendarItemInput,
} from '../src/lib/contentCalendar.ts';
import type {
  AiContentPlanResponse,
  AiContentPlanSuggestion,
  ArticleSearchIntent,
  ArticleStatus,
  ArticleType,
  CalendarPriority,
  ContentCalendarItem,
  SeoArticle,
} from '../src/types/index.ts';

const MAX_CALENDAR_JSON_BYTES = 64_000;
const VALID_ARTICLE_TYPES = new Set<string>(ARTICLE_TYPE_OPTIONS.map((o) => o.value));
const VALID_SEARCH_INTENTS = new Set<string>(ARTICLE_SEARCH_INTENT_OPTIONS.map((o) => o.value));
const VALID_ARTICLE_STATUSES = new Set<ArticleStatus>([
  'draft',
  'brief_ready',
  'outline_approved',
  'generating',
  'completed',
]);

export interface ContentCalendarDeps {
  geminiClient?: GoogleGenAI;
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsDeleteDoc?: typeof fsDeleteDoc;
  fsQueryByOwnerPaginated?: typeof fsQueryByOwnerPaginated;
  endpointDeadlineMs?: number;
}

function makeCalendarId(prefix = 'cal'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
}

function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function getTimestampMs(raw: unknown): number {
  if (!raw) return 0;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const t = new Date(raw).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof raw === 'object') {
    const obj = raw as { toDate?: () => Date; seconds?: number; _seconds?: number };
    if (typeof obj.toDate === 'function') return obj.toDate().getTime();
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
    if (typeof obj._seconds === 'number') return obj._seconds * 1000;
  }
  return 0;
}

export function sanitizePersistedCalendarPayload(params: {
  ownerId: string;
  normalized: ReturnType<typeof validateAndNormalizeCalendarItemInput>['normalized'];
  revision: number;
  createdAt?: unknown;
}): Record<string, unknown> {
  const { ownerId, normalized, revision, createdAt } = params;
  const base: Record<string, unknown> = {
    ownerId,
    websiteId: normalized.websiteId,
    title: normalized.title,
    description: normalized.description,
    primaryKeyword: normalized.primaryKeyword,
    secondaryKeywords: normalized.secondaryKeywords,
    contentType: normalized.contentType,
    targetWordCount: normalized.targetWordCount,
    language: normalized.language,
    country: normalized.country,
    searchIntent: normalized.searchIntent,
    priority: normalized.priority,
    status: normalized.status,
    plannedDate: normalized.plannedDate,
    deadlineDate: normalized.deadlineDate,
    editorialNotes: normalized.editorialNotes,
    clusterName: normalized.clusterName,
    origin: normalized.origin,
    sourceNotice: normalized.sourceNotice,
    linkedArticleId: normalized.linkedArticleId,
    linkedArticleTitle: normalized.linkedArticleTitle,
    linkedArticleStatus: normalized.linkedArticleStatus,
    linkedArticleSeoScore: normalized.linkedArticleSeoScore,
    linkedArticleWordCount: normalized.linkedArticleWordCount,
    revision,
  };
  if (createdAt !== undefined) {
    base.createdAt = createdAt;
  }
  return base;
}

function enforceCalendarSizeLimit(payload: Record<string, unknown>) {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > MAX_CALENDAR_JSON_BYTES) {
    throw Object.assign(
      new Error('Calendar item exceeds maximum supported document size (64 KB). Trim notes or keywords.'),
      { statusCode: 400 }
    );
  }
}

async function verifyOwnedArticle(params: {
  idToken: string;
  ownerUid: string;
  linkedArticleId: string | null;
  getDocFn: typeof fsGetDoc;
}): Promise<{
  id: string;
  title: string;
  status: ArticleStatus;
  seoScore: number | null;
  wordCount: number;
  raw: SeoArticle;
} | null> {
  const { idToken, ownerUid, linkedArticleId, getDocFn } = params;
  if (!linkedArticleId) return null;
  if (!isValidDocId(linkedArticleId)) {
    throw Object.assign(new Error('Linked article ID format is invalid.'), { statusCode: 400 });
  }
  const article = await getDocFn<SeoArticle>(idToken, 'articles', linkedArticleId);
  if (!article) {
    throw Object.assign(new Error('Linked article was not found.'), { statusCode: 404 });
  }
  if (article.ownerId !== ownerUid) {
    throw Object.assign(new Error('You do not have permission to link this article.'), {
      statusCode: 403,
    });
  }
  const status: ArticleStatus = VALID_ARTICLE_STATUSES.has(article.status)
    ? article.status
    : 'draft';
  const rawScore = article.seoAnalysis?.overallScore;
  const seoScore =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? Math.max(0, Math.min(100, Math.round(rawScore)))
      : null;
  const wordCount =
    typeof article.wordCount === 'number' && Number.isFinite(article.wordCount)
      ? Math.max(0, Math.min(50000, Math.round(article.wordCount)))
      : 0;
  return {
    id: linkedArticleId,
    title: sanitizeCalendarSingleLine(article.title || article.primaryKeyword || 'Untitled Article', 300),
    status,
    seoScore,
    wordCount,
    raw: article,
  };
}

function mapPersistenceError(err: unknown, fallbackMessage: string) {
  const explicitStatus = (err as { statusCode?: number })?.statusCode;
  if (explicitStatus && explicitStatus >= 400 && explicitStatus < 500) {
    return {
      status: explicitStatus,
      code: explicitStatus === 403 ? 'PERMISSION_DENIED' : 'VALIDATION_ERROR',
      message: err instanceof Error ? err.message : fallbackMessage,
    };
  }
  if (err instanceof FirestoreRestError) {
    if (err.status === 403) {
      return {
        status: 403,
        code: 'CALENDAR_PERMISSION_DENIED',
        message:
          'Content Calendar database access was denied by Firestore security rules. Existing workspace modules remain unaffected.',
      };
    }
    return {
      status: err.status >= 400 ? err.status : 500,
      code: err.code || 'FIRESTORE_ERROR',
      message: err.message || fallbackMessage,
    };
  }
  return {
    status: 500,
    code: 'CALENDAR_ERROR',
    message: err instanceof Error ? err.message : fallbackMessage,
  };
}

export function registerContentCalendarRoutes(
  app: express.Express,
  options: {
    requireFirebaseAuth: express.RequestHandler;
    aiLimiter: express.RequestHandler;
    deps?: ContentCalendarDeps;
  }
) {
  const { requireFirebaseAuth, aiLimiter, deps = {} } = options;
  const getDocFn = deps.fsGetDoc ?? fsGetDoc;
  const getDocWithMetaFn = deps.fsGetDocWithMeta ?? fsGetDocWithMeta;
  const createDocFn = deps.fsCreateDoc ?? fsCreateDoc;
  const updateDocFn = deps.fsUpdateDoc ?? fsUpdateDoc;
  const deleteDocFn = deps.fsDeleteDoc ?? fsDeleteDoc;
  const queryOwnerPaginatedFn = deps.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated;
  const endpointDeadlineMs = deps.endpointDeadlineMs ?? 55_000;

  // 1. List Owner's Content Calendar Items
  app.get('/api/calendar', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const websiteFilter = typeof req.query.websiteId === 'string' ? req.query.websiteId.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const priorityFilter = typeof req.query.priority === 'string' ? req.query.priority.trim() : '';
    const typeFilter = typeof req.query.contentType === 'string' ? req.query.contentType.trim() : '';
    const searchQ = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    try {
      const docs = await queryOwnerPaginatedFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        auth.uid,
        { pageSize: 200, maxPages: 4 }
      );

      let items = docs.filter((doc) => doc.ownerId === auth.uid);
      if (websiteFilter && websiteFilter !== 'all') {
        items = items.filter((item) => item.websiteId === websiteFilter);
      }
      if (statusFilter && statusFilter !== 'all') {
        items = items.filter((item) => item.status === statusFilter);
      }
      if (priorityFilter && priorityFilter !== 'all') {
        items = items.filter((item) => item.priority === priorityFilter);
      }
      if (typeFilter && typeFilter !== 'all') {
        items = items.filter((item) => item.contentType === typeFilter);
      }
      if (searchQ) {
        items = items.filter((item) => {
          const haystack = [
            item.title,
            item.primaryKeyword,
            ...(item.secondaryKeywords || []),
            item.clusterName,
            item.description,
            item.editorialNotes,
          ]
            .join(' ')
            .toLowerCase();
          return haystack.includes(searchQ);
        });
      }

      res.json({ items: sortCalendarItems(items) });
    } catch (err) {
      const mapped = mapPersistenceError(err, 'Failed to load content calendar items.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 2. Get Single Owned Calendar Item
  app.get('/api/calendar/:itemId', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const itemId = String(req.params.itemId || '').trim();
    if (!isValidDocId(itemId)) {
      res.status(400).json({ error: 'Invalid calendar item ID.' });
      return;
    }

    try {
      const doc = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );
      if (!doc) {
        res.status(404).json({ error: 'Calendar item not found.' });
        return;
      }
      if (doc.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to view this calendar item.' });
        return;
      }
      res.json({ item: { ...doc.data, id: itemId, updateTime: doc.updateTime } });
    } catch (err) {
      const mapped = mapPersistenceError(err, 'Failed to load calendar item.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 3. Create Content Calendar Item
  app.post('/api/calendar', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as Partial<ContentCalendarItem> & {
      syncStatusFromArticle?: boolean;
    };

    const validation = validateAndNormalizeCalendarItemInput(body);
    if (!validation.valid) {
      res.status(400).json({ error: validation.errors[0], details: validation.errors });
      return;
    }

    try {
      const normalized = { ...validation.normalized };
      await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: normalized.websiteId,
        getDocFn,
      });

      const linkedArticle = await verifyOwnedArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        linkedArticleId: normalized.linkedArticleId,
        getDocFn,
      });

      if (linkedArticle) {
        normalized.linkedArticleTitle = linkedArticle.title;
        normalized.linkedArticleStatus = linkedArticle.status;
        normalized.linkedArticleSeoScore = linkedArticle.seoScore;
        normalized.linkedArticleWordCount = linkedArticle.wordCount;
        if (body.syncStatusFromArticle) {
          normalized.status = deriveCalendarStatusFromArticle(normalized.status, linkedArticle.raw);
        }
      }

      let duplicateKeywords: Array<{ id: string; title: string; plannedDate: string; matchType: string }> = [];
      try {
        const existingItems = await queryOwnerPaginatedFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          auth.uid,
          { pageSize: 200, maxPages: 2 }
        );
        duplicateKeywords = detectDuplicateCalendarKeywords(existingItems, normalized.primaryKeyword, {
          websiteId: normalized.websiteId,
        }).map((m) => ({
          id: m.item.id,
          title: m.item.title,
          plannedDate: m.item.plannedDate,
          matchType: m.matchType,
        }));
      } catch {
        // Non-fatal check
      }

      const itemId = isValidDocId(body.id) ? body.id : makeCalendarId();
      const payload = sanitizePersistedCalendarPayload({
        ownerId: auth.uid,
        normalized,
        revision: 1,
      });
      enforceCalendarSizeLimit(payload);

      await createDocFn(auth.idToken, 'contentCalendarItems', itemId, payload, [
        'createdAt',
        'updatedAt',
      ]);

      const created = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );

      res.status(201).json({
        item: created
          ? { ...created.data, id: itemId, updateTime: created.updateTime }
          : { ...payload, id: itemId },
        duplicateKeywords,
      });
    } catch (err) {
      if (isFirestoreConflictError(err)) {
        res.status(409).json({
          error: 'A calendar item with this ID already exists.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }
      const mapped = mapPersistenceError(err, 'Failed to create content calendar item.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 4. Batch Save AI-Planned Content Calendar Items
  app.post('/api/calendar/batch', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const body = (req.body || {}) as {
      items?: Array<Partial<ContentCalendarItem>>;
    };

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > 40) {
      res.status(400).json({ error: 'Provide between 1 and 40 calendar items to save.' });
      return;
    }

    const validatedList: Array<ReturnType<typeof validateAndNormalizeCalendarItemInput>['normalized']> = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const check = validateAndNormalizeCalendarItemInput(rawItems[i]);
      if (!check.valid) {
        res.status(400).json({
          error: `Item #${i + 1}: ${check.errors[0]}`,
          details: check.errors,
        });
        return;
      }
      validatedList.push(check.normalized);
    }

    try {
      const distinctWebsiteIds = Array.from(
        new Set(validatedList.map((i) => i.websiteId).filter((w): w is string => Boolean(w)))
      );
      for (const websiteId of distinctWebsiteIds) {
        await verifyOwnedWebsite({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId,
          getDocFn,
        });
      }

      const distinctArticleIds = Array.from(
        new Set(
          validatedList
            .map((i) => i.linkedArticleId)
            .filter((aid): aid is string => Boolean(aid))
        )
      );
      const articleMetaById = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof verifyOwnedArticle>>>
      >();
      for (const aid of distinctArticleIds) {
        const meta = await verifyOwnedArticle({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          linkedArticleId: aid,
          getDocFn,
        });
        if (meta) articleMetaById.set(aid, meta);
      }

      const preparedPayloads = validatedList.map((norm) => {
        const enriched = { ...norm };
        if (enriched.linkedArticleId) {
          const meta = articleMetaById.get(enriched.linkedArticleId);
          if (meta) {
            enriched.linkedArticleTitle = meta.title;
            enriched.linkedArticleStatus = meta.status;
            enriched.linkedArticleSeoScore = meta.seoScore;
            enriched.linkedArticleWordCount = meta.wordCount;
          }
        }
        const itemId = makeCalendarId();
        const payload = sanitizePersistedCalendarPayload({
          ownerId: auth.uid,
          normalized: enriched,
          revision: 1,
        });
        enforceCalendarSizeLimit(payload);
        return { itemId, payload };
      });

      const createdItems: ContentCalendarItem[] = [];
      const failedItems: Array<{ index: number; title: string; status: number; error: string }> = [];

      for (let idx = 0; idx < preparedPayloads.length; idx += 1) {
        const entry = preparedPayloads[idx];
        try {
          await createDocFn(auth.idToken, 'contentCalendarItems', entry.itemId, entry.payload, [
            'createdAt',
            'updatedAt',
          ]);
          const created = await getDocWithMetaFn<ContentCalendarItem>(
            auth.idToken,
            'contentCalendarItems',
            entry.itemId
          );
          createdItems.push(
            created
              ? { ...created.data, id: entry.itemId, updateTime: created.updateTime }
              : ({ ...entry.payload, id: entry.itemId } as unknown as ContentCalendarItem)
          );
        } catch (err) {
          const mapped = mapPersistenceError(err, 'Failed to save planned calendar item.');
          failedItems.push({
            index: idx,
            title: String(entry.payload.title || ''),
            status: mapped.status,
            error: mapped.message,
          });
        }
      }

      if (failedItems.length > 0 && createdItems.length === 0) {
        res.status(failedItems[0].status || 500).json({
          error: failedItems[0].error,
          createdItems: [],
          failedItems,
        });
        return;
      }

      if (failedItems.length > 0) {
        res.status(207).json({
          error: `${failedItems.length} of ${preparedPayloads.length} item(s) could not be saved: ${failedItems[0].error}`,
          createdItems,
          failedItems,
        });
        return;
      }

      res.status(201).json({ createdItems, failedItems: [] });
    } catch (err) {
      const mapped = mapPersistenceError(err, 'Failed to save planned calendar items.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 5. Update / Reschedule / Link Article on Calendar Item (with Optimistic Concurrency Control)
  app.put('/api/calendar/:itemId', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const itemId = String(req.params.itemId || '').trim();
    if (!isValidDocId(itemId)) {
      res.status(400).json({ error: 'Invalid calendar item ID.' });
      return;
    }

    const body = (req.body || {}) as Partial<ContentCalendarItem> & {
      expectedRevision?: number;
      expectedUpdateTime?: string;
      syncStatusFromArticle?: boolean;
    };

    try {
      const existingDoc = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );
      if (!existingDoc) {
        res.status(404).json({ error: 'Calendar item not found.' });
        return;
      }
      if (existingDoc.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to edit this calendar item.' });
        return;
      }

      const existingRevision =
        typeof existingDoc.data.revision === 'number' && Number.isFinite(existingDoc.data.revision)
          ? existingDoc.data.revision
          : 1;

      if (typeof body.expectedRevision === 'number' && body.expectedRevision !== existingRevision) {
        res.status(409).json({
          error: 'This calendar item was modified elsewhere. Refresh before saving again.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }
      if (
        body.expectedUpdateTime &&
        existingDoc.updateTime &&
        body.expectedUpdateTime !== existingDoc.updateTime
      ) {
        res.status(409).json({
          error: 'This calendar item changed since you opened it. Reload the latest version first.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }

      const mergedInput: Partial<ContentCalendarItem> = {
        websiteId: body.websiteId !== undefined ? body.websiteId : existingDoc.data.websiteId,
        title: body.title !== undefined ? body.title : existingDoc.data.title,
        description: body.description !== undefined ? body.description : existingDoc.data.description,
        primaryKeyword:
          body.primaryKeyword !== undefined ? body.primaryKeyword : existingDoc.data.primaryKeyword,
        secondaryKeywords:
          body.secondaryKeywords !== undefined
            ? body.secondaryKeywords
            : existingDoc.data.secondaryKeywords,
        contentType: body.contentType !== undefined ? body.contentType : existingDoc.data.contentType,
        targetWordCount:
          body.targetWordCount !== undefined ? body.targetWordCount : existingDoc.data.targetWordCount,
        language: body.language !== undefined ? body.language : existingDoc.data.language,
        country: body.country !== undefined ? body.country : existingDoc.data.country,
        searchIntent:
          body.searchIntent !== undefined ? body.searchIntent : existingDoc.data.searchIntent,
        priority: body.priority !== undefined ? body.priority : existingDoc.data.priority,
        status: body.status !== undefined ? body.status : existingDoc.data.status,
        plannedDate: body.plannedDate !== undefined ? body.plannedDate : existingDoc.data.plannedDate,
        deadlineDate:
          body.deadlineDate !== undefined ? body.deadlineDate : existingDoc.data.deadlineDate,
        editorialNotes:
          body.editorialNotes !== undefined ? body.editorialNotes : existingDoc.data.editorialNotes,
        clusterName: body.clusterName !== undefined ? body.clusterName : existingDoc.data.clusterName,
        origin: body.origin !== undefined ? body.origin : existingDoc.data.origin,
        sourceNotice:
          body.sourceNotice !== undefined ? body.sourceNotice : existingDoc.data.sourceNotice,
        linkedArticleId:
          body.linkedArticleId !== undefined ? body.linkedArticleId : existingDoc.data.linkedArticleId,
        linkedArticleTitle:
          body.linkedArticleTitle !== undefined
            ? body.linkedArticleTitle
            : existingDoc.data.linkedArticleTitle,
        linkedArticleStatus:
          body.linkedArticleStatus !== undefined
            ? body.linkedArticleStatus
            : existingDoc.data.linkedArticleStatus,
        linkedArticleSeoScore:
          body.linkedArticleSeoScore !== undefined
            ? body.linkedArticleSeoScore
            : existingDoc.data.linkedArticleSeoScore,
        linkedArticleWordCount:
          body.linkedArticleWordCount !== undefined
            ? body.linkedArticleWordCount
            : existingDoc.data.linkedArticleWordCount,
      };

      const validation = validateAndNormalizeCalendarItemInput(mergedInput);
      if (!validation.valid) {
        res.status(400).json({ error: validation.errors[0], details: validation.errors });
        return;
      }
      const normalized = { ...validation.normalized };

      if (normalized.websiteId && normalized.websiteId !== existingDoc.data.websiteId) {
        await verifyOwnedWebsite({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId: normalized.websiteId,
          getDocFn,
        });
      }

      if (normalized.linkedArticleId === null) {
        normalized.linkedArticleTitle = '';
        normalized.linkedArticleStatus = null;
        normalized.linkedArticleSeoScore = null;
        normalized.linkedArticleWordCount = null;
      } else {
        const linkedMeta = await verifyOwnedArticle({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          linkedArticleId: normalized.linkedArticleId,
          getDocFn,
        });
        if (linkedMeta) {
          normalized.linkedArticleTitle = linkedMeta.title;
          normalized.linkedArticleStatus = linkedMeta.status;
          normalized.linkedArticleSeoScore = linkedMeta.seoScore;
          normalized.linkedArticleWordCount = linkedMeta.wordCount;
          if (body.syncStatusFromArticle) {
            normalized.status = deriveCalendarStatusFromArticle(normalized.status, linkedMeta.raw);
          }
        }
      }

      const nextRevision = existingRevision + 1;
      const updatePayload = sanitizePersistedCalendarPayload({
        ownerId: auth.uid,
        normalized,
        revision: nextRevision,
        createdAt: isValidFirestoreTimestamp(existingDoc.data.createdAt)
          ? existingDoc.data.createdAt
          : undefined,
      });
      enforceCalendarSizeLimit(updatePayload);

      const patchFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(updatePayload)) {
        if (k !== 'createdAt' && v !== undefined) {
          patchFields[k] = v;
        }
      }
      const expectedUpdateTime = body.expectedUpdateTime
        ? body.expectedUpdateTime
        : existingDoc.updateTime
          ? existingDoc.updateTime
          : undefined;

      await updateDocFn(auth.idToken, 'contentCalendarItems', itemId, patchFields, {
        setUpdatedAt: true,
        ...(expectedUpdateTime ? { expectedUpdateTime } : {}),
      });

      const refreshed = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );

      res.json({
        item: refreshed
          ? { ...refreshed.data, id: itemId, updateTime: refreshed.updateTime }
          : { ...updatePayload, id: itemId },
      });
    } catch (err) {
      if (isFirestoreConflictError(err) || isFirestoreConcurrencyMetadataError(err)) {
        res.status(409).json({
          error: 'Calendar item was modified concurrently. Please refresh and try again.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }
      const mapped = mapPersistenceError(err, 'Failed to update calendar item.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 6. Duplicate Calendar Item (detached from linked article)
  app.post('/api/calendar/:itemId/duplicate', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const itemId = String(req.params.itemId || '').trim();
    if (!isValidDocId(itemId)) {
      res.status(400).json({ error: 'Invalid calendar item ID.' });
      return;
    }

    const body = (req.body || {}) as { plannedDate?: string };

    try {
      const existing = await getDocFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );
      if (!existing) {
        res.status(404).json({ error: 'Calendar item not found.' });
        return;
      }
      if (existing.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to duplicate this item.' });
        return;
      }

      const nextDate =
        body.plannedDate && isValidIsoDate(body.plannedDate)
          ? body.plannedDate
          : existing.plannedDate;

      const validation = validateAndNormalizeCalendarItemInput({
        ...existing,
        title: `${existing.title} (Copy)`.slice(0, 300),
        status: 'Planned',
        plannedDate: nextDate,
        origin: 'manual',
        linkedArticleId: null,
        linkedArticleTitle: '',
        linkedArticleStatus: null,
        linkedArticleSeoScore: null,
        linkedArticleWordCount: null,
      });

      if (!validation.valid) {
        res.status(400).json({ error: validation.errors[0] });
        return;
      }

      const newId = makeCalendarId();
      const payload = sanitizePersistedCalendarPayload({
        ownerId: auth.uid,
        normalized: validation.normalized,
        revision: 1,
      });
      enforceCalendarSizeLimit(payload);

      await createDocFn(auth.idToken, 'contentCalendarItems', newId, payload, [
        'createdAt',
        'updatedAt',
      ]);

      const created = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        newId
      );

      res.status(201).json({
        item: created
          ? { ...created.data, id: newId, updateTime: created.updateTime }
          : { ...payload, id: newId },
      });
    } catch (err) {
      const mapped = mapPersistenceError(err, 'Failed to duplicate calendar item.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 7. Delete Calendar Item (explicitly preserves any linked SeoArticle)
  app.delete('/api/calendar/:itemId', requireFirebaseAuth, async (req, res) => {
    const auth = req.firebaseAuth!;
    const itemId = String(req.params.itemId || '').trim();
    if (!isValidDocId(itemId)) {
      res.status(400).json({ error: 'Invalid calendar item ID.' });
      return;
    }

    const expectedUpdateTime =
      typeof req.query.expectedUpdateTime === 'string'
        ? req.query.expectedUpdateTime.trim()
        : typeof req.body?.expectedUpdateTime === 'string'
          ? String(req.body.expectedUpdateTime).trim()
          : '';

    try {
      const existingDoc = await getDocWithMetaFn<ContentCalendarItem>(
        auth.idToken,
        'contentCalendarItems',
        itemId
      );
      if (!existingDoc) {
        res.status(404).json({ error: 'Calendar item not found.' });
        return;
      }
      if (existingDoc.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to delete this calendar item.' });
        return;
      }

      if (
        expectedUpdateTime &&
        existingDoc.updateTime &&
        expectedUpdateTime !== existingDoc.updateTime
      ) {
        res.status(409).json({
          error: 'This calendar item changed elsewhere. Refresh before deleting.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }

      await deleteDocFn(
        auth.idToken,
        'contentCalendarItems',
        itemId,
        expectedUpdateTime ? { expectedUpdateTime } : undefined
      );

      res.json({
        deleted: true,
        id: itemId,
        preservedLinkedArticleId: existingDoc.data.linkedArticleId ?? null,
      });
    } catch (err) {
      if (isFirestoreConflictError(err) || isFirestoreConcurrencyMetadataError(err)) {
        res.status(409).json({
          error: 'Calendar item was modified before deletion. Refresh and try again.',
          code: 'CALENDAR_CONFLICT',
        });
        return;
      }
      const mapped = mapPersistenceError(err, 'Failed to delete calendar item.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 8. Generate AI SEO Content Plan Grounded in Owned Workspace Telemetry
  app.post('/api/ai/calendar/plan', requireFirebaseAuth, aiLimiter, async (req, res) => {
    const auth = req.firebaseAuth!;
    const validation = validateAiContentPlanRequest(req.body);
    if (!validation.valid) {
      res.status(400).json({ error: validation.errors[0], details: validation.errors });
      return;
    }

    const planReq = validation.normalized;
    const endDate = addDaysIso(planReq.startDate, planReq.durationDays - 1);
    const targetCount = Math.max(
      2,
      Math.min(28, Math.round((planReq.durationDays / 7) * planReq.publishingFrequencyPerWeek))
    );

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('AI content planning deadline exceeded', 'TimeoutError')),
      endpointDeadlineMs
    );

    try {
      const siteInfo = await verifyOwnedWebsite({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: planReq.websiteId,
        getDocFn,
      });

      const telemetrySourcesUsed: string[] = [];
      let gscSummaryText = 'No verified Google Search Console snapshot connected for this target.';
      let auditSummaryText = 'No recent technical SEO audits stored for this target.';
      let crawlSummaryText = 'No multi-page site crawl inventory stored for this target.';
      let keywordSummaryText = 'No saved Keyword Research projects available for this target.';
      const existingTopicsSet = new Set<string>();
      const existingItemsList: ContentCalendarItem[] = [];

      // Safely read real owned workspace data (degrades gracefully if any module is empty/restricted)
      try {
        const calendarItems = await queryOwnerPaginatedFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          auth.uid,
          { pageSize: 150, maxPages: 2 }
        );
        for (const item of calendarItems) {
          if (item.ownerId !== auth.uid) continue;
          if (!planReq.websiteId || !item.websiteId || item.websiteId === planReq.websiteId) {
            existingItemsList.push(item);
            if (item.primaryKeyword) existingTopicsSet.add(item.primaryKeyword.toLowerCase());
            if (item.title) existingTopicsSet.add(item.title.toLowerCase());
          }
        }
      } catch {
        // Non-fatal
      }

      try {
        const articles = await queryOwnerPaginatedFn<{
          ownerId?: string;
          websiteId?: string | null;
          title?: string;
          primaryKeyword?: string;
        }>(auth.idToken, 'articles', auth.uid, { pageSize: 100, maxPages: 1 });
        for (const art of articles) {
          if (art.ownerId !== auth.uid) continue;
          if (!planReq.websiteId || !art.websiteId || art.websiteId === planReq.websiteId) {
            if (art.primaryKeyword) existingTopicsSet.add(art.primaryKeyword.toLowerCase());
            if (art.title) existingTopicsSet.add(art.title.toLowerCase());
          }
        }
      } catch {
        // Non-fatal
      }

      try {
        const audits = await queryOwnerPaginatedFn<{
          ownerId?: string;
          websiteId?: string;
          url?: string;
          score?: number;
          issues?: Array<{ title?: string; issue?: string }>;
          createdAt?: unknown;
        }>(auth.idToken, 'seoAudits', auth.uid, { pageSize: 30, maxPages: 1 });
        const matchingAudits = audits
          .filter((a) => a.ownerId === auth.uid && (!planReq.websiteId || a.websiteId === planReq.websiteId))
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt))
          .slice(0, 3);
        if (matchingAudits.length > 0) {
          telemetrySourcesUsed.push(`SEO Audits (${matchingAudits.length})`);
          auditSummaryText = matchingAudits
            .map((a) => {
              const issueList = (a.issues || [])
                .slice(0, 4)
                .map((i) => i.title || i.issue || '')
                .filter(Boolean)
                .join('; ');
              return `- URL ${a.url} (score ${a.score}/100): ${issueList || 'Audit recorded'}`;
            })
            .join('\n');
        }
      } catch {
        // Non-fatal
      }

      try {
        const crawls = await queryOwnerPaginatedFn<{
          ownerId?: string;
          websiteId?: string;
          pages?: Array<{ url?: string; title?: string; h1?: string; wordCount?: number }>;
          siteIssues?: Array<string | { title?: string }>;
          createdAt?: unknown;
        }>(auth.idToken, 'siteCrawls', auth.uid, { pageSize: 20, maxPages: 1 });
        const matchingCrawl = crawls
          .filter((c) => c.ownerId === auth.uid && (!planReq.websiteId || c.websiteId === planReq.websiteId))
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt))[0];
        if (matchingCrawl) {
          telemetrySourcesUsed.push(`Site Crawl (${matchingCrawl.pages?.length || 0} pages)`);
          const samplePages = (matchingCrawl.pages || [])
            .slice(0, 10)
            .map((p) => `${p.title || p.h1 || p.url} (${p.wordCount || 0} words)`)
            .join('; ');
          crawlSummaryText = `Existing site pages sample: ${samplePages || 'None indexed'}`;
        }
      } catch {
        // Non-fatal
      }

      try {
        const projects = await queryOwnerPaginatedFn<{
          ownerId?: string;
          websiteId?: string;
          seedKeyword?: string;
          clusters?: Array<{
            clusterName?: string;
            recommendedPrimaryKeyword?: string;
            keywords?: string[];
          }>;
          contentIdeas?: Array<{ title?: string; targetKeyword?: string; format?: string }>;
          relatedKeywords?: string[];
          longTailKeywords?: string[];
          createdAt?: unknown;
        }>(auth.idToken, 'keywordProjects', auth.uid, { pageSize: 30, maxPages: 1 });
        const matchingProjects = projects
          .filter(
            (p) =>
              p.ownerId === auth.uid &&
              (!planReq.websiteId || !p.websiteId || p.websiteId === planReq.websiteId)
          )
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt))
          .slice(0, 4);
        if (matchingProjects.length > 0) {
          telemetrySourcesUsed.push(`Keyword Research (${matchingProjects.length} sessions)`);
          keywordSummaryText = matchingProjects
            .map((p) => {
              const clusters = (p.clusters || [])
                .slice(0, 4)
                .map((c) => `${c.clusterName}: ${(c.keywords || []).slice(0, 4).join(', ')}`)
                .join(' | ');
              const ideas = (p.contentIdeas || [])
                .slice(0, 4)
                .map((i) => `${i.title} [${i.targetKeyword}]`)
                .join(' | ');
              const kws = [...(p.relatedKeywords || []), ...(p.longTailKeywords || [])]
                .slice(0, 12)
                .join(', ');
              return `- Seed "${p.seedKeyword}"\n  Clusters: ${clusters || 'None'}\n  Content Ideas: ${ideas || 'None'}\n  Keywords: ${kws || 'None'}`;
            })
            .join('\n');
        }
      } catch {
        // Non-fatal
      }

      try {
        const gsc = await queryOwnerPaginatedFn<{
          ownerId?: string;
          websiteId?: string;
          topQueries?: Array<{ query?: string; clicks?: number; impressions?: number; position?: number }>;
          topPages?: Array<{ page?: string; clicks?: number; impressions?: number }>;
          createdAt?: unknown;
        }>(auth.idToken, 'gscSnapshots', auth.uid, { pageSize: 20, maxPages: 1 });
        const matchingGsc = gsc
          .filter((g) => g.ownerId === auth.uid && (!planReq.websiteId || g.websiteId === planReq.websiteId))
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt))[0];
        if (matchingGsc) {
          telemetrySourcesUsed.push('Google Search Console Snapshot');
          const queries = (matchingGsc.topQueries || [])
            .slice(0, 12)
            .map(
              (q) =>
                `"${q.query}" (clicks=${q.clicks ?? 0}, impressions=${q.impressions ?? 0}, pos=${q.position ?? '?'})`
            )
            .join('; ');
          gscSummaryText = `Verified GSC top queries: ${queries || 'No queries in snapshot'}`;
        }
      } catch {
        // Non-fatal
      }

      const langLabel = getLanguageLabel(planReq.language);
      const allowedTypeDescriptions = planReq.contentTypes
        .map((t) => `${t} (${getArticleTypeLabel(t)})`)
        .join(', ');
      const configuredModels = getConfiguredGeminiModels();

      const planResult = await generateGeminiContentWithFallback<{
        suggestions: Array<{
          title: string;
          description: string;
          primaryKeyword: string;
          secondaryKeywords: string[];
          searchIntent: string;
          recommendedAngle: string;
          contentType: string;
          targetWordCount: number;
          priority: string;
          recommendedDate: string;
          clusterName: string;
          telemetryBasis: string;
        }>;
      }>({
        operation: 'ai_content_calendar_plan',
        endpoint: '/api/ai/calendar/plan',
        client: deps.geminiClient,
        primaryModel: configuredModels.primaryModel,
        fallbackModels: configuredModels.fallbackModels,
        perCallTimeoutMs: 28_000,
        totalBudgetMs: endpointDeadlineMs,
        maxPrimaryAttempts: 1,
        maxFallbackAttempts: 1,
        contents: `Create a practical, non-repetitive ${planReq.durationDays}-day SEO editorial content plan (${targetCount} items) running from ${planReq.startDate} to ${endDate}.

TARGET BRIEF:
- Website: ${siteInfo.websiteName || 'Workspace Default'} ${siteInfo.websiteUrl ? `(${siteInfo.websiteUrl})` : ''}
- Niche / Topic Focus: ${planReq.niche}
- Target Audience: ${planReq.targetAudience}
- Target Country / Language: ${planReq.country} / ${langLabel} (${planReq.language})
- SEO Goals: ${planReq.goals}
- Target Cadence: ~${planReq.publishingFrequencyPerWeek} piece(s) per week (total ${targetCount} suggestions spread cleanly between ${planReq.startDate} and ${endDate})
- Allowed Content Types: ${allowedTypeDescriptions}
${planReq.additionalContext ? `- Extra Direction: ${planReq.additionalContext}` : ''}

REAL OWNED WORKSPACE CONTEXT:
1) SEO Audits:
${auditSummaryText}
2) Site Crawl Inventory:
${crawlSummaryText}
3) Keyword Research Projects:
${keywordSummaryText}
4) Google Search Console Telemetry:
${gscSummaryText}

EXISTING PLANNED / WRITTEN TOPICS TO AVOID DUPLICATING:
${Array.from(existingTopicsSet).slice(0, 40).join(' | ') || 'None yet'}

STRICT HONESTY & QUALITY RULES:
- Return strictly ${targetCount} distinct editorial recommendations spread evenly across [${planReq.startDate} .. ${endDate}].
- Do NOT duplicate existing planned topics or cannibalize the exact same primaryKeyword twice.
- Use one of these exact contentType values: ${planReq.contentTypes.join(', ')}.
- Use one of these exact searchIntent values: informational, commercial, transactional, navigational.
- Use one of these exact priority values: Low, Medium, High, Urgent.
- In telemetryBasis, cite ONLY real workspace context above when applicable (e.g. "Saved Keyword Research cluster", "Verified GSC query impressions", "Site crawl gap") OR explicitly write "AI editorial recommendation (no verified keyword metrics connected)".
- NEVER fabricate search volume numbers, keyword difficulty scores, CPC, traffic forecasts, or guaranteed Google rankings.`,
        config: {
          abortSignal: controller.signal,
          systemInstruction:
            'You are a senior SEO editorial strategist. Return strictly valid JSON matching the schema without invented search volume, KD, CPC, or rank predictions.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              suggestions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    description: { type: Type.STRING },
                    primaryKeyword: { type: Type.STRING },
                    secondaryKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                    searchIntent: { type: Type.STRING },
                    recommendedAngle: { type: Type.STRING },
                    contentType: { type: Type.STRING },
                    targetWordCount: { type: Type.INTEGER },
                    priority: { type: Type.STRING },
                    recommendedDate: { type: Type.STRING },
                    clusterName: { type: Type.STRING },
                    telemetryBasis: { type: Type.STRING },
                  },
                  required: [
                    'title',
                    'description',
                    'primaryKeyword',
                    'secondaryKeywords',
                    'searchIntent',
                    'recommendedAngle',
                    'contentType',
                    'targetWordCount',
                    'priority',
                    'recommendedDate',
                    'clusterName',
                    'telemetryBasis',
                  ],
                },
              },
            },
            required: ['suggestions'],
          },
        },
        parseResponse: (resp) =>
          parseAndValidateGeminiJson(resp.text, (obj) => {
            const rawList = Array.isArray(obj.suggestions) ? obj.suggestions : [];
            if (rawList.length === 0) {
              throw new GeminiClassifiedError({
                status: 502,
                apiStatus: 'INVALID_RESPONSE',
                message: 'Gemini returned an empty content plan.',
                retryable: true,
                canFallback: true,
                isQuotaExhausted: false,
              });
            }
            return { suggestions: rawList };
          }),
      });

      const seenSuggestedKws = new Set<string>();
      const suggestions: AiContentPlanSuggestion[] = [];

      planResult.parsed.suggestions.slice(0, 30).forEach((rawItem, index) => {
        const primaryKeyword = sanitizeCalendarSingleLine(rawItem.primaryKeyword, 200);
        const title = sanitizeCalendarSingleLine(rawItem.title || primaryKeyword, 300);
        if (!primaryKeyword || !title) return;

        // Deduplicate within the plan response itself
        const kwKey = primaryKeyword.toLowerCase();
        if (seenSuggestedKws.has(kwKey)) return;
        seenSuggestedKws.add(kwKey);

        const rawType = String(rawItem.contentType || planReq.contentTypes[0]).trim().toLowerCase();
        const contentType: ArticleType = VALID_ARTICLE_TYPES.has(rawType)
          ? (rawType as ArticleType)
          : planReq.contentTypes[0];

        const rawIntent = String(rawItem.searchIntent || 'informational').trim().toLowerCase();
        const searchIntent: ArticleSearchIntent = VALID_SEARCH_INTENTS.has(rawIntent)
          ? (rawIntent as ArticleSearchIntent)
          : 'informational';

        const rawPriority = sanitizeCalendarSingleLine(rawItem.priority || 'Medium', 16) as CalendarPriority;
        const priority: CalendarPriority = VALID_CALENDAR_PRIORITIES.has(rawPriority)
          ? rawPriority
          : 'Medium';

        // Clamp date cleanly within [startDate, endDate]
        const fallbackDayOffset = Math.min(
          planReq.durationDays - 1,
          Math.floor((index * planReq.durationDays) / Math.max(1, targetCount))
        );
        const defaultDate = addDaysIso(planReq.startDate, fallbackDayOffset);
        let recommendedDate = isValidIsoDate(rawItem.recommendedDate)
          ? rawItem.recommendedDate
          : defaultDate;
        if (recommendedDate < planReq.startDate || recommendedDate > endDate) {
          recommendedDate = defaultDate;
        }

        const dupMatches = detectDuplicateCalendarKeywords(existingItemsList, primaryKeyword, {
          websiteId: planReq.websiteId,
        });

        suggestions.push({
          tempId: makeCalendarId('plan_item'),
          title,
          description: stripUnsafeCalendarText(rawItem.description, 1500),
          primaryKeyword,
          secondaryKeywords: clampCalendarKeywordList(rawItem.secondaryKeywords, primaryKeyword, 8, 120),
          searchIntent,
          recommendedAngle: stripUnsafeCalendarText(rawItem.recommendedAngle, 600),
          contentType,
          targetWordCount: Math.max(
            300,
            Math.min(10000, Math.round(Number(rawItem.targetWordCount) || 1500))
          ),
          priority,
          recommendedDate,
          clusterName: sanitizeCalendarSingleLine(rawItem.clusterName, 140),
          telemetryBasis:
            sanitizeCalendarSingleLine(rawItem.telemetryBasis, 280) ||
            'AI editorial recommendation based on selected niche and audience.',
          isVerifiedMetric: false,
          selected: true,
          ...(dupMatches.length > 0
            ? {
                duplicateWarning: `Matches existing calendar item "${dupMatches[0].item.title}" (${dupMatches[0].item.plannedDate})`,
              }
            : {}),
        });
      });

      if (suggestions.length === 0) {
        throw new GeminiClassifiedError({
          status: 502,
          apiStatus: 'INVALID_RESPONSE',
          message: 'No valid editorial plan items remained after validation.',
          retryable: true,
          canFallback: true,
          isQuotaExhausted: false,
        });
      }

      const plan: AiContentPlanResponse = {
        id: makeCalendarId('plan'),
        websiteId: planReq.websiteId,
        websiteName: siteInfo.websiteName || undefined,
        startDate: planReq.startDate,
        endDate,
        durationDays: planReq.durationDays,
        niche: planReq.niche,
        language: planReq.language,
        country: planReq.country,
        generatedAt: new Date().toISOString(),
        modelUsed: planResult.modelUsed,
        telemetrySourcesUsed,
        dataNotice:
          telemetrySourcesUsed.length > 0
            ? `AI recommendations grounded in ${telemetrySourcesUsed.join(', ')}. Search volume, keyword difficulty, and traffic outcomes are NOT measured or guaranteed by AI recommendations.`
            : 'AI editorial recommendations only (no live SEO volume/KD/ranking telemetry attached). Review, edit, or connect Google Search Console & Keyword Research before saving.',
        suggestions,
      };

      res.json({ plan });
    } catch (err) {
      const gErr = extractGeminiError(err);
      const explicitStatus = (err as { statusCode?: number })?.statusCode;
      const status = explicitStatus || gErr.status;
      if (gErr.retryAfterSeconds) res.setHeader('Retry-After', String(gErr.retryAfterSeconds));
      res.status(status).json({
        error: err instanceof Error && status < 500 ? err.message : gErr.message,
      });
    } finally {
      clearTimeout(timer);
    }
  });
}

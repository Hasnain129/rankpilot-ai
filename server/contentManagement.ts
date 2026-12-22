import type express from 'express';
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
import { verifyOwnedWebsite, loadOwnedCatalogCandidates } from './articleWriter.ts';
import { sanitizePersistedCalendarPayload } from './contentCalendar.ts';
import {
  analyzeArticleSeo,
  slugifyText,
} from '../src/lib/articleWriter.ts';
import {
  sanitizeCalendarSingleLine,
  validateAndNormalizeCalendarItemInput,
} from '../src/lib/contentCalendar.ts';
import {
  buildWordPressPublishingPackage,
  canTransitionEditorialStatus,
  computeBodyAndSeoHash,
  computeMaterialContentHash,
  evaluatePublishingReadiness,
  isValidIanaTimezone,
  isValidTimeHhMm,
  normalizePublishingPlan,
  resolveArticleEditorialStatus,
} from '../src/lib/contentManagement.ts';
import {
  applyApprovalInvalidationIfMaterialChange,
  makePrefixedId,
  maybeCaptureArticleRevisionSnapshot,
  recordEditorialComment,
  syncLinkedCalendarItemsForArticle,
} from './contentSync.ts';
import type {
  ArticlePublishingPlan,
  ArticleRevisionSnapshot,
  ArticleStatus,
  ContentCalendarItem,
  EditorialComment,
  EditorialCommentKind,
  EditorialReviewMetadata,
  EditorialWorkflowStatus,
  SeoArticle,
  SiteCrawl,
  Website,
  WpConnection,
  WpEntity,
} from '../src/types/index.ts';

export interface ContentManagementDeps {
  fsGetDoc?: typeof fsGetDoc;
  fsGetDocWithMeta?: typeof fsGetDocWithMeta;
  fsCreateDoc?: typeof fsCreateDoc;
  fsUpdateDoc?: typeof fsUpdateDoc;
  fsDeleteDoc?: typeof fsDeleteDoc;
  fsQueryByOwnerPaginated?: typeof fsQueryByOwnerPaginated;
  wpLivePublishingEnabled?: boolean;
}

type TransitionAction =
  | 'submit_review'
  | 'request_changes'
  | 'approve'
  | 'reject'
  | 'reopen'
  | 'archive'
  | 'unarchive';

const VALID_TRANSITION_ACTIONS = new Set<TransitionAction>([
  'submit_review',
  'request_changes',
  'approve',
  'reject',
  'reopen',
  'archive',
  'unarchive',
]);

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

function mapStorageError(err: unknown, fallbackMessage: string) {
  const explicitStatus = (err as { statusCode?: number })?.statusCode;
  if (typeof explicitStatus === 'number' && explicitStatus >= 400 && explicitStatus < 600) {
    return {
      status: explicitStatus,
      code: explicitStatus === 409 ? 'ARTICLE_CONFLICT' : 'CONTENT_MGMT_ERROR',
      message: err instanceof Error ? err.message : fallbackMessage,
    };
  }
  if (isFirestoreConcurrencyMetadataError(err) || isFirestoreConflictError(err)) {
    return {
      status: 409,
      code: 'ARTICLE_CONFLICT',
      message: 'This article was modified in another session. Reload the latest state and try again.',
    };
  }
  const status = err instanceof FirestoreRestError ? err.status : 500;
  return {
    status: status >= 400 && status < 600 ? status : 500,
    code: status === 403 ? 'PERMISSION_DENIED' : 'CONTENT_MGMT_ERROR',
    message: err instanceof Error ? err.message : fallbackMessage,
  };
}

function validateOptionalHttpUrl(raw: unknown): string | null | 'INVALID' {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'INVALID';
    return parsed.toString().slice(0, 500);
  } catch {
    return 'INVALID';
  }
}

export function registerContentManagementRoutes(
  app: express.Express,
  options: {
    requireFirebaseAuth: express.RequestHandler;
    deps?: ContentManagementDeps;
  }
) {
  const { requireFirebaseAuth, deps = {} } = options;
  const getDocFn = deps.fsGetDoc ?? fsGetDoc;
  const getDocWithMetaFn = deps.fsGetDocWithMeta ?? fsGetDocWithMeta;
  const createDocFn = deps.fsCreateDoc ?? fsCreateDoc;
  const updateDocFn = deps.fsUpdateDoc ?? fsUpdateDoc;
  const deleteDocFn = deps.fsDeleteDoc ?? fsDeleteDoc;
  const queryOwnerPaginatedFn = deps.fsQueryByOwnerPaginated ?? fsQueryByOwnerPaginated;
  const wpLivePublishingEnabled = deps.wpLivePublishingEnabled === true;

  async function loadCatalogAndWpForArticle(params: {
    idToken: string;
    ownerUid: string;
    websiteId: string | null;
  }) {
    const [website, wpConnections, wpEntities, siteCrawls] = await Promise.all([
      params.websiteId
        ? getDocFn<Website>(params.idToken, 'websites', params.websiteId).catch(() => null)
        : Promise.resolve(null),
      queryOwnerPaginatedFn<WpConnection>(params.idToken, 'wpConnections', params.ownerUid, {
        pageSize: 50,
        maxPages: 2,
      }).catch(() => [] as WpConnection[]),
      queryOwnerPaginatedFn<WpEntity>(params.idToken, 'wpEntities', params.ownerUid, {
        pageSize: 200,
        maxPages: 3,
      }).catch(() => [] as WpEntity[]),
      queryOwnerPaginatedFn<SiteCrawl>(params.idToken, 'siteCrawls', params.ownerUid, {
        pageSize: 25,
        maxPages: 2,
      }).catch(() => [] as SiteCrawl[]),
    ]);

    const scopedWebsiteId = params.websiteId || null;
    const ownedWebsite = website && website.ownerId === params.ownerUid ? website : null;
    const wpConnection = scopedWebsiteId
      ? wpConnections.find((c) => c.ownerId === params.ownerUid && c.websiteId === scopedWebsiteId) ||
        null
      : null;

    const scopedWpEntities = scopedWebsiteId
      ? wpEntities.filter((e) => e.ownerId === params.ownerUid && e.websiteId === scopedWebsiteId)
      : wpEntities.filter((e) => e.ownerId === params.ownerUid);

    const scopedSiteCrawls = scopedWebsiteId
      ? siteCrawls.filter((c) => c.ownerId === params.ownerUid && c.websiteId === scopedWebsiteId)
      : siteCrawls.filter((c) => c.ownerId === params.ownerUid);

    const catalogItems = scopedWebsiteId
      ? await loadOwnedCatalogCandidates({
          idToken: params.idToken,
          ownerUid: params.ownerUid,
          websiteId: scopedWebsiteId,
          queryFn: queryOwnerPaginatedFn,
        }).catch(() => [])
      : scopedSiteCrawls.flatMap((c) =>
          (c.pages || []).slice(0, 20).map((p) => ({
            title: p.title || p.url,
            url: p.url,
            entityType: 'page' as const,
          }))
        );

    return {
      website: ownedWebsite,
      wpConnections,
      wpConnection,
      scopedWpEntities,
      scopedSiteCrawls,
      catalogItems,
    };
  }

  // 1. Overview Inventory (articles + linked calendar items + WP context)
  app.get('/api/content-management/overview', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const rawWebsiteId = typeof req.query.websiteId === 'string' ? req.query.websiteId.trim() : '';
      const filterWebsiteId =
        rawWebsiteId && rawWebsiteId !== 'all' ? rawWebsiteId : null;

      if (filterWebsiteId) {
        await verifyOwnedWebsite({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId: filterWebsiteId,
          getDocFn,
        });
      }

      const [articles, calendarItems, wpConnections, wpEntities] = await Promise.all([
        queryOwnerPaginatedFn<SeoArticle>(auth.idToken, 'articles', auth.uid, {
          pageSize: 100,
          maxPages: 5,
        }),
        queryOwnerPaginatedFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          auth.uid,
          { pageSize: 150, maxPages: 3 }
        ).catch(() => [] as ContentCalendarItem[]),
        queryOwnerPaginatedFn<WpConnection>(auth.idToken, 'wpConnections', auth.uid, {
          pageSize: 50,
          maxPages: 2,
        }).catch(() => [] as WpConnection[]),
        queryOwnerPaginatedFn<WpEntity>(auth.idToken, 'wpEntities', auth.uid, {
          pageSize: 200,
          maxPages: 3,
        }).catch(() => [] as WpEntity[]),
      ]);

      const scopedArticles = articles
        .filter((a) => a.ownerId === auth.uid && (!filterWebsiteId || a.websiteId === filterWebsiteId))
        .sort(
          (a, b) =>
            getTimestampMs(b.updatedAt || b.createdAt) - getTimestampMs(a.updatedAt || a.createdAt)
        );

      const scopedCalendarItems = calendarItems.filter(
        (c) => c.ownerId === auth.uid && (!filterWebsiteId || c.websiteId === filterWebsiteId)
      );

      res.json({
        articles: scopedArticles,
        calendarItems: scopedCalendarItems,
        wpConnections: wpConnections.filter((c) => c.ownerId === auth.uid),
        wpCategories: wpEntities.filter(
          (e) =>
            e.ownerId === auth.uid &&
            e.entityType === 'category' &&
            (!filterWebsiteId || e.websiteId === filterWebsiteId)
        ),
        wpLivePublishingEnabled,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Unable to load content management overview.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 2. Article Details: revisions, comments, linked calendar items, readiness, WordPress draft package
  app.get('/api/content-management/articles/:articleId/details', requireFirebaseAuth, async (req, res) => {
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
        res.status(403).json({ error: 'You do not have permission to view this article.' });
        return;
      }

      const article: SeoArticle = { ...meta.data, id: articleId, updateTime: meta.updateTime };
      const targetWebsiteId =
        article.publishingPlan?.targetWebsiteId ?? article.websiteId ?? null;

      const [revisionsRaw, commentsRaw, calendarRaw, catalogCtx] = await Promise.all([
        queryOwnerPaginatedFn<ArticleRevisionSnapshot>(
          auth.idToken,
          'articleRevisions',
          auth.uid,
          { pageSize: 100, maxPages: 3 }
        ).catch(() => [] as ArticleRevisionSnapshot[]),
        queryOwnerPaginatedFn<EditorialComment>(auth.idToken, 'editorialComments', auth.uid, {
          pageSize: 100,
          maxPages: 3,
        }).catch(() => [] as EditorialComment[]),
        queryOwnerPaginatedFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          auth.uid,
          { pageSize: 150, maxPages: 3 }
        ).catch(() => [] as ContentCalendarItem[]),
        loadCatalogAndWpForArticle({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId: targetWebsiteId,
        }),
      ]);

      const revisions = revisionsRaw
        .filter((r) => r.ownerId === auth.uid && r.articleId === articleId)
        .sort((a, b) => (b.revisionNumber || 0) - (a.revisionNumber || 0));

      const comments = commentsRaw
        .filter((c) => c.ownerId === auth.uid && c.articleId === articleId)
        .sort((a, b) => getTimestampMs(a.createdAt) - getTimestampMs(b.createdAt));

      const linkedCalendarItems = calendarRaw.filter(
        (c) => c.ownerId === auth.uid && c.linkedArticleId === articleId
      );

      const readiness = evaluatePublishingReadiness({
        article,
        website: catalogCtx.website,
        wpEntities: catalogCtx.scopedWpEntities,
        siteCrawls: catalogCtx.scopedSiteCrawls,
      });

      const wpPackage = buildWordPressPublishingPackage({
        article,
        website: catalogCtx.website,
        wpConnection: catalogCtx.wpConnection,
        wpEntities: catalogCtx.scopedWpEntities,
        siteCrawls: catalogCtx.scopedSiteCrawls,
      });

      res.json({
        article,
        revisions,
        comments,
        linkedCalendarItems,
        readiness,
        wpPackage,
        wpLivePublishingEnabled,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Unable to load editorial details.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 3. Editorial Review Transition
  app.post('/api/content-management/articles/:articleId/transition', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const body = (req.body || {}) as {
        action?: TransitionAction;
        notes?: string;
        expectedRevision?: number;
        expectedUpdateTime?: string;
      };

      const action = body.action;
      if (!action || !VALID_TRANSITION_ACTIONS.has(action)) {
        res.status(400).json({ error: 'Unsupported editorial workflow action.' });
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

      const existingRev =
        typeof existingMeta.data.revision === 'number' && Number.isInteger(existingMeta.data.revision)
          ? existingMeta.data.revision
          : 1;
      if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== existingRev) {
        res.status(409).json({
          error: 'Article changed in another session. Reload before updating editorial workflow.',
          code: 'ARTICLE_CONFLICT',
          latestRevision: existingRev,
        });
        return;
      }

      const currentStatus = resolveArticleEditorialStatus(existingMeta.data);
      const cleanNotes = sanitizeCalendarSingleLine(body.notes || '', 1200);

      let targetStatus: EditorialWorkflowStatus;
      let commentKind: EditorialCommentKind;
      let defaultCommentBody: string;

      switch (action) {
        case 'submit_review':
          targetStatus = 'Ready for Review';
          commentKind = 'submit_review';
          defaultCommentBody = 'Submitted article for editorial review.';
          break;
        case 'request_changes':
          if (cleanNotes.length < 3) {
            res.status(400).json({
              error: 'Provide a clear reason or revision note when requesting changes.',
            });
            return;
          }
          targetStatus = 'Changes Requested';
          commentKind = 'request_changes';
          defaultCommentBody = cleanNotes;
          break;
        case 'reject':
          if (cleanNotes.length < 3) {
            res.status(400).json({
              error: 'Provide a rejection reason when returning an article for revisions.',
            });
            return;
          }
          targetStatus = 'Changes Requested';
          commentKind = 'reject';
          defaultCommentBody = cleanNotes;
          break;
        case 'approve':
          targetStatus = 'Approved';
          commentKind = 'approve';
          defaultCommentBody = cleanNotes || 'Approved for editorial publishing.';
          break;
        case 'reopen':
          targetStatus = 'In Progress';
          commentKind = 'restore';
          defaultCommentBody = cleanNotes || 'Reopened article for further editing.';
          break;
        case 'archive':
          targetStatus = 'Archived';
          commentKind = 'archive';
          defaultCommentBody = cleanNotes || 'Archived article.';
          break;
        case 'unarchive': {
          const prev = existingMeta.data.editorialReview?.archivedPreviousStatus;
          targetStatus = prev && prev !== 'Archived' ? prev : 'In Progress';
          commentKind = 'restore';
          defaultCommentBody = cleanNotes || `Restored article from archive to ${targetStatus}.`;
          break;
        }
      }

      if (!canTransitionEditorialStatus(currentStatus, targetStatus)) {
        res.status(400).json({
          error: `Cannot transition article from "${currentStatus}" to "${targetStatus}".`,
        });
        return;
      }

      const currentArticle: SeoArticle = { ...existingMeta.data, id: articleId };
      const targetWebsiteId =
        currentArticle.publishingPlan?.targetWebsiteId ?? currentArticle.websiteId ?? null;
      const catalogCtx = await loadCatalogAndWpForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: targetWebsiteId,
      });
      const readiness = evaluatePublishingReadiness({
        article: currentArticle,
        website: catalogCtx.website,
        wpEntities: catalogCtx.scopedWpEntities,
        siteCrawls: catalogCtx.scopedSiteCrawls,
      });

      if (action === 'approve' && !readiness.readyForApproval) {
        res.status(400).json({
          error:
            readiness.blockingIssues[0] ||
            'Resolve blocking quality checks before approving this article.',
          code: 'APPROVAL_BLOCKED',
          readiness,
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const contentHash = computeMaterialContentHash(currentArticle);
      const prevReview: EditorialReviewMetadata = existingMeta.data.editorialReview || {};
      const nextReview: EditorialReviewMetadata = {
        ...prevReview,
      };

      if (action === 'submit_review') {
        nextReview.submittedAt = nowIso;
        nextReview.submittedByUid = auth.uid;
        nextReview.submittedByEmail = auth.email || '';
        if (cleanNotes) nextReview.reviewerNotes = cleanNotes;
      } else if (action === 'approve') {
        nextReview.decisionByUid = auth.uid;
        nextReview.decisionByEmail = auth.email || '';
        nextReview.decisionAt = nowIso;
        nextReview.reviewerNotes = cleanNotes || 'Approved for editorial publishing.';
        nextReview.approvedContentHash = contentHash;
        delete nextReview.rejectionReason;
        delete nextReview.approvalInvalidatedAt;
        delete nextReview.approvalInvalidatedReason;
      } else if (action === 'request_changes' || action === 'reject') {
        nextReview.decisionByUid = auth.uid;
        nextReview.decisionByEmail = auth.email || '';
        nextReview.decisionAt = nowIso;
        nextReview.rejectionReason = cleanNotes;
        nextReview.reviewerNotes = cleanNotes;
        delete nextReview.approvedContentHash;
      } else if (action === 'reopen') {
        delete nextReview.approvedContentHash;
      } else if (action === 'archive') {
        nextReview.archivedAt = nowIso;
        nextReview.archivedPreviousStatus = currentStatus;
      } else if (action === 'unarchive') {
        delete nextReview.archivedAt;
        delete nextReview.archivedPreviousStatus;
      }

      const nextRevision = existingRev + 1;
      const nextArticleState: SeoArticle = {
        ...currentArticle,
        editorialStatus: targetStatus,
        editorialReview: nextReview,
        lastContentHash: contentHash,
        revision: nextRevision,
      };

      const revSnapshot = await maybeCaptureArticleRevisionSnapshot({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        previousArticle: currentArticle,
        article: nextArticleState,
        workflowTransition: true,
        forceChangeType: 'workflow_transition',
        forceSummary: `Editorial status changed from ${currentStatus} to ${targetStatus}.`,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsCreateDoc: createDocFn,
          fsGetDocWithMeta: getDocWithMetaFn,
        },
      });

      const updateFields: Record<string, unknown> = {
        editorialStatus: targetStatus,
        editorialReview: nextReview,
        lastContentHash: contentHash,
        revision: nextRevision,
      };
      if (revSnapshot) {
        updateFields.latestRevisionNumber = revSnapshot.revisionNumber;
      }

      const rawExpectedUpdateTime =
        typeof body.expectedUpdateTime === 'string' && isValidFirestoreTimestamp(body.expectedUpdateTime)
          ? body.expectedUpdateTime
          : existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
          ? existingMeta.updateTime
          : undefined;

      await updateDocFn(auth.idToken, 'articles', articleId, updateFields, {
        setUpdatedAt: true,
        ...(rawExpectedUpdateTime ? { expectedUpdateTime: rawExpectedUpdateTime } : {}),
      });

      const comment = await recordEditorialComment({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        articleId,
        kind: commentKind,
        body: cleanNotes || defaultCommentBody,
        resultingStatus: targetStatus,
        createDocFn,
        getDocWithMetaFn,
      }).catch(() => null);

      const refreshed = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
        () => null
      );
      const savedArticle: SeoArticle = refreshed
        ? { ...refreshed.data, id: articleId, updateTime: refreshed.updateTime }
        : {
            ...nextArticleState,
            ...(revSnapshot ? { latestRevisionNumber: revSnapshot.revisionNumber } : {}),
          };

      const syncResult = await syncLinkedCalendarItemsForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        article: savedArticle,
        action: 'upsert',
        targetCalendarItemId: savedArticle.sourceCalendarItemId ?? null,
        forceStatusSync: true,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsGetDocWithMeta: getDocWithMetaFn,
          fsUpdateDoc: updateDocFn,
        },
      });

      res.json({
        article: savedArticle,
        comment,
        revision: revSnapshot,
        syncedCalendarItems: syncResult.syncedItems,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to update editorial workflow status.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 4. Append Editorial Review Comment
  app.post('/api/content-management/articles/:articleId/comments', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const existing = await getDocFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!existing) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (existing.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to comment on this article.' });
        return;
      }

      const rawBody = sanitizeCalendarSingleLine((req.body as { body?: string })?.body || '', 2000);
      if (rawBody.length < 2) {
        res.status(400).json({ error: 'Comment must be at least 2 characters.' });
        return;
      }

      const comment = await recordEditorialComment({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        articleId,
        kind: 'comment',
        body: rawBody,
        resultingStatus: resolveArticleEditorialStatus(existing),
        createDocFn,
        getDocWithMetaFn,
      });

      res.status(201).json({ comment });
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to save editorial comment.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 5. Internal Publishing Planner: Schedule / Reschedule / Cancel / Mark Published
  app.post('/api/content-management/articles/:articleId/schedule', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const { articleId } = req.params;
      if (!isValidDocId(articleId)) {
        res.status(400).json({ error: 'Invalid article ID format.' });
        return;
      }

      const body = (req.body || {}) as {
        action?: 'schedule' | 'reschedule' | 'cancel' | 'mark_published';
        plannedDate?: string;
        plannedTime?: string;
        timezone?: string;
        targetWebsiteId?: string | null;
        manualPublishedUrl?: string | null;
        createCalendarItemIfMissing?: boolean;
        expectedRevision?: number;
        expectedUpdateTime?: string;
      };

      const action = body.action || 'schedule';
      if (!['schedule', 'reschedule', 'cancel', 'mark_published'].includes(action)) {
        res.status(400).json({ error: 'Invalid publishing schedule action.' });
        return;
      }

      const existingMeta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId);
      if (!existingMeta) {
        res.status(404).json({ error: 'Article not found.' });
        return;
      }
      if (existingMeta.data.ownerId !== auth.uid) {
        res.status(403).json({ error: 'You do not have permission to schedule this article.' });
        return;
      }

      const existingRev =
        typeof existingMeta.data.revision === 'number' && Number.isInteger(existingMeta.data.revision)
          ? existingMeta.data.revision
          : 1;
      if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== existingRev) {
        res.status(409).json({
          error: 'Article changed elsewhere. Reload before updating publishing schedule.',
          code: 'ARTICLE_CONFLICT',
          latestRevision: existingRev,
        });
        return;
      }

      const currentStatus = resolveArticleEditorialStatus(existingMeta.data);
      const currentArticle: SeoArticle = { ...existingMeta.data, id: articleId };
      const existingPlan = normalizePublishingPlan(
        existingMeta.data.publishingPlan,
        existingMeta.data.seoMetadata?.slug || ''
      ).normalized;

      let targetWebsiteId =
        body.targetWebsiteId !== undefined ? body.targetWebsiteId : existingPlan.targetWebsiteId ?? existingMeta.data.websiteId;
      if (targetWebsiteId === '' || targetWebsiteId === 'all') targetWebsiteId = null;
      if (targetWebsiteId) {
        await verifyOwnedWebsite({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId: targetWebsiteId,
          getDocFn,
        });
      }

      let nextStatus: EditorialWorkflowStatus = currentStatus;
      let nextPlan: ArticlePublishingPlan = {
        ...existingPlan,
        targetWebsiteId: targetWebsiteId ?? null,
      };
      let commentKind: EditorialCommentKind = 'schedule';
      let commentBody = '';

      if (action === 'cancel') {
        if (currentStatus !== 'Scheduled') {
          res.status(400).json({ error: 'Only scheduled articles can have their schedule canceled.' });
          return;
        }
        const currentHash = computeMaterialContentHash(currentArticle);
        const stillApproved =
          Boolean(existingMeta.data.editorialReview?.approvedContentHash) &&
          existingMeta.data.editorialReview?.approvedContentHash === currentHash;
        nextStatus = stillApproved ? 'Approved' : 'In Progress';
        delete nextPlan.plannedDate;
        delete nextPlan.plannedTime;
        delete nextPlan.scheduledAt;
        delete nextPlan.scheduledByUid;
        commentKind = 'restore';
        commentBody = `Canceled internal editorial schedule; returned status to ${nextStatus}.`;
      } else if (action === 'mark_published') {
        if (currentStatus !== 'Approved' && currentStatus !== 'Scheduled') {
          res.status(400).json({
            error: 'Approve or schedule this article before marking it manually published.',
          });
          return;
        }
        const checkedUrl = validateOptionalHttpUrl(body.manualPublishedUrl);
        if (checkedUrl === 'INVALID') {
          res.status(400).json({ error: 'Published URL must be a valid http(s) URL.' });
          return;
        }
        nextStatus = 'Published';
        nextPlan = {
          ...nextPlan,
          manualPublishedAt: new Date().toISOString(),
          manualPublishedByUid: auth.uid,
          ...(checkedUrl ?? nextPlan.manualPublishedUrl
            ? { manualPublishedUrl: checkedUrl ?? nextPlan.manualPublishedUrl }
            : {}),
        };
        commentKind = 'publish_manual';
        commentBody = checkedUrl
          ? `Marked article as manually published (${checkedUrl}).`
          : 'Marked article as manually published.';
      } else {
        // schedule or reschedule
        if (currentStatus !== 'Approved' && currentStatus !== 'Scheduled') {
          res.status(400).json({
            error: 'Articles must be Approved before they can be placed in the publishing queue.',
          });
          return;
        }
        const plannedDate = String(body.plannedDate || '').trim();
        const plannedTime = String(body.plannedTime || '09:00').trim();
        const timezone = String(body.timezone || existingPlan.timezone || 'UTC').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(plannedDate)) {
          res.status(400).json({ error: 'Scheduled date must use YYYY-MM-DD format.' });
          return;
        }
        if (!isValidTimeHhMm(plannedTime)) {
          res.status(400).json({ error: 'Scheduled time must use 24-hour HH:mm format.' });
          return;
        }
        if (!isValidIanaTimezone(timezone)) {
          res.status(400).json({ error: `Invalid IANA timezone: "${timezone}".` });
          return;
        }

        nextStatus = 'Scheduled';
        nextPlan = {
          ...nextPlan,
          plannedDate,
          plannedTime,
          timezone,
          scheduledAt: new Date().toISOString(),
          scheduledByUid: auth.uid,
        };
        commentKind = 'schedule';
        commentBody =
          action === 'reschedule'
            ? `Rescheduled internal publishing slot to ${plannedDate} ${plannedTime} (${timezone}).`
            : `Scheduled internal publishing slot for ${plannedDate} ${plannedTime} (${timezone}).`;
      }

      const nextRev = existingRev + 1;
      const nextArticleState: SeoArticle = {
        ...currentArticle,
        editorialStatus: nextStatus,
        publishingPlan: nextPlan,
        lastContentHash: computeMaterialContentHash({
          ...currentArticle,
          publishingPlan: nextPlan,
        }),
        revision: nextRev,
      };
      // Note: scheduling/canceling/manual-marking keeps approvedContentHash aligned when Approved->Scheduled->Published
      const updatedReview: EditorialReviewMetadata = {
        ...(existingMeta.data.editorialReview || {}),
        ...(existingMeta.data.editorialReview?.approvedContentHash
          ? { approvedContentHash: nextArticleState.lastContentHash }
          : {}),
      };
      nextArticleState.editorialReview = updatedReview;

      const revSnapshot = await maybeCaptureArticleRevisionSnapshot({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        previousArticle: currentArticle,
        article: nextArticleState,
        workflowTransition: true,
        forceChangeType: 'workflow_transition',
        forceSummary: commentBody,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsCreateDoc: createDocFn,
          fsGetDocWithMeta: getDocWithMetaFn,
        },
      });

      const updateFields: Record<string, unknown> = {
        editorialStatus: nextStatus,
        editorialReview: updatedReview,
        publishingPlan: nextPlan,
        lastContentHash: nextArticleState.lastContentHash,
        revision: nextRev,
        ...(revSnapshot ? { latestRevisionNumber: revSnapshot.revisionNumber } : {}),
      };

      const rawExpectedUpdateTime =
        typeof body.expectedUpdateTime === 'string' && isValidFirestoreTimestamp(body.expectedUpdateTime)
          ? body.expectedUpdateTime
          : existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
          ? existingMeta.updateTime
          : undefined;

      await updateDocFn(auth.idToken, 'articles', articleId, updateFields, {
        setUpdatedAt: true,
        ...(rawExpectedUpdateTime ? { expectedUpdateTime: rawExpectedUpdateTime } : {}),
      });

      const comment = await recordEditorialComment({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        articleId,
        kind: commentKind,
        body: commentBody,
        resultingStatus: nextStatus,
        createDocFn,
        getDocWithMetaFn,
      }).catch(() => null);

      const refreshed = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
        () => null
      );
      const savedArticle: SeoArticle = refreshed
        ? { ...refreshed.data, id: articleId, updateTime: refreshed.updateTime }
        : nextArticleState;

      let targetCalId: string | null = savedArticle.sourceCalendarItemId ?? null;
      if (
        (action === 'schedule' || action === 'reschedule') &&
        body.createCalendarItemIfMissing &&
        nextPlan.plannedDate
      ) {
        const allCal = await queryOwnerPaginatedFn<ContentCalendarItem>(
          auth.idToken,
          'contentCalendarItems',
          auth.uid,
          { pageSize: 150, maxPages: 3 }
        ).catch(() => [] as ContentCalendarItem[]);
        const alreadyLinked = allCal.some(
          (c) => c.ownerId === auth.uid && c.linkedArticleId === articleId
        );
        if (!alreadyLinked) {
          const check = validateAndNormalizeCalendarItemInput({
            websiteId: targetWebsiteId ?? savedArticle.websiteId ?? null,
            title: savedArticle.title,
            primaryKeyword: savedArticle.primaryKeyword,
            secondaryKeywords: savedArticle.secondaryKeywords,
            contentType: savedArticle.configuration?.articleType || 'blog_post',
            targetWordCount: savedArticle.configuration?.targetWordCount || 1500,
            language: savedArticle.configuration?.language || 'en',
            country: savedArticle.configuration?.country || 'US',
            searchIntent: savedArticle.configuration?.searchIntent || 'informational',
            priority: 'High',
            status: 'Scheduled',
            plannedDate: nextPlan.plannedDate,
            origin: 'article_writer',
            linkedArticleId: articleId,
            linkedArticleTitle: savedArticle.title,
            linkedArticleStatus: savedArticle.status as ArticleStatus,
            linkedArticleSeoScore: savedArticle.seoAnalysis?.overallScore ?? null,
            linkedArticleWordCount: savedArticle.wordCount ?? 0,
          });
          if (check.valid) {
            const newCalId = makePrefixedId('cal');
            const calPayload = sanitizePersistedCalendarPayload({
              ownerId: auth.uid,
              normalized: check.normalized,
              revision: 1,
            });
            await createDocFn(auth.idToken, 'contentCalendarItems', newCalId, calPayload, [
              'createdAt',
              'updatedAt',
            ]).catch(() => undefined);
            targetCalId = newCalId;
          }
        }
      }

      const syncResult = await syncLinkedCalendarItemsForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        article: savedArticle,
        action: 'upsert',
        targetCalendarItemId: targetCalId,
        forceStatusSync: true,
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsGetDocWithMeta: getDocWithMetaFn,
          fsUpdateDoc: updateDocFn,
        },
      });

      res.json({
        article: savedArticle,
        comment,
        revision: revSnapshot,
        syncedCalendarItems: syncResult.syncedItems,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to update publishing schedule.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 6. Update WordPress Draft Preparation Metadata (never pushes live changes)
  app.put('/api/content-management/articles/:articleId/publishing-prep', requireFirebaseAuth, async (req, res) => {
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
        res.status(403).json({ error: 'You do not have permission to edit publishing metadata.' });
        return;
      }

      const body = (req.body || {}) as Partial<ArticlePublishingPlan> & {
        expectedRevision?: number;
        expectedUpdateTime?: string;
      };
      const existingRev =
        typeof existingMeta.data.revision === 'number' && Number.isInteger(existingMeta.data.revision)
          ? existingMeta.data.revision
          : 1;
      if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== existingRev) {
        res.status(409).json({
          error: 'Article changed elsewhere. Reload before updating WordPress draft settings.',
          code: 'ARTICLE_CONFLICT',
          latestRevision: existingRev,
        });
        return;
      }

      let targetWebsiteId =
        body.targetWebsiteId !== undefined
          ? body.targetWebsiteId
          : existingMeta.data.publishingPlan?.targetWebsiteId ?? existingMeta.data.websiteId ?? null;
      if (targetWebsiteId === '' || targetWebsiteId === 'all') targetWebsiteId = null;

      if (targetWebsiteId) {
        await verifyOwnedWebsite({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          websiteId: targetWebsiteId,
          getDocFn,
        });
      }

      const catalogCtx = await loadCatalogAndWpForArticle({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        websiteId: targetWebsiteId,
      });

      const verifiedCategoryNames = new Set(
        catalogCtx.scopedWpEntities
          .filter((e) => e.entityType === 'category')
          .map((c) => c.title.trim().toLowerCase())
      );
      const requestedCategories = Array.isArray(body.wpCategories)
        ? body.wpCategories.map((c) => String(c).trim()).filter(Boolean)
        : existingMeta.data.publishingPlan?.wpCategories || [];
      // Strictly keep only catalog-verified categories so we never invent unverified WordPress terms
      const cleanCategories =
        verifiedCategoryNames.size > 0
          ? requestedCategories.filter((c) => verifiedCategoryNames.has(c.toLowerCase())).slice(0, 15)
          : [];

      const planCheck = normalizePublishingPlan(
        {
          ...(existingMeta.data.publishingPlan || {}),
          ...(body.wpTargetSlug !== undefined
            ? { wpTargetSlug: slugifyText(String(body.wpTargetSlug || '')) }
            : {}),
          ...(body.wpTags !== undefined ? { wpTags: body.wpTags } : {}),
          ...(body.featuredImageUrl !== undefined
            ? { featuredImageUrl: body.featuredImageUrl }
            : {}),
          ...(body.featuredImageAlt !== undefined
            ? { featuredImageAlt: body.featuredImageAlt }
            : {}),
          ...(body.publishingNotes !== undefined ? { publishingNotes: body.publishingNotes } : {}),
          targetWebsiteId,
          wpCategories: cleanCategories,
        },
        existingMeta.data.seoMetadata?.slug || ''
      );

      if (!planCheck.valid) {
        res.status(400).json({ error: planCheck.errors[0] || 'Invalid publishing preparation input.' });
        return;
      }

      const nextRev = existingRev + 1;
      const baseNextFields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'> = {
        ...existingMeta.data,
        publishingPlan: planCheck.normalized,
        revision: nextRev,
      };
      const invalidation = applyApprovalInvalidationIfMaterialChange({
        previousArticle: existingMeta.data,
        nextFields: baseNextFields,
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
        workflowTransition: invalidation.invalidated,
        forceSummary: invalidation.invalidated
          ? 'Publishing metadata changed; approval invalidated.'
          : 'Updated WordPress draft preparation metadata.',
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsCreateDoc: createDocFn,
          fsGetDocWithMeta: getDocWithMetaFn,
        },
      });

      const updateFields: Record<string, unknown> = {
        publishingPlan: planCheck.normalized,
        lastContentHash: invalidation.fields.lastContentHash,
        revision: nextRev,
        ...(invalidation.fields.editorialStatus
          ? { editorialStatus: invalidation.fields.editorialStatus }
          : {}),
        ...(invalidation.fields.editorialReview
          ? { editorialReview: invalidation.fields.editorialReview }
          : {}),
        ...(revSnapshot ? { latestRevisionNumber: revSnapshot.revisionNumber } : {}),
      };

      const rawExpectedUpdateTime =
        typeof body.expectedUpdateTime === 'string' && isValidFirestoreTimestamp(body.expectedUpdateTime)
          ? body.expectedUpdateTime
          : existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
          ? existingMeta.updateTime
          : undefined;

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

      const refreshed = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
        () => null
      );
      const savedArticle: SeoArticle = refreshed
        ? { ...refreshed.data, id: articleId, updateTime: refreshed.updateTime }
        : candidateArticle;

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

      const readiness = evaluatePublishingReadiness({
        article: savedArticle,
        website: catalogCtx.website,
        wpEntities: catalogCtx.scopedWpEntities,
        siteCrawls: catalogCtx.scopedSiteCrawls,
      });
      const wpPackage = buildWordPressPublishingPackage({
        article: savedArticle,
        website: catalogCtx.website,
        wpConnection: catalogCtx.wpConnection,
        wpEntities: catalogCtx.scopedWpEntities,
        siteCrawls: catalogCtx.scopedSiteCrawls,
      });

      res.json({
        article: savedArticle,
        readiness,
        wpPackage,
        approvalInvalidated: invalidation.invalidated,
        approvalInvalidatedReason: invalidation.reason,
        syncedCalendarItems: syncResult.syncedItems,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to save publishing preparation settings.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 7. Create Manual Checkpoint Revision Snapshot
  app.post('/api/content-management/articles/:articleId/revisions', requireFirebaseAuth, async (req, res) => {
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
        res.status(403).json({ error: 'You do not have permission to checkpoint this article.' });
        return;
      }

      const summary = sanitizeCalendarSingleLine(
        (req.body as { summary?: string })?.summary || 'Manual editorial checkpoint',
        300
      );
      const article: SeoArticle = { ...existingMeta.data, id: articleId };

      const snapshot = await maybeCaptureArticleRevisionSnapshot({
        idToken: auth.idToken,
        ownerUid: auth.uid,
        actorEmail: auth.email || '',
        previousArticle: article,
        article,
        explicitCheckpoint: true,
        forceChangeType: 'checkpoint',
        forceSummary: summary || 'Manual editorial checkpoint',
        deps: {
          fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
          fsCreateDoc: createDocFn,
          fsGetDocWithMeta: getDocWithMetaFn,
        },
      });

      if (!snapshot) {
        res.status(500).json({ error: 'Unable to persist revision checkpoint.' });
        return;
      }

      const nextRev = (existingMeta.data.revision || 1) + 1;
      await updateDocFn(
        auth.idToken,
        'articles',
        articleId,
        {
          latestRevisionNumber: snapshot.revisionNumber,
          revision: nextRev,
        },
        {
          setUpdatedAt: true,
          ...(existingMeta.updateTime && isValidFirestoreTimestamp(existingMeta.updateTime)
            ? { expectedUpdateTime: existingMeta.updateTime }
            : {}),
        }
      );

      const refreshed = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
        () => null
      );

      res.status(201).json({
        revision: snapshot,
        article: refreshed
          ? { ...refreshed.data, id: articleId, updateTime: refreshed.updateTime }
          : { ...article, latestRevisionNumber: snapshot.revisionNumber, revision: nextRev },
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to create revision checkpoint.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });

  // 8. Restore Revision Safely (preserves full history & creates pre-restore backup + new restore revision)
  app.post(
    '/api/content-management/articles/:articleId/revisions/:revisionId/restore',
    requireFirebaseAuth,
    async (req, res) => {
      try {
        const auth = req.firebaseAuth!;
        const { articleId, revisionId } = req.params;
        if (!isValidDocId(articleId) || !isValidDocId(revisionId)) {
          res.status(400).json({ error: 'Invalid article or revision ID format.' });
          return;
        }

        const [articleMeta, targetRevision] = await Promise.all([
          getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId),
          getDocFn<ArticleRevisionSnapshot>(auth.idToken, 'articleRevisions', revisionId),
        ]);

        if (!articleMeta) {
          res.status(404).json({ error: 'Article not found.' });
          return;
        }
        if (articleMeta.data.ownerId !== auth.uid) {
          res.status(403).json({ error: 'You do not have permission to restore this article.' });
          return;
        }
        if (!targetRevision || targetRevision.articleId !== articleId) {
          res.status(404).json({ error: 'Revision snapshot not found for this article.' });
          return;
        }
        if (targetRevision.ownerId !== auth.uid) {
          res.status(403).json({ error: 'You do not have permission to access this revision.' });
          return;
        }

        const body = (req.body || {}) as {
          expectedRevision?: number;
          expectedUpdateTime?: string;
        };
        const existingRev =
          typeof articleMeta.data.revision === 'number' && Number.isInteger(articleMeta.data.revision)
            ? articleMeta.data.revision
            : 1;
        if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== existingRev) {
          res.status(409).json({
            error: 'Article changed elsewhere. Reload before restoring an older revision.',
            code: 'ARTICLE_CONFLICT',
            latestRevision: existingRev,
          });
          return;
        }

        const currentArticle: SeoArticle = { ...articleMeta.data, id: articleId };
        const existingRevs = await queryOwnerPaginatedFn<ArticleRevisionSnapshot>(
          auth.idToken,
          'articleRevisions',
          auth.uid,
          { pageSize: 100, maxPages: 3 }
        );
        const forArticle = existingRevs
          .filter((r) => r.ownerId === auth.uid && r.articleId === articleId)
          .sort((a, b) => (b.revisionNumber || 0) - (a.revisionNumber || 0));
        const latestRev = forArticle[0] || null;
        const currentBodyHash = computeBodyAndSeoHash(currentArticle);

        let backupRevision: ArticleRevisionSnapshot | null = null;
        if (!latestRev || latestRev.contentHash !== currentBodyHash) {
          backupRevision = await maybeCaptureArticleRevisionSnapshot({
            idToken: auth.idToken,
            ownerUid: auth.uid,
            actorEmail: auth.email || '',
            previousArticle: currentArticle,
            article: currentArticle,
            forceChangeType: 'pre_restore_backup',
            forceSummary: `Automatic backup before restoring v${targetRevision.revisionNumber}.`,
            deps: {
              fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
              fsCreateDoc: createDocFn,
              fsGetDocWithMeta: getDocWithMetaFn,
            },
          });
        }

        const restoredSeoMetadata = {
          ...(currentArticle.seoMetadata || {}),
          ...(targetRevision.seoMetadata || {}),
        };
        const restoredContent = targetRevision.content || '';
        const restoredAnalysis = analyzeArticleSeo({
          title: targetRevision.title,
          content: restoredContent,
          configuration: {
            primaryKeyword: targetRevision.primaryKeyword,
            secondaryKeywords: targetRevision.secondaryKeywords || [],
            targetWordCount: currentArticle.configuration?.targetWordCount || 1500,
          },
          seoMetadata: restoredSeoMetadata,
          outline: currentArticle.outline,
        });
        const restoredWordCount = restoredAnalysis.wordCount;

        const nextRev = existingRev + 1;
        const nextFields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'> = {
          ...currentArticle,
          title: targetRevision.title,
          primaryKeyword: targetRevision.primaryKeyword,
          secondaryKeywords: targetRevision.secondaryKeywords || [],
          content: restoredContent,
          seoMetadata: restoredSeoMetadata,
          wordCount: restoredWordCount,
          seoAnalysis: restoredAnalysis,
          revision: nextRev,
        };

        const invalidation = applyApprovalInvalidationIfMaterialChange({
          previousArticle: currentArticle,
          nextFields,
        });

        const candidateRestored: SeoArticle = {
          ...currentArticle,
          ...invalidation.fields,
          id: articleId,
        };

        const restoredRevision = await maybeCaptureArticleRevisionSnapshot({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          actorEmail: auth.email || '',
          previousArticle: currentArticle,
          article: candidateRestored,
          forceChangeType: 'restore',
          forceSummary: `Restored revision v${targetRevision.revisionNumber} (${targetRevision.changeSummary}).`,
          restoredFromRevisionId: revisionId,
          deps: {
            fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
            fsCreateDoc: createDocFn,
            fsGetDocWithMeta: getDocWithMetaFn,
          },
        });

        const updateFields: Record<string, unknown> = {
          title: candidateRestored.title,
          primaryKeyword: candidateRestored.primaryKeyword,
          secondaryKeywords: candidateRestored.secondaryKeywords,
          content: candidateRestored.content,
          seoMetadata: candidateRestored.seoMetadata,
          wordCount: candidateRestored.wordCount,
          seoAnalysis: candidateRestored.seoAnalysis,
          lastContentHash: invalidation.fields.lastContentHash,
          revision: nextRev,
          ...(invalidation.fields.editorialStatus
            ? { editorialStatus: invalidation.fields.editorialStatus }
            : {}),
          ...(invalidation.fields.editorialReview
            ? { editorialReview: invalidation.fields.editorialReview }
            : {}),
          ...(restoredRevision ? { latestRevisionNumber: restoredRevision.revisionNumber } : {}),
        };

        const rawExpectedUpdateTime =
          typeof body.expectedUpdateTime === 'string' && isValidFirestoreTimestamp(body.expectedUpdateTime)
            ? body.expectedUpdateTime
            : articleMeta.updateTime && isValidFirestoreTimestamp(articleMeta.updateTime)
            ? articleMeta.updateTime
            : undefined;

        await updateDocFn(auth.idToken, 'articles', articleId, updateFields, {
          setUpdatedAt: true,
          ...(rawExpectedUpdateTime ? { expectedUpdateTime: rawExpectedUpdateTime } : {}),
        });

        await recordEditorialComment({
          idToken: auth.idToken,
          ownerUid: auth.uid,
          actorEmail: auth.email || '',
          articleId,
          kind: 'restore',
          body: `Restored content and SEO metadata from revision v${targetRevision.revisionNumber}.`,
          resultingStatus: resolveArticleEditorialStatus(candidateRestored),
          createDocFn,
          getDocWithMetaFn,
        }).catch(() => null);

        const refreshed = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', articleId).catch(
          () => null
        );
        const savedArticle: SeoArticle = refreshed
          ? { ...refreshed.data, id: articleId, updateTime: refreshed.updateTime }
          : {
              ...candidateRestored,
              ...(restoredRevision ? { latestRevisionNumber: restoredRevision.revisionNumber } : {}),
            };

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
          backupRevision,
          restoredRevision,
          approvalInvalidated: invalidation.invalidated,
          syncedCalendarItems: syncResult.syncedItems,
        });
      } catch (err) {
        const mapped = mapStorageError(err, 'Failed to restore article revision.');
        res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
      }
    }
  );

  // 9. Safe Bounded Bulk Actions (archive, unarchive, move_in_progress, delete)
  app.post('/api/content-management/bulk', requireFirebaseAuth, async (req, res) => {
    try {
      const auth = req.firebaseAuth!;
      const body = (req.body || {}) as {
        action?: 'archive' | 'unarchive' | 'move_in_progress' | 'delete';
        articleIds?: string[];
      };

      const action = body.action;
      if (!action || !['archive', 'unarchive', 'move_in_progress', 'delete'].includes(action)) {
        res.status(400).json({ error: 'Unsupported bulk content action.' });
        return;
      }

      const rawIds = Array.isArray(body.articleIds) ? body.articleIds : [];
      const uniqueIds = Array.from(new Set(rawIds.map((id) => String(id).trim()).filter(Boolean)));
      if (uniqueIds.length === 0 || uniqueIds.length > 25) {
        res.status(400).json({ error: 'Select between 1 and 25 articles for a bulk action.' });
        return;
      }

      for (const id of uniqueIds) {
        if (!isValidDocId(id)) {
          res.status(400).json({ error: `Invalid article ID "${id}".` });
          return;
        }
      }

      const succeededIds: string[] = [];
      const failed: Array<{ id: string; status: number; error: string }> = [];
      const syncedCalendarItems: ContentCalendarItem[] = [];

      for (const id of uniqueIds) {
        try {
          const meta = await getDocWithMetaFn<SeoArticle>(auth.idToken, 'articles', id);
          if (!meta) {
            failed.push({ id, status: 404, error: 'Article not found.' });
            continue;
          }
          if (meta.data.ownerId !== auth.uid) {
            failed.push({
              id,
              status: 403,
              error: 'Permission denied: article belongs to a different account.',
            });
            continue;
          }

          const currentStatus = resolveArticleEditorialStatus(meta.data);
          const expectedUpdateTime =
            meta.updateTime && isValidFirestoreTimestamp(meta.updateTime) ? meta.updateTime : undefined;

          if (action === 'delete') {
            await deleteDocFn(
              auth.idToken,
              'articles',
              id,
              expectedUpdateTime ? { expectedUpdateTime } : undefined
            );
            const unlinkSync = await syncLinkedCalendarItemsForArticle({
              idToken: auth.idToken,
              ownerUid: auth.uid,
              article: { ...meta.data, id },
              action: 'unlink',
              deps: {
                fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
                fsGetDocWithMeta: getDocWithMetaFn,
                fsUpdateDoc: updateDocFn,
              },
            });
            syncedCalendarItems.push(...unlinkSync.syncedItems);
            succeededIds.push(id);
            continue;
          }

          let targetStatus: EditorialWorkflowStatus = currentStatus;
          const nextReview: EditorialReviewMetadata = { ...(meta.data.editorialReview || {}) };
          if (action === 'archive') {
            if (currentStatus === 'Archived') {
              succeededIds.push(id);
              continue;
            }
            nextReview.archivedPreviousStatus = currentStatus;
            targetStatus = 'Archived';
          } else if (action === 'unarchive') {
            if (currentStatus !== 'Archived') {
              succeededIds.push(id);
              continue;
            }
            targetStatus =
              nextReview.archivedPreviousStatus && nextReview.archivedPreviousStatus !== 'Archived'
                ? nextReview.archivedPreviousStatus
                : 'In Progress';
            delete nextReview.archivedPreviousStatus;
          } else if (action === 'move_in_progress') {
            if (!canTransitionEditorialStatus(currentStatus, 'In Progress')) {
              failed.push({
                id,
                status: 400,
                error: `Cannot move "${meta.data.title}" from "${currentStatus}" to In Progress.`,
              });
              continue;
            }
            targetStatus = 'In Progress';
            delete nextReview.approvedContentHash;
          }

          const nextRev = (meta.data.revision || 1) + 1;
          await updateDocFn(
            auth.idToken,
            'articles',
            id,
            {
              editorialStatus: targetStatus,
              editorialReview: nextReview,
              revision: nextRev,
            },
            {
              setUpdatedAt: true,
              ...(expectedUpdateTime ? { expectedUpdateTime } : {}),
            }
          );

          const syncRes = await syncLinkedCalendarItemsForArticle({
            idToken: auth.idToken,
            ownerUid: auth.uid,
            article: { ...meta.data, id, editorialStatus: targetStatus, editorialReview: nextReview },
            action: 'upsert',
            targetCalendarItemId: meta.data.sourceCalendarItemId ?? null,
            forceStatusSync: true,
            deps: {
              fsQueryByOwnerPaginated: queryOwnerPaginatedFn,
              fsGetDocWithMeta: getDocWithMetaFn,
              fsUpdateDoc: updateDocFn,
            },
          });
          syncedCalendarItems.push(...syncRes.syncedItems);
          succeededIds.push(id);
        } catch (itemErr) {
          const mapped = mapStorageError(itemErr, 'Bulk operation failed for article.');
          failed.push({ id, status: mapped.status, error: mapped.message });
        }
      }

      if (failed.length > 0 && succeededIds.length === 0) {
        res.status(failed[0].status || 400).json({
          error: failed[0].error,
          succeededIds,
          failed,
          syncedCalendarItems,
        });
        return;
      }

      res.status(failed.length > 0 ? 207 : 200).json({
        ...(failed.length > 0
          ? { error: `${failed.length} item(s) failed: ${failed[0].error}` }
          : {}),
        succeededIds,
        failed,
        syncedCalendarItems,
      });
    } catch (err) {
      const mapped = mapStorageError(err, 'Bulk content operation failed.');
      res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
    }
  });
}

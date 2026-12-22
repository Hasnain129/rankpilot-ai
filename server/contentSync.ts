import crypto from 'node:crypto';
import type {
  fsCreateDoc,
  fsGetDoc,
  fsGetDocWithMeta,
  fsQueryByOwnerPaginated,
  fsUpdateDoc,
} from './firebaseAuth.ts';
import { isValidFirestoreTimestamp } from './firebaseAuth.ts';
import { sanitizeCalendarSingleLine } from '../src/lib/contentCalendar.ts';
import {
  computeBodyAndSeoHash,
  computeMaterialContentHash,
  mapEditorialStatusToCalendarStatus,
  resolveArticleEditorialStatus,
  shouldCreateRevisionSnapshot,
} from '../src/lib/contentManagement.ts';
import type {
  ArticleRevisionChangeType,
  ArticleRevisionSnapshot,
  ArticleStatus,
  ContentCalendarItem,
  EditorialComment,
  EditorialCommentKind,
  EditorialWorkflowStatus,
  SeoArticle,
} from '../src/types/index.ts';

export interface SyncStoreDeps {
  fsGetDoc: typeof fsGetDoc;
  fsGetDocWithMeta: typeof fsGetDocWithMeta;
  fsCreateDoc: typeof fsCreateDoc;
  fsUpdateDoc: typeof fsUpdateDoc;
  fsQueryByOwnerPaginated: typeof fsQueryByOwnerPaginated;
}

const VALID_ARTICLE_STATUSES = new Set<ArticleStatus>([
  'draft',
  'brief_ready',
  'outline_approved',
  'generating',
  'completed',
]);

export function makePrefixedId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
}

export async function syncLinkedCalendarItemsForArticle(params: {
  idToken: string;
  ownerUid: string;
  article: SeoArticle;
  action: 'upsert' | 'unlink';
  targetCalendarItemId?: string | null;
  forceStatusSync?: boolean;
  deps: Pick<
    SyncStoreDeps,
    'fsQueryByOwnerPaginated' | 'fsGetDocWithMeta' | 'fsUpdateDoc'
  >;
}): Promise<{ syncedItems: ContentCalendarItem[]; errors: string[] }> {
  const { idToken, ownerUid, article, action, targetCalendarItemId, forceStatusSync, deps } = params;
  const syncedItems: ContentCalendarItem[] = [];
  const errors: string[] = [];

  try {
    const ownedCalendarItems = await deps.fsQueryByOwnerPaginated<ContentCalendarItem>(
      idToken,
      'contentCalendarItems',
      ownerUid,
      { pageSize: 200, maxPages: 3 }
    );

    const matchingIds = new Set<string>();
    for (const item of ownedCalendarItems) {
      if (item.ownerId !== ownerUid) continue;
      if (item.linkedArticleId === article.id) {
        matchingIds.add(item.id);
      } else if (
        action === 'upsert' &&
        targetCalendarItemId &&
        item.id === targetCalendarItemId &&
        (!item.linkedArticleId || item.linkedArticleId === article.id)
      ) {
        matchingIds.add(item.id);
      }
    }

    if (action === 'upsert' && targetCalendarItemId && !matchingIds.has(targetCalendarItemId)) {
      // Check directly in case pagination/filter missed newly created calendar item
      const directMeta = await deps
        .fsGetDocWithMeta<ContentCalendarItem>(idToken, 'contentCalendarItems', targetCalendarItemId)
        .catch(() => null);
      if (
        directMeta &&
        directMeta.data.ownerId === ownerUid &&
        (!directMeta.data.linkedArticleId || directMeta.data.linkedArticleId === article.id)
      ) {
        matchingIds.add(targetCalendarItemId);
      }
    }

    for (const calId of matchingIds) {
      try {
        const freshMeta = await deps.fsGetDocWithMeta<ContentCalendarItem>(
          idToken,
          'contentCalendarItems',
          calId
        );
        if (!freshMeta || freshMeta.data.ownerId !== ownerUid) continue;
        const current = freshMeta.data;
        const nextRevision =
          (typeof current.revision === 'number' && Number.isFinite(current.revision)
            ? current.revision
            : 1) + 1;

        const patchFields: Record<string, unknown> = {
          revision: nextRevision,
        };

        if (action === 'unlink') {
          if (current.linkedArticleId !== article.id) continue;
          patchFields.linkedArticleId = null;
          patchFields.linkedArticleTitle = '';
          patchFields.linkedArticleStatus = null;
          patchFields.linkedArticleSeoScore = null;
          patchFields.linkedArticleWordCount = null;
        } else {
          const articleStatus: ArticleStatus = VALID_ARTICLE_STATUSES.has(article.status)
            ? article.status
            : 'draft';
          const seoScore =
            typeof article.seoAnalysis?.overallScore === 'number' &&
            Number.isFinite(article.seoAnalysis.overallScore)
              ? Math.max(0, Math.min(100, Math.round(article.seoAnalysis.overallScore)))
              : null;
          const wordCount =
            typeof article.wordCount === 'number' && Number.isFinite(article.wordCount)
              ? Math.max(0, Math.min(50000, Math.round(article.wordCount)))
              : 0;

          const editorialStatus = resolveArticleEditorialStatus(article);
          const derivedStatus = mapEditorialStatusToCalendarStatus(editorialStatus, article);

          const hasExplicitWorkflowState = Boolean(
            article.editorialStatus && article.editorialStatus !== 'Draft'
          );
          const canAdvanceCalendarStatus =
            Boolean(forceStatusSync) ||
            hasExplicitWorkflowState ||
            current.status === 'Planned' ||
            current.status === 'In Progress' ||
            current.status === 'Draft Ready';

          patchFields.linkedArticleId = article.id;
          patchFields.linkedArticleTitle = sanitizeCalendarSingleLine(
            article.title || article.primaryKeyword || 'Untitled Article',
            300
          );
          patchFields.linkedArticleStatus = articleStatus;
          patchFields.linkedArticleSeoScore = seoScore;
          patchFields.linkedArticleWordCount = wordCount;

          if (canAdvanceCalendarStatus && editorialStatus !== 'Archived') {
            patchFields.status = derivedStatus;
          }
          if (
            editorialStatus === 'Scheduled' &&
            article.publishingPlan?.plannedDate &&
            /^\d{4}-\d{2}-\d{2}$/.test(article.publishingPlan.plannedDate)
          ) {
            patchFields.plannedDate = article.publishingPlan.plannedDate;
          }
        }

        const expectedUpdateTime =
          freshMeta.updateTime && isValidFirestoreTimestamp(freshMeta.updateTime)
            ? freshMeta.updateTime
            : undefined;

        await deps.fsUpdateDoc(idToken, 'contentCalendarItems', calId, patchFields, {
          setUpdatedAt: true,
          ...(expectedUpdateTime ? { expectedUpdateTime } : {}),
        });

        const updatedMeta = await deps
          .fsGetDocWithMeta<ContentCalendarItem>(idToken, 'contentCalendarItems', calId)
          .catch(() => null);
        if (updatedMeta) {
          syncedItems.push({ ...updatedMeta.data, id: calId, updateTime: updatedMeta.updateTime });
        }
      } catch (itemErr) {
        errors.push(
          `Calendar sync failed for ${calId}: ${
            itemErr instanceof Error ? itemErr.message : String(itemErr)
          }`
        );
      }
    }
  } catch (err) {
    errors.push(
      `Calendar sync query failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return { syncedItems, errors };
}

export async function recordEditorialComment(params: {
  idToken: string;
  ownerUid: string;
  actorEmail: string;
  articleId: string;
  kind: EditorialCommentKind;
  body: string;
  resultingStatus: EditorialWorkflowStatus;
  createDocFn: typeof fsCreateDoc;
  getDocWithMetaFn: typeof fsGetDocWithMeta;
}): Promise<EditorialComment | null> {
  const cleanBody = sanitizeCalendarSingleLine(params.body, 2000);
  if (!cleanBody) return null;

  const commentId = makePrefixedId('cmt');
  const fields = {
    ownerId: params.ownerUid,
    articleId: params.articleId,
    authorUid: params.ownerUid,
    authorEmail: sanitizeCalendarSingleLine(params.actorEmail, 254),
    kind: params.kind,
    body: cleanBody,
    resultingStatus: params.resultingStatus,
  };

  await params.createDocFn(params.idToken, 'editorialComments', commentId, fields, ['createdAt']);
  const created = await params
    .getDocWithMetaFn<EditorialComment>(params.idToken, 'editorialComments', commentId)
    .catch(() => null);
  return created ? { ...created.data, id: commentId } : ({ id: commentId, ...fields } as EditorialComment);
}

export async function maybeCaptureArticleRevisionSnapshot(params: {
  idToken: string;
  ownerUid: string;
  actorEmail: string;
  previousArticle?: SeoArticle | null;
  article: SeoArticle;
  explicitCheckpoint?: boolean;
  workflowTransition?: boolean;
  forceChangeType?: ArticleRevisionChangeType;
  forceSummary?: string;
  restoredFromRevisionId?: string | null;
  deps: Pick<SyncStoreDeps, 'fsQueryByOwnerPaginated' | 'fsCreateDoc' | 'fsGetDocWithMeta'>;
}): Promise<ArticleRevisionSnapshot | null> {
  const {
    idToken,
    ownerUid,
    actorEmail,
    previousArticle,
    article,
    explicitCheckpoint,
    workflowTransition,
    forceChangeType,
    forceSummary,
    restoredFromRevisionId = null,
    deps,
  } = params;

  try {
    const existingRevisions = await deps.fsQueryByOwnerPaginated<ArticleRevisionSnapshot>(
      idToken,
      'articleRevisions',
      ownerUid,
      { pageSize: 100, maxPages: 3 }
    );
    const forArticle = existingRevisions
      .filter((r) => r.ownerId === ownerUid && r.articleId === article.id)
      .sort((a, b) => (b.revisionNumber || 0) - (a.revisionNumber || 0));

    const lastRevision = forArticle[0] || null;
    const nextRevisionNumber = (lastRevision?.revisionNumber || article.latestRevisionNumber || 0) + 1;

    let shouldCreate = false;
    let changeType: ArticleRevisionChangeType = 'significant_edit';
    let summary = '';

    if (forceChangeType) {
      shouldCreate = true;
      changeType = forceChangeType;
      summary = forceSummary || 'Editorial revision recorded.';
    } else {
      const decision = shouldCreateRevisionSnapshot({
        previousArticle,
        nextArticle: article,
        lastRevision,
        explicitCheckpoint,
        workflowTransition,
      });
      shouldCreate = decision.create;
      changeType = decision.changeType;
      summary = forceSummary || decision.summary;
    }

    if (!shouldCreate) return null;

    const revId = makePrefixedId('rev');
    const editorialStatus = resolveArticleEditorialStatus(article);
    const contentHash = computeBodyAndSeoHash(article);
    const payload: Record<string, unknown> = {
      ownerId: ownerUid,
      articleId: article.id,
      websiteId: article.websiteId ?? null,
      revisionNumber: nextRevisionNumber,
      articleRevision: Math.max(1, Math.round(article.revision || 1)),
      changeType,
      changeSummary: sanitizeCalendarSingleLine(summary, 300) || 'Revision saved',
      contentHash,
      actorUid: ownerUid,
      actorEmail: sanitizeCalendarSingleLine(actorEmail, 254),
      editorialStatus,
      title: sanitizeCalendarSingleLine(article.title || 'Untitled Article', 300),
      primaryKeyword: sanitizeCalendarSingleLine(article.primaryKeyword || 'keyword', 200),
      secondaryKeywords: Array.isArray(article.secondaryKeywords)
        ? article.secondaryKeywords.slice(0, 15)
        : [],
      content: String(article.content || '').slice(0, 200_000),
      seoMetadata: {
        seoTitle: String(article.seoMetadata?.seoTitle || '').slice(0, 300),
        metaDescription: String(article.seoMetadata?.metaDescription || '').slice(0, 600),
        slug: String(article.seoMetadata?.slug || '').slice(0, 300),
        focusKeyword: String(article.seoMetadata?.focusKeyword || '').slice(0, 200),
        suggestedExcerpt: String(article.seoMetadata?.suggestedExcerpt || '').slice(0, 600),
        relatedKeywords: Array.isArray(article.seoMetadata?.relatedKeywords)
          ? article.seoMetadata.relatedKeywords.slice(0, 15)
          : [],
        faqs: Array.isArray(article.seoMetadata?.faqs) ? article.seoMetadata.faqs.slice(0, 10) : [],
      },
      wordCount: Math.max(0, Math.min(50000, Math.round(article.wordCount || 0))),
      seoScore: Math.max(0, Math.min(100, Math.round(article.seoAnalysis?.overallScore || 0))),
      restoredFromRevisionId: restoredFromRevisionId || null,
    };

    await deps.fsCreateDoc(idToken, 'articleRevisions', revId, payload, ['createdAt']);
    const meta = await deps
      .fsGetDocWithMeta<ArticleRevisionSnapshot>(idToken, 'articleRevisions', revId)
      .catch(() => null);

    return meta
      ? { ...meta.data, id: revId }
      : ({ id: revId, ...payload } as unknown as ArticleRevisionSnapshot);
  } catch {
    // Do not block primary article save if revision log permission rules aren't deployed yet
    return null;
  }
}

export function applyApprovalInvalidationIfMaterialChange(params: {
  previousArticle: SeoArticle;
  nextFields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'>;
}): {
  fields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'>;
  invalidated: boolean;
  reason?: string;
} {
  const prevStatus = resolveArticleEditorialStatus(params.previousArticle);
  const approvedHash = params.previousArticle.editorialReview?.approvedContentHash;
  const nextHash = computeMaterialContentHash({
    title: params.nextFields.title,
    primaryKeyword: params.nextFields.primaryKeyword,
    secondaryKeywords: params.nextFields.secondaryKeywords,
    content: params.nextFields.content,
    seoMetadata: params.nextFields.seoMetadata,
    publishingPlan: params.nextFields.publishingPlan,
  });

  const nextFields: Omit<SeoArticle, 'id' | 'createdAt' | 'updatedAt' | 'updateTime'> = {
    ...params.nextFields,
    lastContentHash: nextHash,
  };

  if (
    (prevStatus === 'Approved' || prevStatus === 'Scheduled' || prevStatus === 'Published') &&
    approvedHash &&
    nextHash !== approvedHash
  ) {
    const reason =
      'Material article content, SEO metadata, or publishing details changed after editorial approval.';
    const nowIso = new Date().toISOString();
    nextFields.editorialStatus = 'In Progress';
    nextFields.editorialReview = {
      ...(params.nextFields.editorialReview || {}),
      approvalInvalidatedAt: nowIso,
      approvalInvalidatedReason: reason,
    };
    return { fields: nextFields, invalidated: true, reason };
  }

  return { fields: nextFields, invalidated: false };
}

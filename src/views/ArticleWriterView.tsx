import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArticleDashboard } from '../components/article-writer/ArticleDashboard';
import { ArticleEditorWorkspace } from '../components/article-writer/ArticleEditorWorkspace';
import { ArticleExportModal } from '../components/article-writer/ArticleExportModal';
import { ArticleWizard, WizardStep } from '../components/article-writer/ArticleWizard';
import { ErrorBanner } from '../components/ui/DataState';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { isFirestorePermissionDeniedError } from '../hooks/useArticleWriterData';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import { createEmptyArticleRecord, validateAndNormalizeArticleConfig } from '../lib/articleWriter';
import {
  ArticleInternalLinkCandidate,
  ContentCalendarItem,
  KeywordProject,
  SeoArticle,
  SiteCrawl,
  TrackedKeyword,
  Website,
  WpEntity,
} from '../types';

export interface ArticleWriterPrefill {
  keyword: string;
  topic?: string;
  websiteId?: string | null;
  secondaryKeywords?: string[];
  contentType?: SeoArticle['configuration']['articleType'];
  targetWordCount?: number;
  language?: string;
  country?: string;
  searchIntent?: SeoArticle['configuration']['searchIntent'];
  calendarItemId?: string;
  existingArticleId?: string;
}

interface ArticleWriterViewProps {
  websites: Website[];
  articles: SeoArticle[];
  keywordProjects: KeywordProject[];
  trackedKeywords: TrackedKeyword[];
  wpEntities: WpEntity[];
  siteCrawls: SiteCrawl[];
  selectedWebsiteId: string;
  loading?: boolean;
  error?: string | null;
  permissionDenied?: boolean;
  onRetryLoad?: () => void;
  onArticleSynced?: (
    article: SeoArticle,
    calendarItemId?: string,
    syncedCalendarItems?: ContentCalendarItem[]
  ) => void;
  onArticleDeleted?: (
    articleId: string,
    syncedCalendarItems?: ContentCalendarItem[]
  ) => void;
  prefill?: ArticleWriterPrefill | null;
  onClearPrefill?: () => void;
  onOpenInternalLinking?: (params: { websiteId?: string; keyword?: string }) => void;
}

type ViewMode = 'dashboard' | 'wizard' | 'editor';

function getTimeMs(val: unknown): number {
  if (!val) return 0;
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'string') return Date.parse(val) || 0;
  return 0;
}

function deriveInitialWizardStep(article: SeoArticle): WizardStep {
  if (article.outline?.approved) return 4;
  if (article.outline) return 3;
  if (article.brief) return 2;
  return 1;
}

export function ArticleWriterView({
  websites,
  articles,
  keywordProjects,
  trackedKeywords,
  wpEntities,
  siteCrawls,
  selectedWebsiteId,
  loading = false,
  error = null,
  permissionDenied = false,
  onRetryLoad,
  onArticleSynced,
  onArticleDeleted,
  prefill = null,
  onClearPrefill,
  onOpenInternalLinking,
}: ArticleWriterViewProps) {
  const { user } = useAuth();
  const { toast } = useToast();

  const [mode, setMode] = useState<ViewMode>('dashboard');
  const [activeArticle, setActiveArticle] = useState<SeoArticle | null>(null);
  const [wizardInitialStep, setWizardInitialStep] = useState<WizardStep>(1);
  const [exportArticle, setExportArticle] = useState<SeoArticle | null>(null);
  const [busyArticleId, setBusyArticleId] = useState<string | null>(null);
  const [conflictState, setConflictState] = useState<{ message: string } | null>(null);
  const [serverCatalog, setServerCatalog] = useState<ArticleInternalLinkCandidate[]>([]);
  const [writePermissionError, setWritePermissionError] = useState<string | null>(null);
  const calendarLinkMapRef = useRef<Map<string, string>>(new Map());
  const persistedIdsRef = useRef<Set<string>>(new Set());
  const inFlightPersistRef = useRef<Map<string, Promise<SeoArticle | null>>>(new Map());

  const effectiveError = writePermissionError || error || null;
  const isPermissionDenied = Boolean(permissionDenied || writePermissionError);

  // Sort articles by latest updatedAt then createdAt descending
  const sortedArticles = useMemo(
    () =>
      [...articles].sort(
        (a, b) =>
          getTimeMs(b.updatedAt || b.createdAt) - getTimeMs(a.updatedAt || a.createdAt)
      ),
    [articles]
  );

  // Local fallback catalog built from verified workspace wpEntities and siteCrawls
  const localCatalogCandidates = useMemo(() => {
    const targetSiteId = activeArticle?.configuration?.websiteId;
    if (!targetSiteId) return [];
    const seen = new Set<string>();
    const list: ArticleInternalLinkCandidate[] = [];

    for (const ent of wpEntities) {
      if (ent.websiteId !== targetSiteId || !ent.url || !ent.title || seen.has(ent.url)) continue;
      seen.add(ent.url);
      list.push({
        title: ent.title,
        url: ent.url,
        entityType: ent.entityType || 'page',
        focusKeyword: ent.focusKeyword,
      });
    }
    for (const crawl of siteCrawls) {
      if (crawl.websiteId !== targetSiteId || !Array.isArray(crawl.pages)) continue;
      for (const page of crawl.pages) {
        if (!page.url || seen.has(page.url)) continue;
        seen.add(page.url);
        list.push({
          title: page.title || page.h1 || page.url,
          url: page.url,
          entityType: page.pageType || 'page',
        });
      }
    }
    return list.slice(0, 60);
  }, [activeArticle?.configuration?.websiteId, wpEntities, siteCrawls]);

  const effectiveCatalog = serverCatalog.length > 0 ? serverCatalog : localCatalogCandidates;

  // Fetch verified catalog from server when websiteId changes on active article
  useEffect(() => {
    const siteId = activeArticle?.configuration?.websiteId;
    if (!siteId || mode === 'dashboard') {
      setServerCatalog([]);
      return;
    }
    let cancelled = false;
    apiFetch<{ items: ArticleInternalLinkCandidate[] }>(
      `/api/articles/catalog?websiteId=${encodeURIComponent(siteId)}`
    )
      .then((res) => {
        if (!cancelled) setServerCatalog(res.items || []);
      })
      .catch(() => {
        if (!cancelled) setServerCatalog([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeArticle?.configuration?.websiteId, mode]);

  const handleStartNewArticle = useCallback(
    (seed?: ArticleWriterPrefill | null) => {
      const uid = user?.uid || '';
      const defaultWebsiteId =
        seed?.websiteId !== undefined
          ? seed.websiteId
          : selectedWebsiteId !== 'all'
          ? selectedWebsiteId
          : null;
      const cfg = validateAndNormalizeArticleConfig({
        websiteId: defaultWebsiteId,
        primaryKeyword: seed?.keyword || '',
        topic: seed?.topic || seed?.keyword || '',
        secondaryKeywords: seed?.secondaryKeywords || [],
        targetAudience: 'Readers looking for practical, accurate answers',
        country: seed?.country || 'US',
        language: seed?.language || 'en',
        searchIntent: seed?.searchIntent || 'informational',
        tone: 'professional',
        articleType: seed?.contentType || 'blog_post',
        targetWordCount: seed?.targetWordCount || 1500,
      }).normalized;

      const draftId = `art_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      if (seed?.calendarItemId) {
        calendarLinkMapRef.current.set(draftId, seed.calendarItemId);
      }
      const fresh: SeoArticle = {
        ...createEmptyArticleRecord({
          id: draftId,
          ownerId: uid,
          configuration: cfg,
          title: seed?.topic || seed?.keyword || 'Untitled SEO Article',
        }),
        idempotencyKey: seed?.calendarItemId ? `cal_${seed.calendarItemId}` : `draft_${draftId}`,
        sourceCalendarItemId: seed?.calendarItemId ?? null,
        editorialStatus: 'Draft',
      };
      setActiveArticle(fresh);
      setConflictState(null);
      setWizardInitialStep(1);
      setMode('wizard');
    },
    [user?.uid, selectedWebsiteId]
  );

  const handleOpenArticle = useCallback(async (article: SeoArticle, targetMode: 'wizard' | 'editor') => {
    setConflictState(null);
    setActiveArticle(article);
    setWizardInitialStep(deriveInitialWizardStep(article));
    setMode(targetMode);
    if (article.createdAt || article.updateTime) {
      persistedIdsRef.current.add(article.id);
    }

    // Fetch fresh revision & updateTime metadata from backend for concurrency safety
    try {
      const fresh = await apiFetch<{ article: SeoArticle }>(
        `/api/articles/${encodeURIComponent(article.id)}`
      );
      if (fresh.article) {
        persistedIdsRef.current.add(fresh.article.id);
        setWritePermissionError(null);
        setActiveArticle(fresh.article);
      }
    } catch (err) {
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        const msg = err instanceof Error ? err.message : 'Permission denied.';
        setWritePermissionError(
          `Article Writer persistence is currently unavailable (${msg}). Saving or reloading from Firestore requires deployed article security rules.`
        );
      }
      // Non-blocking for transient network issues: local listener copy remains active
    }
  }, []);

  // Consume optional prefill sent from Keyword Research / Content Calendar
  useEffect(() => {
    if (!prefill) return;
    if (prefill.existingArticleId) {
      const targetId = prefill.existingArticleId;
      const calId = prefill.calendarItemId;
      if (calId) {
        calendarLinkMapRef.current.set(targetId, calId);
      }
      onClearPrefill?.();
      const localMatch = articles.find((a) => a.id === targetId);
      if (localMatch) {
        void handleOpenArticle(localMatch, localMatch.content ? 'editor' : 'wizard');
        return;
      }
      let cancelled = false;
      apiFetch<{ article: SeoArticle }>(`/api/articles/${encodeURIComponent(targetId)}`)
        .then((resp) => {
          if (cancelled) return;
          if (resp.article) {
            void handleOpenArticle(resp.article, resp.article.content ? 'editor' : 'wizard');
          } else if (prefill.keyword) {
            handleStartNewArticle(prefill);
          }
        })
        .catch(() => {
          if (!cancelled && prefill.keyword) {
            handleStartNewArticle(prefill);
          }
        });
      return () => {
        cancelled = true;
      };
    }

    if (prefill.keyword) {
      handleStartNewArticle(prefill);
      onClearPrefill?.();
    }
  }, [prefill, articles, handleStartNewArticle, handleOpenArticle, onClearPrefill]);

  const handlePersistArticle = useCallback(
    async (
      nextArticle: SeoArticle,
      options?: { silent?: boolean }
    ): Promise<SeoArticle | null> => {
      const existingInFlight = inFlightPersistRef.current.get(nextArticle.id);
      if (existingInFlight) {
        return existingInFlight;
      }

      const run = (async () => {
        try {
          const isExisting = Boolean(
            nextArticle.createdAt ||
              nextArticle.updateTime ||
              persistedIdsRef.current.has(nextArticle.id)
          );
          const linkedCalForPost =
            nextArticle.sourceCalendarItemId ??
            calendarLinkMapRef.current.get(nextArticle.id) ??
            null;
          const resp = isExisting
            ? await apiFetch<{
                article: SeoArticle;
                approvalInvalidated?: boolean;
                approvalInvalidatedReason?: string;
                syncedCalendarItems?: ContentCalendarItem[];
              }>(`/api/articles/${encodeURIComponent(nextArticle.id)}`, {
                method: 'PUT',
                body: JSON.stringify({
                  ...nextArticle,
                  expectedRevision: nextArticle.revision,
                  expectedUpdateTime: nextArticle.updateTime,
                }),
              })
            : await apiFetch<{
                article: SeoArticle;
                deduplicated?: boolean;
                syncedCalendarItems?: ContentCalendarItem[];
              }>('/api/articles', {
                method: 'POST',
                body: JSON.stringify({
                  ...nextArticle,
                  idempotencyKey:
                    nextArticle.idempotencyKey ||
                    (linkedCalForPost ? `cal_${linkedCalForPost}` : `draft_${nextArticle.id}`),
                  sourceCalendarItemId: linkedCalForPost,
                }),
              });

          if (resp.article) {
            persistedIdsRef.current.add(resp.article.id);
            if (resp.article.id !== nextArticle.id && linkedCalForPost) {
              calendarLinkMapRef.current.set(resp.article.id, linkedCalForPost);
            }
            setWritePermissionError(null);
            setActiveArticle(resp.article);
            setConflictState(null);
            const linkedCalendarId =
              resp.article.sourceCalendarItemId ||
              calendarLinkMapRef.current.get(resp.article.id);
            onArticleSynced?.(
              resp.article,
              linkedCalendarId || undefined,
              resp.syncedCalendarItems
            );
            if ('approvalInvalidated' in resp && resp.approvalInvalidated) {
              toast({
                title: 'Editorial approval reset',
                description:
                  resp.approvalInvalidatedReason ||
                  'Material article edits reset approval to In Progress.',
                variant: 'info',
              });
            } else if (!options?.silent) {
              toast({ title: 'Article saved', variant: 'success' });
            }
            return resp.article;
          }
          return null;
        } catch (err) {
          if (err instanceof ApiRequestError && err.status === 409 && err.code === 'ARTICLE_CONFLICT') {
            setConflictState({ message: err.message });
            toast({
              title: 'Save conflict detected',
              description: 'Reload the latest saved revision before saving again.',
              variant: 'error',
            });
            return null;
          }
          const msg = err instanceof Error ? err.message : 'Unable to save article.';
          if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
            setWritePermissionError(
              `Article Writer save failed due to Firestore permissions (${msg}). Your changes were not saved to Firestore; other RankPilot SEO modules remain unaffected.`
            );
          }
          toast({ title: 'Save failed', description: msg, variant: 'error' });
          return null;
        } finally {
          inFlightPersistRef.current.delete(nextArticle.id);
        }
      })();

      inFlightPersistRef.current.set(nextArticle.id, run);
      return run;
    },
    [toast, onArticleSynced]
  );

  const handleReloadLatest = async () => {
    if (!activeArticle) return;
    try {
      const resp = await apiFetch<{ article: SeoArticle }>(
        `/api/articles/${encodeURIComponent(activeArticle.id)}`
      );
      if (resp.article) {
        setWritePermissionError(null);
        setActiveArticle(resp.article);
        onArticleSynced?.(resp.article);
        setConflictState(null);
        toast({ title: 'Loaded latest saved revision', variant: 'success' });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not fetch latest article revision.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWritePermissionError(
          `Article Writer persistence is unavailable (${msg}). Could not reload latest revision.`
        );
      }
      toast({
        title: 'Reload failed',
        description: msg,
        variant: 'error',
      });
    }
  };

  const handleDuplicateArticle = async (article: SeoArticle) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ article: SeoArticle }>(
        `/api/articles/${encodeURIComponent(article.id)}/duplicate`,
        { method: 'POST' }
      );
      if (resp.article) {
        setWritePermissionError(null);
        onArticleSynced?.(resp.article);
      }
      toast({
        title: 'Article duplicated',
        description: resp.article?.title || 'Copy created in drafts.',
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not duplicate article.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWritePermissionError(
          `Article duplication failed due to Firestore permissions (${msg}). No copy was saved.`
        );
      }
      toast({
        title: 'Duplicate failed',
        description: msg,
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleDeleteArticle = async (article: SeoArticle) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ syncedCalendarItems?: ContentCalendarItem[] }>(
        `/api/articles/${encodeURIComponent(article.id)}`,
        {
          method: 'DELETE',
        }
      );
      setWritePermissionError(null);
      onArticleDeleted?.(article.id, resp?.syncedCalendarItems);
      if (activeArticle?.id === article.id) {
        setActiveArticle(null);
        setMode('dashboard');
      }
      toast({ title: 'Article deleted', variant: 'info' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not delete article.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWritePermissionError(
          `Article deletion failed due to Firestore permissions (${msg}).`
        );
      }
      toast({
        title: 'Delete failed',
        description: msg,
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  return (
    <div className="space-y-6">
      {mode === 'dashboard' && (
        <ArticleDashboard
          articles={sortedArticles}
          websites={websites}
          selectedWebsiteId={selectedWebsiteId}
          loading={loading}
          error={effectiveError}
          permissionDenied={isPermissionDenied}
          busyArticleId={busyArticleId}
          onRetry={onRetryLoad}
          onCreateNew={() => handleStartNewArticle(null)}
          onOpenArticle={handleOpenArticle}
          onDuplicateArticle={handleDuplicateArticle}
          onDeleteArticle={handleDeleteArticle}
          onExportArticle={(art) => setExportArticle(art)}
        />
      )}

      {mode !== 'dashboard' && effectiveError && <ErrorBanner message={effectiveError} />}

      {mode === 'wizard' && activeArticle && (
        <ArticleWizard
          article={activeArticle}
          websites={websites}
          keywordProjects={keywordProjects}
          trackedKeywords={trackedKeywords}
          catalogCandidates={effectiveCatalog}
          initialStep={wizardInitialStep}
          onUpdateLocalArticle={setActiveArticle}
          onPersistArticle={handlePersistArticle}
          onOpenEditor={(art) => {
            setActiveArticle(art);
            setMode('editor');
          }}
          onBackToDashboard={() => {
            setConflictState(null);
            setMode('dashboard');
          }}
        />
      )}

      {mode === 'editor' && activeArticle && (
        <ArticleEditorWorkspace
          article={activeArticle}
          websites={websites}
          catalogCandidates={effectiveCatalog}
          conflictState={conflictState}
          persistenceUnavailable={isPermissionDenied}
          onUpdateLocalArticle={setActiveArticle}
          onPersistArticle={handlePersistArticle}
          onReloadLatest={handleReloadLatest}
          onOpenWizard={() => {
            setWizardInitialStep(deriveInitialWizardStep(activeArticle));
            setMode('wizard');
          }}
          onOpenExport={() => setExportArticle(activeArticle)}
          onOpenInternalLinking={
            onOpenInternalLinking
              ? () =>
                  onOpenInternalLinking({
                    websiteId: activeArticle.websiteId || undefined,
                    keyword: activeArticle.primaryKeyword,
                  })
              : undefined
          }
          onBackToDashboard={() => {
            setConflictState(null);
            setMode('dashboard');
          }}
        />
      )}

      {exportArticle && (
        <ArticleExportModal article={exportArticle} onClose={() => setExportArticle(null)} />
      )}
    </div>
  );
}

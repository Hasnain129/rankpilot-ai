import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CalendarClock,
  ClipboardCheck,
  Copy,
  Download,
  FileEdit,
  Globe,
  History,
  LayoutGrid,
  Link2,
  List,
  PackageCheck,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { ArticleExportModal } from '../components/article-writer/ArticleExportModal';
import { EditorialReviewDrawer } from '../components/content-management/EditorialReviewDrawer';
import { PublishingPlannerTab } from '../components/content-management/PublishingPlannerTab';
import { RevisionHistoryModal } from '../components/content-management/RevisionHistoryModal';
import { WordPressPrepModal } from '../components/content-management/WordPressPrepModal';
import { EmptyState, ErrorBanner, TableSkeleton } from '../components/ui/DataState';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { isFirestorePermissionDeniedError } from '../hooks/useArticleWriterData';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import { ARTICLE_TYPE_OPTIONS, getArticleTypeLabel } from '../lib/articleWriter';
import {
  getEditorialBadgeClass,
  getEditorialStatusMeta,
  EDITORIAL_WORKFLOW_STATUSES,
  formatScheduledWindow,
  isScheduledSlotOverdue,
  resolveArticleEditorialStatus,
} from '../lib/contentManagement';
import type {
  ArticleRevisionSnapshot,
  CalendarPriority,
  ContentCalendarItem,
  EditorialComment,
  EditorialWorkflowStatus,
  PublishingReadinessResult,
  SeoArticle,
  Website,
  WordPressPublishingPackage,
  WpConnection,
  WpEntity,
} from '../types';

interface ContentManagementViewProps {
  websites: Website[];
  articles: SeoArticle[];
  calendarItems: ContentCalendarItem[];
  wpConnections: WpConnection[];
  wpEntities: WpEntity[];
  selectedWebsiteId: string;
  loading?: boolean;
  error?: string | null;
  permissionDenied?: boolean;
  onRetryLoad?: () => void;
  onArticleSynced?: (
    article: SeoArticle,
    syncedCalendarItems?: ContentCalendarItem[]
  ) => void;
  onArticleDeleted?: (
    articleId: string,
    syncedCalendarItems?: ContentCalendarItem[]
  ) => void;
  onOpenInWriter: (article: SeoArticle) => void;
  onNavigateToCalendar?: () => void;
  onOpenInternalLinking?: (params: { websiteId?: string; keyword?: string }) => void;
}

type MainTab = 'inventory' | 'planner';
type ViewLayout = 'table' | 'cards';
type DateFilter = 'all' | 'scheduled_upcoming' | 'overdue' | 'updated_7d';
type SortOption =
  | 'updated_desc'
  | 'updated_asc'
  | 'title_asc'
  | 'seo_desc'
  | 'words_desc'
  | 'scheduled_asc';

interface ActiveDetailsState {
  articleId: string;
  revisions: ArticleRevisionSnapshot[];
  comments: EditorialComment[];
  readiness: PublishingReadinessResult | null;
  wpPackage: WordPressPublishingPackage | null;
  wpLivePublishingEnabled: boolean;
}

function getTimestampMs(val: unknown): number {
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

const PAGE_SIZE = 10;

export function ContentManagementView({
  websites,
  articles,
  calendarItems,
  wpConnections,
  wpEntities,
  selectedWebsiteId,
  loading = false,
  error = null,
  permissionDenied = false,
  onRetryLoad,
  onArticleSynced,
  onArticleDeleted,
  onOpenInWriter,
  onNavigateToCalendar,
  onOpenInternalLinking,
}: ContentManagementViewProps) {
  const { user } = useAuth();
  const { toast } = useToast();

  const [activeTab, setActiveTab] = useState<MainTab>('inventory');
  const [viewLayout, setViewLayout] = useState<ViewLayout>('table');
  const [searchQuery, setSearchQuery] = useState('');
  const [websiteFilter, setWebsiteFilter] = useState<string>(
    selectedWebsiteId !== 'all' ? selectedWebsiteId : 'all'
  );
  const [contentTypeFilter, setContentTypeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<DateFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('updated_desc');
  const [page, setPage] = useState(1);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkConfirmDelete, setBulkConfirmDelete] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const [busyArticleId, setBusyArticleId] = useState<string | null>(null);
  const [writePermissionError, setWritePermissionError] = useState<string | null>(null);
  const [wpLiveEnabled, setWpLiveEnabled] = useState(false);

  const [reviewArticleId, setReviewArticleId] = useState<string | null>(null);
  const [revisionsArticleId, setRevisionsArticleId] = useState<string | null>(null);
  const [wpPrepArticleId, setWpPrepArticleId] = useState<string | null>(null);
  const [exportArticle, setExportArticle] = useState<SeoArticle | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SeoArticle | null>(null);

  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsByArticleId, setDetailsByArticleId] = useState<
    Record<string, ActiveDetailsState>
  >({});

  useEffect(() => {
    setWebsiteFilter(selectedWebsiteId !== 'all' ? selectedWebsiteId : 'all');
  }, [selectedWebsiteId]);

  const effectiveError = writePermissionError || error || null;
  const isPermissionDenied = Boolean(permissionDenied || writePermissionError);

  const websiteMap = useMemo(() => {
    const map = new Map<string, Website>();
    for (const w of websites) map.set(w.id, w);
    return map;
  }, [websites]);

  const wpCategories = useMemo(
    () => wpEntities.filter((e) => e.entityType === 'category'),
    [wpEntities]
  );

  const calendarByArticleId = useMemo(() => {
    const map = new Map<string, ContentCalendarItem[]>();
    for (const item of calendarItems) {
      if (!item.linkedArticleId) continue;
      const arr = map.get(item.linkedArticleId) || [];
      arr.push(item);
      map.set(item.linkedArticleId, arr);
    }
    return map;
  }, [calendarItems]);

  const getArticlePriority = useCallback(
    (art: SeoArticle): CalendarPriority | 'Unlinked' => {
      const linked = calendarByArticleId.get(art.id);
      if (!linked || linked.length === 0) return 'Unlinked';
      const rank: Record<CalendarPriority, number> = {
        Urgent: 4,
        High: 3,
        Medium: 2,
        Low: 1,
      };
      return [...linked].sort((a, b) => rank[b.priority] - rank[a.priority])[0].priority;
    },
    [calendarByArticleId]
  );

  // Scoped base inventory (respects website filter before computing aggregate stats)
  const websiteScopedArticles = useMemo(() => {
    if (websiteFilter === 'all') return articles;
    return articles.filter((a) => {
      const targetSite = a.publishingPlan?.targetWebsiteId ?? a.websiteId ?? null;
      return targetSite === websiteFilter || a.websiteId === websiteFilter;
    });
  }, [articles, websiteFilter]);

  const stats = useMemo(() => {
    let reviewCount = 0;
    let approvedOrScheduled = 0;
    let publishedCount = 0;
    let overdueCount = 0;
    let scoreSum = 0;
    let scoredCount = 0;

    for (const art of websiteScopedArticles) {
      const st = resolveArticleEditorialStatus(art);
      if (st === 'Ready for Review' || st === 'Changes Requested') reviewCount += 1;
      if (st === 'Approved' || st === 'Scheduled') approvedOrScheduled += 1;
      if (st === 'Published') publishedCount += 1;
      if (isScheduledSlotOverdue(art.publishingPlan, st)) overdueCount += 1;
      if (typeof art.seoAnalysis?.overallScore === 'number') {
        scoreSum += art.seoAnalysis.overallScore;
        scoredCount += 1;
      }
    }

    return {
      total: websiteScopedArticles.length,
      reviewCount,
      approvedOrScheduled,
      publishedCount,
      overdueCount,
      avgSeoScore: scoredCount > 0 ? Math.round(scoreSum / scoredCount) : null,
    };
  }, [websiteScopedArticles]);

  const filteredArticles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    const list = websiteScopedArticles.filter((art) => {
      const st = resolveArticleEditorialStatus(art);
      const priority = getArticlePriority(art);

      if (statusFilter !== 'all' && st !== statusFilter) return false;
      if (
        contentTypeFilter !== 'all' &&
        (art.configuration?.articleType || 'blog_post') !== contentTypeFilter
      ) {
        return false;
      }
      if (priorityFilter !== 'all' && priority !== priorityFilter) return false;

      if (dateFilter === 'scheduled_upcoming') {
        if (st !== 'Scheduled' || isScheduledSlotOverdue(art.publishingPlan, st)) return false;
      } else if (dateFilter === 'overdue') {
        if (!isScheduledSlotOverdue(art.publishingPlan, st)) return false;
      } else if (dateFilter === 'updated_7d') {
        const ms = getTimestampMs(art.updatedAt || art.createdAt);
        if (!ms || nowMs - ms > sevenDaysMs) return false;
      }

      if (q) {
        const site = art.websiteId ? websiteMap.get(art.websiteId) : undefined;
        const ownerDisplay =
          art.editorialReview?.decisionByEmail || user?.email || '';
        const haystack = [
          art.title,
          art.primaryKeyword,
          ...(art.secondaryKeywords || []),
          site?.name || '',
          site?.domain || '',
          ownerDisplay,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });

    list.sort((a, b) => {
      switch (sortBy) {
        case 'updated_asc':
          return (
            getTimestampMs(a.updatedAt || a.createdAt) -
            getTimestampMs(b.updatedAt || b.createdAt)
          );
        case 'title_asc':
          return (a.title || '').localeCompare(b.title || '');
        case 'seo_desc':
          return (b.seoAnalysis?.overallScore ?? 0) - (a.seoAnalysis?.overallScore ?? 0);
        case 'words_desc':
          return (b.wordCount ?? 0) - (a.wordCount ?? 0);
        case 'scheduled_asc': {
          const da = `${a.publishingPlan?.plannedDate || '9999-99-99'}T${a.publishingPlan?.plannedTime || '23:59'}`;
          const db = `${b.publishingPlan?.plannedDate || '9999-99-99'}T${b.publishingPlan?.plannedTime || '23:59'}`;
          return da.localeCompare(db);
        }
        case 'updated_desc':
        default:
          return (
            getTimestampMs(b.updatedAt || b.createdAt) -
            getTimestampMs(a.updatedAt || a.createdAt)
          );
      }
    });

    return list;
  }, [
    websiteScopedArticles,
    searchQuery,
    statusFilter,
    contentTypeFilter,
    priorityFilter,
    dateFilter,
    sortBy,
    websiteMap,
    user?.email,
    getArticlePriority,
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredArticles.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedArticles = useMemo(
    () => filteredArticles.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredArticles, safePage]
  );

  useEffect(() => {
    setPage(1);
  }, [searchQuery, websiteFilter, contentTypeFilter, statusFilter, priorityFilter, dateFilter, sortBy]);

  const fetchArticleDetails = useCallback(
    async (articleId: string) => {
      setDetailsLoading(true);
      try {
        const resp = await apiFetch<{
          article: SeoArticle;
          revisions: ArticleRevisionSnapshot[];
          comments: EditorialComment[];
          linkedCalendarItems?: ContentCalendarItem[];
          readiness: PublishingReadinessResult;
          wpPackage: WordPressPublishingPackage;
          wpLivePublishingEnabled: boolean;
        }>(`/api/content-management/articles/${encodeURIComponent(articleId)}/details`);

        if (resp.article) {
          onArticleSynced?.(resp.article, resp.linkedCalendarItems);
        }
        setWpLiveEnabled(Boolean(resp.wpLivePublishingEnabled));
        setDetailsByArticleId((prev) => ({
          ...prev,
          [articleId]: {
            articleId,
            revisions: resp.revisions || [],
            comments: resp.comments || [],
            readiness: resp.readiness || null,
            wpPackage: resp.wpPackage || null,
            wpLivePublishingEnabled: Boolean(resp.wpLivePublishingEnabled),
          },
        }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to load editorial details.';
        if (
          (err instanceof ApiRequestError && err.status === 403) ||
          isFirestorePermissionDeniedError(err)
        ) {
          setWritePermissionError(
            `Content Management persistence is unavailable (${msg}).`
          );
        }
        toast({ title: 'Could not load details', description: msg, variant: 'error' });
      } finally {
        setDetailsLoading(false);
      }
    },
    [onArticleSynced, toast]
  );

  const openReviewFor = (art: SeoArticle) => {
    setReviewArticleId(art.id);
    void fetchArticleDetails(art.id);
  };

  const openRevisionsFor = (art: SeoArticle) => {
    setRevisionsArticleId(art.id);
    void fetchArticleDetails(art.id);
  };

  const openWpPrepFor = (art: SeoArticle) => {
    setWpPrepArticleId(art.id);
    void fetchArticleDetails(art.id);
  };

  const reviewArticle = useMemo(
    () => (reviewArticleId ? articles.find((a) => a.id === reviewArticleId) || null : null),
    [articles, reviewArticleId]
  );
  const revisionsArticle = useMemo(
    () => (revisionsArticleId ? articles.find((a) => a.id === revisionsArticleId) || null : null),
    [articles, revisionsArticleId]
  );
  const wpPrepArticle = useMemo(
    () => (wpPrepArticleId ? articles.find((a) => a.id === wpPrepArticleId) || null : null),
    [articles, wpPrepArticleId]
  );

  const handleTransition = async (
    article: SeoArticle,
    action:
      | 'submit_review'
      | 'request_changes'
      | 'approve'
      | 'reject'
      | 'reopen'
      | 'archive'
      | 'unarchive',
    notes?: string
  ) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{
        article: SeoArticle;
        comment?: EditorialComment | null;
        revision?: ArticleRevisionSnapshot | null;
        syncedCalendarItems?: ContentCalendarItem[];
      }>(`/api/content-management/articles/${encodeURIComponent(article.id)}/transition`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          notes,
          expectedRevision: article.revision,
          expectedUpdateTime: article.updateTime,
        }),
      });

      if (resp.article) {
        onArticleSynced?.(resp.article, resp.syncedCalendarItems);
      }
      setDetailsByArticleId((prev) => {
        const cur = prev[article.id];
        if (!cur) return prev;
        return {
          ...prev,
          [article.id]: {
            ...cur,
            comments: resp.comment ? [...cur.comments, resp.comment] : cur.comments,
            revisions: resp.revision ? [resp.revision, ...cur.revisions] : cur.revisions,
          },
        };
      });
      void fetchArticleDetails(article.id);
      toast({
        title: `Status updated: ${resolveArticleEditorialStatus(resp.article)}`,
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update editorial status.';
      toast({ title: 'Workflow transition blocked', description: msg, variant: 'error' });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleAddComment = async (article: SeoArticle, body: string) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ comment: EditorialComment }>(
        `/api/content-management/articles/${encodeURIComponent(article.id)}/comments`,
        {
          method: 'POST',
          body: JSON.stringify({ body }),
        }
      );
      if (resp.comment) {
        setDetailsByArticleId((prev) => {
          const cur = prev[article.id];
          if (!cur) return prev;
          return {
            ...prev,
            [article.id]: { ...cur, comments: [...cur.comments, resp.comment] },
          };
        });
      }
      toast({ title: 'Editorial note recorded', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Could not save comment',
        description: err instanceof Error ? err.message : 'Try again.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleCreateCheckpoint = async (article: SeoArticle, summary: string) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ revision: ArticleRevisionSnapshot; article: SeoArticle }>(
        `/api/content-management/articles/${encodeURIComponent(article.id)}/revisions`,
        {
          method: 'POST',
          body: JSON.stringify({ summary }),
        }
      );
      if (resp.article) onArticleSynced?.(resp.article);
      if (resp.revision) {
        setDetailsByArticleId((prev) => {
          const cur = prev[article.id];
          if (!cur) return prev;
          return {
            ...prev,
            [article.id]: { ...cur, revisions: [resp.revision, ...cur.revisions] },
          };
        });
      }
      toast({ title: 'Manual revision checkpoint saved', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Checkpoint failed',
        description: err instanceof Error ? err.message : 'Unable to create snapshot.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleRestoreRevision = async (
    article: SeoArticle,
    revision: ArticleRevisionSnapshot
  ) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{
        article: SeoArticle;
        backupRevision?: ArticleRevisionSnapshot | null;
        restoredRevision?: ArticleRevisionSnapshot | null;
        approvalInvalidated?: boolean;
        syncedCalendarItems?: ContentCalendarItem[];
      }>(
        `/api/content-management/articles/${encodeURIComponent(article.id)}/revisions/${encodeURIComponent(revision.id)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: article.revision,
            expectedUpdateTime: article.updateTime,
          }),
        }
      );

      if (resp.article) {
        onArticleSynced?.(resp.article, resp.syncedCalendarItems);
      }
      await fetchArticleDetails(article.id);
      toast({
        title: `Restored to v${revision.revisionNumber}`,
        description: resp.approvalInvalidated
          ? 'New restore revision recorded; prior approval was reset for re-review.'
          : 'New restore revision appended while preserving full revision history.',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Restore failed',
        description: err instanceof Error ? err.message : 'Could not restore revision.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleScheduleArticle = async (
    article: SeoArticle,
    payload: {
      action: 'schedule' | 'reschedule' | 'cancel' | 'mark_published';
      plannedDate?: string;
      plannedTime?: string;
      timezone?: string;
      targetWebsiteId?: string | null;
      manualPublishedUrl?: string | null;
      createCalendarItemIfMissing?: boolean;
    }
  ) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{
        article: SeoArticle;
        syncedCalendarItems?: ContentCalendarItem[];
      }>(`/api/content-management/articles/${encodeURIComponent(article.id)}/schedule`, {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          expectedRevision: article.revision,
          expectedUpdateTime: article.updateTime,
        }),
      });

      if (resp.article) {
        onArticleSynced?.(resp.article, resp.syncedCalendarItems);
      }
      toast({
        title:
          payload.action === 'cancel'
            ? 'Editorial schedule canceled'
            : payload.action === 'mark_published'
            ? 'Marked manually published'
            : 'Publishing schedule updated',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Schedule update failed',
        description: err instanceof Error ? err.message : 'Could not update publishing schedule.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleSaveWordPressPrep = async (
    article: SeoArticle,
    payload: {
      targetWebsiteId: string | null;
      wpTargetSlug: string;
      wpCategories: string[];
      wpTags: string[];
      featuredImageUrl: string | null;
      featuredImageAlt: string;
      publishingNotes: string;
    }
  ) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{
        article: SeoArticle;
        readiness: PublishingReadinessResult;
        wpPackage: WordPressPublishingPackage;
        approvalInvalidated?: boolean;
        syncedCalendarItems?: ContentCalendarItem[];
      }>(`/api/content-management/articles/${encodeURIComponent(article.id)}/publishing-prep`, {
        method: 'PUT',
        body: JSON.stringify({
          ...payload,
          expectedRevision: article.revision,
          expectedUpdateTime: article.updateTime,
        }),
      });

      if (resp.article) {
        onArticleSynced?.(resp.article, resp.syncedCalendarItems);
      }
      setDetailsByArticleId((prev) => ({
        ...prev,
        [article.id]: {
          ...(prev[article.id] || { revisions: [], comments: [], wpLivePublishingEnabled: wpLiveEnabled }),
          articleId: article.id,
          readiness: resp.readiness,
          wpPackage: resp.wpPackage,
        },
      }));
      toast({
        title: 'WordPress draft settings saved',
        description: resp.approvalInvalidated
          ? 'Publishing metadata changed; approval was reset to In Progress.'
          : undefined,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Could not save settings',
        description: err instanceof Error ? err.message : 'Failed to save WordPress preparation.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleDuplicate = async (article: SeoArticle) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ article: SeoArticle }>(
        `/api/articles/${encodeURIComponent(article.id)}/duplicate`,
        { method: 'POST' }
      );
      if (resp.article) {
        onArticleSynced?.(resp.article);
        toast({
          title: 'Article duplicated',
          description: resp.article.title,
          variant: 'success',
        });
      }
    } catch (err) {
      toast({
        title: 'Duplicate failed',
        description: err instanceof Error ? err.message : 'Could not duplicate article.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleDeleteSingle = async (article: SeoArticle) => {
    setBusyArticleId(article.id);
    try {
      const resp = await apiFetch<{ syncedCalendarItems?: ContentCalendarItem[] }>(
        `/api/articles/${encodeURIComponent(article.id)}`,
        { method: 'DELETE' }
      );
      onArticleDeleted?.(article.id, resp?.syncedCalendarItems);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(article.id);
        return next;
      });
      setDeleteTarget(null);
      toast({ title: 'Article deleted and unlinked from calendar', variant: 'info' });
    } catch (err) {
      toast({
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Could not delete article.',
        variant: 'error',
      });
    } finally {
      setBusyArticleId(null);
    }
  };

  const handleBulkAction = async (
    action: 'archive' | 'unarchive' | 'move_in_progress' | 'delete'
  ) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBulkBusy(true);
    try {
      const resp = await apiFetch<{
        succeededIds: string[];
        failed: Array<{ id: string; status: number; error: string }>;
        syncedCalendarItems?: ContentCalendarItem[];
      }>('/api/content-management/bulk', {
        method: 'POST',
        body: JSON.stringify({ action, articleIds: ids }),
      });

      const okSet = new Set(resp.succeededIds || []);
      if (action === 'delete') {
        for (const id of okSet) {
          onArticleDeleted?.(id, resp.syncedCalendarItems);
        }
      } else {
        for (const id of okSet) {
          const existing = articles.find((a) => a.id === id);
          if (!existing) continue;
          const nextStatus: EditorialWorkflowStatus =
            action === 'archive'
              ? 'Archived'
              : action === 'unarchive'
              ? existing.editorialReview?.archivedPreviousStatus || 'In Progress'
              : 'In Progress';
          onArticleSynced?.(
            { ...existing, editorialStatus: nextStatus },
            resp.syncedCalendarItems
          );
        }
      }

      setSelectedIds(new Set());
      setBulkConfirmDelete(false);

      if (resp.failed && resp.failed.length > 0) {
        toast({
          title: `Updated ${resp.succeededIds.length} item(s), ${resp.failed.length} failed`,
          description: resp.failed[0].error,
          variant: 'info',
        });
      } else {
        toast({
          title: `Bulk action completed (${resp.succeededIds.length} article(s))`,
          variant: 'success',
        });
      }
    } catch (err) {
      toast({
        title: 'Bulk action failed',
        description: err instanceof Error ? err.message : 'Unable to process selected articles.',
        variant: 'error',
      });
    } finally {
      setBulkBusy(false);
    }
  };

  const toggleSelection = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const togglePageSelection = () => {
    const allOnPageSelected =
      pagedArticles.length > 0 && pagedArticles.every((a) => selectedIds.has(a.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        for (const a of pagedArticles) next.delete(a.id);
      } else {
        for (const a of pagedArticles) next.add(a.id);
      }
      return next;
    });
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-lg font-bold text-slate-900 dark:text-white">
            Content Management & Publishing Workflow
          </h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Govern editorial review, immutable content revisions, internal publishing schedules, and WordPress draft preparation across your saved articles.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onNavigateToCalendar && (
            <button
              type="button"
              onClick={onNavigateToCalendar}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <CalendarClock className="h-3.5 w-3.5" />
              Content Calendar
            </button>
          )}
          {onOpenInternalLinking && (
            <button
              type="button"
              onClick={() =>
                onOpenInternalLinking({
                  websiteId: websiteFilter !== 'all' ? websiteFilter : undefined,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Link2 className="h-3.5 w-3.5" />
              Internal Links
            </button>
          )}
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900">
            <button
              type="button"
              onClick={() => setActiveTab('inventory')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                activeTab === 'inventory'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
              }`}
            >
              Content Inventory
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('planner')}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                activeTab === 'planner'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
              }`}
            >
              Publishing Planner ({stats.approvedOrScheduled})
            </button>
          </div>
        </div>
      </div>

      {/* Isolated Module Permission / Persistence Alert */}
      {isPermissionDenied && effectiveError && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <div>
                <p className="font-semibold">Content Management Persistence Unavailable</p>
                <p className="mt-1 opacity-90">{effectiveError}</p>
              </div>
            </div>
            {onRetryLoad && (
              <button
                type="button"
                onClick={() => {
                  setWritePermissionError(null);
                  onRetryLoad();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-200"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            )}
          </div>
        </div>
      )}

      {!isPermissionDenied && effectiveError && <ErrorBanner message={effectiveError} />}

      {/* Summary Stats Row (Real Counts Only) */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Total Articles
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {stats.total}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            In Editorial Review
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-indigo-600 dark:text-indigo-400">
            {stats.reviewCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Approved / Scheduled
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
            {stats.approvedOrScheduled}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Published (Manual)
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {stats.publishedCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Average SEO Score
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {stats.avgSeoScore !== null ? `${stats.avgSeoScore}/100` : '—'}
          </p>
        </div>
      </div>

      {loading && articles.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <TableSkeleton rows={5} />
        </div>
      ) : activeTab === 'planner' ? (
        <PublishingPlannerTab
          articles={websiteScopedArticles}
          calendarItems={calendarItems}
          websites={websites}
          busyArticleId={busyArticleId}
          onScheduleArticle={handleScheduleArticle}
          onOpenInWriter={onOpenInWriter}
          onOpenReview={openReviewFor}
          onOpenWordPressPrep={openWpPrepFor}
        />
      ) : (
        <div className="space-y-4">
          {/* Search & Filters Bar */}
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative min-w-[220px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  aria-label="Search managed content"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title, keyword, website, or owner..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-3 pl-8 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
              </div>

              <select
                aria-label="Filter by website"
                value={websiteFilter}
                onChange={(e) => setWebsiteFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="all">All Websites</option>
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name || w.domain}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by editorial status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="all">All Editorial Statuses</option>
                {EDITORIAL_WORKFLOW_STATUSES.map((st) => (
                  <option key={st.value} value={st.value}>
                    {st.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by content type"
                value={contentTypeFilter}
                onChange={(e) => setContentTypeFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="all">All Content Types</option>
                {ARTICLE_TYPE_OPTIONS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by priority"
                value={priorityFilter}
                onChange={(e) => setPriorityFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="all">All Priorities</option>
                <option value="Urgent">Urgent</option>
                <option value="High">High</option>
                <option value="Medium">Medium</option>
                <option value="Low">Low</option>
                <option value="Unlinked">Unlinked</option>
              </select>

              <select
                aria-label="Filter by date"
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value as DateFilter)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="all">Any Date</option>
                <option value="scheduled_upcoming">Upcoming Scheduled</option>
                <option value="overdue">Overdue Scheduled</option>
                <option value="updated_7d">Updated Last 7 Days</option>
              </select>

              <select
                aria-label="Sort content"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortOption)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="updated_desc">Newest Updated</option>
                <option value="updated_asc">Oldest Updated</option>
                <option value="seo_desc">Highest SEO Score</option>
                <option value="words_desc">Most Words</option>
                <option value="scheduled_asc">Soonest Scheduled</option>
                <option value="title_asc">Title A–Z</option>
              </select>

              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-950">
                <button
                  type="button"
                  onClick={() => setViewLayout('table')}
                  aria-label="Table view"
                  className={`rounded-md p-1.5 ${
                    viewLayout === 'table'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-500'
                  }`}
                >
                  <List className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewLayout('cards')}
                  aria-label="Card view"
                  className={`rounded-md p-1.5 ${
                    viewLayout === 'cards'
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-white'
                      : 'text-slate-500'
                  }`}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Bulk Action Bar */}
          {selectedIds.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs dark:border-indigo-900/60 dark:bg-indigo-950/30">
              <span className="font-semibold text-indigo-950 dark:text-indigo-200">
                {selectedIds.size} article(s) selected
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkAction('move_in_progress')}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  Move to In Progress
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkAction('archive')}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  Archive
                </button>
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkAction('unarchive')}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  Restore from Archive
                </button>
                {!bulkConfirmDelete ? (
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirmDelete(true)}
                    className="rounded-lg border border-red-200 bg-white px-2.5 py-1.5 font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-300"
                  >
                    Delete Selected
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={bulkBusy}
                      onClick={() => void handleBulkAction('delete')}
                      className="rounded-lg bg-red-600 px-2.5 py-1.5 font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      Confirm Bulk Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setBulkConfirmDelete(false)}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Inventory Content */}
          {filteredArticles.length === 0 ? (
            <EmptyState
              title={
                articles.length === 0
                  ? 'No saved articles in inventory yet'
                  : 'No articles match your active filters'
              }
              description={
                articles.length === 0
                  ? 'Create an article in AI Article Writer to review quality checks, track revisions, schedule publishing slots, and prepare WordPress drafts.'
                  : 'Try clearing one of your search, editorial status, website, or priority filters.'
              }
            />
          ) : viewLayout === 'table' ? (
            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <table className="w-full min-w-[880px] text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                  <tr>
                    <th className="w-10 px-3 py-3">
                      <input
                        type="checkbox"
                        aria-label="Select all articles on current page"
                        checked={
                          pagedArticles.length > 0 &&
                          pagedArticles.every((a) => selectedIds.has(a.id))
                        }
                        onChange={togglePageSelection}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                    </th>
                    <th className="px-3 py-3">Title & Keyword</th>
                    <th className="px-3 py-3">Website</th>
                    <th className="px-3 py-3">Editorial Status</th>
                    <th className="px-3 py-3">SEO / Words</th>
                    <th className="px-3 py-3">Schedule</th>
                    <th className="px-3 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {pagedArticles.map((art) => {
                    const st = resolveArticleEditorialStatus(art);
                    const stMeta = getEditorialStatusMeta(st);
                    const stBadgeClass = getEditorialBadgeClass(st);
                    const site = art.websiteId ? websiteMap.get(art.websiteId) : undefined;
                    const priority = getArticlePriority(art);
                    const overdue = isScheduledSlotOverdue(art.publishingPlan, st);

                    return (
                      <tr
                        key={art.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                      >
                        <td className="px-3 py-3">
                          <input
                            type="checkbox"
                            aria-label={`Select ${art.title}`}
                            checked={selectedIds.has(art.id)}
                            onChange={() => toggleSelection(art.id)}
                            className="rounded border-slate-300 text-indigo-600"
                          />
                        </td>
                        <td className="max-w-xs px-3 py-3">
                          <button
                            type="button"
                            onClick={() => openReviewFor(art)}
                            className="block truncate text-left font-semibold text-slate-900 hover:text-indigo-600 dark:text-white dark:hover:text-indigo-400"
                          >
                            {art.title || 'Untitled Article'}
                          </button>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>{art.primaryKeyword}</span>
                            <span>·</span>
                            <span>
                              {getArticleTypeLabel(art.configuration?.articleType || 'blog_post')}
                            </span>
                            {priority !== 'Unlinked' && (
                              <>
                                <span>·</span>
                                <span className="font-medium text-slate-700 dark:text-slate-300">
                                  {priority}
                                </span>
                              </>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-slate-600 dark:text-slate-300">
                          <span className="inline-flex items-center gap-1">
                            <Globe className="h-3 w-3 text-slate-400" />
                            {site?.name || site?.domain || 'Unassigned'}
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ${stBadgeClass}`}
                            >
                              {stMeta.label}
                            </span>
                            {art.editorialReview?.approvalInvalidatedAt && (
                              <span
                                title={art.editorialReview.approvalInvalidatedReason}
                                className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                              >
                                Re-review
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-3 tabular-nums text-slate-700 dark:text-slate-300">
                          <div className="font-semibold">
                            {art.seoAnalysis?.overallScore ?? 0}/100
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {(art.wordCount || 0).toLocaleString()} words
                          </div>
                        </td>
                        <td className="px-3 py-3 text-[11px] text-slate-600 dark:text-slate-300">
                          {art.publishingPlan?.plannedDate ? (
                            <span className={overdue ? 'font-semibold text-red-600 dark:text-red-400' : ''}>
                              {formatScheduledWindow(art.publishingPlan)}
                              {overdue ? ' (Overdue)' : ''}
                            </span>
                          ) : (
                            <span className="text-slate-400">Not scheduled</span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => openReviewFor(art)}
                              title="Editorial Review & Checklist"
                              className="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                            >
                              Review
                            </button>
                            <button
                              type="button"
                              onClick={() => openRevisionsFor(art)}
                              title="Revision History"
                              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <History className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => openWpPrepFor(art)}
                              title="WordPress Publishing Prep"
                              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <PackageCheck className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenInWriter(art)}
                              title="Open in AI Article Writer"
                              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <FileEdit className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={busyArticleId === art.id}
                              onClick={() => void handleDuplicate(art)}
                              title="Duplicate Article"
                              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setExportArticle(art)}
                              title="Export Draft"
                              className="rounded-md border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(art)}
                              title="Delete Article"
                              className="rounded-md border border-red-200 p-1.5 text-red-600 hover:bg-red-50 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-950/30"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {pagedArticles.map((art) => {
                const st = resolveArticleEditorialStatus(art);
                const stMeta = getEditorialStatusMeta(st);
                const stBadgeClass = getEditorialBadgeClass(st);
                const site = art.websiteId ? websiteMap.get(art.websiteId) : undefined;
                return (
                  <div
                    key={art.id}
                    className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            aria-label={`Select ${art.title}`}
                            checked={selectedIds.has(art.id)}
                            onChange={() => toggleSelection(art.id)}
                            className="rounded border-slate-300 text-indigo-600"
                          />
                          <span
                            className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${stBadgeClass}`}
                          >
                            {stMeta.label}
                          </span>
                        </div>
                        <span className="text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                          SEO {art.seoAnalysis?.overallScore ?? 0}/100
                        </span>
                      </div>

                      <h3 className="mt-2 font-display text-sm font-bold text-slate-900 dark:text-white">
                        {art.title}
                      </h3>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {art.primaryKeyword} · {(art.wordCount || 0).toLocaleString()} words ·{' '}
                        {site?.name || site?.domain || 'Unassigned'}
                      </p>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-3 text-xs dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => openReviewFor(art)}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 font-medium text-white hover:bg-indigo-700"
                      >
                        <ClipboardCheck className="h-3.5 w-3.5" />
                        Review
                      </button>
                      <button
                        type="button"
                        onClick={() => openRevisionsFor(art)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 dark:border-slate-700 dark:text-slate-200"
                      >
                        <History className="h-3.5 w-3.5" />
                        Revisions
                      </button>
                      <button
                        type="button"
                        onClick={() => openWpPrepFor(art)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 dark:border-slate-700 dark:text-slate-200"
                      >
                        <PackageCheck className="h-3.5 w-3.5" />
                        WP Prep
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenInWriter(art)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 dark:border-slate-700 dark:text-slate-200"
                      >
                        <FileEdit className="h-3.5 w-3.5" />
                        Writer
                      </button>
                      {st !== 'Archived' && (
                        <button
                          type="button"
                          onClick={() => void handleTransition(art, 'archive')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1.5 text-slate-600 dark:border-slate-700 dark:text-slate-300"
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>
                Showing {(safePage - 1) * PAGE_SIZE + 1}–
                {Math.min(safePage * PAGE_SIZE, filteredArticles.length)} of{' '}
                {filteredArticles.length} articles
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 font-medium disabled:opacity-40 dark:border-slate-700"
                >
                  Previous
                </button>
                <span className="tabular-nums">
                  Page {safePage} of {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 font-medium disabled:opacity-40 dark:border-slate-700"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Single Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Delete "{deleteTarget.title}"?
            </h3>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
              This permanently removes the article draft and safely unlinks any Content Calendar entries pointing to it (without deleting your calendar entries).
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyArticleId === deleteTarget.id}
                onClick={() => void handleDeleteSingle(deleteTarget)}
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Editorial Review Drawer */}
      {reviewArticle && (
        <EditorialReviewDrawer
          article={reviewArticle}
          comments={detailsByArticleId[reviewArticle.id]?.comments || []}
          readiness={detailsByArticleId[reviewArticle.id]?.readiness || null}
          loadingDetails={detailsLoading}
          busy={busyArticleId === reviewArticle.id}
          onClose={() => setReviewArticleId(null)}
          onOpenInWriter={onOpenInWriter}
          onTransition={(action, notes) => handleTransition(reviewArticle, action, notes)}
          onAddComment={(body) => handleAddComment(reviewArticle, body)}
        />
      )}

      {/* Revision History Modal */}
      {revisionsArticle && (
        <RevisionHistoryModal
          article={revisionsArticle}
          revisions={detailsByArticleId[revisionsArticle.id]?.revisions || []}
          loading={detailsLoading}
          busy={busyArticleId === revisionsArticle.id}
          onClose={() => setRevisionsArticleId(null)}
          onCreateCheckpoint={(summary) => handleCreateCheckpoint(revisionsArticle, summary)}
          onRestoreRevision={(rev) => handleRestoreRevision(revisionsArticle, rev)}
        />
      )}

      {/* WordPress Publishing Prep Modal */}
      {wpPrepArticle && (
        <WordPressPrepModal
          article={wpPrepArticle}
          websites={websites}
          wpConnections={wpConnections}
          wpCategories={wpCategories}
          serverPackage={detailsByArticleId[wpPrepArticle.id]?.wpPackage || null}
          wpLivePublishingEnabled={
            detailsByArticleId[wpPrepArticle.id]?.wpLivePublishingEnabled ?? wpLiveEnabled
          }
          busy={busyArticleId === wpPrepArticle.id}
          onClose={() => setWpPrepArticleId(null)}
          onSavePrep={(payload) => handleSaveWordPressPrep(wpPrepArticle, payload)}
        />
      )}

      {/* Reusable Article Export Modal */}
      {exportArticle && (
        <ArticleExportModal article={exportArticle} onClose={() => setExportArticle(null)} />
      )}
    </div>
  );
}

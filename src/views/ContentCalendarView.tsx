import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BellRing,
  Calendar as CalendarIcon,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  FileEdit,
  Filter,
  Info,
  Link2,
  ListFilter,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { AiContentPlanModal } from '../components/content-calendar/AiContentPlanModal';
import { CalendarItemModal } from '../components/content-calendar/CalendarItemModal';
import { ErrorBanner } from '../components/ui/DataState';
import { useToast } from '../context/ToastContext';
import { isFirestorePermissionDeniedError } from '../hooks/useArticleWriterData';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import { ARTICLE_TYPE_OPTIONS, getArticleTypeLabel } from '../lib/articleWriter';
import {
  CALENDAR_PRIORITY_OPTIONS,
  CALENDAR_STATUS_OPTIONS,
  buildMonthCalendarDays,
  buildWeekCalendarDays,
  computeCalendarStatistics,
  formatDisplayDate,
  getCalendarPriorityMeta,
  getCalendarStatusMeta,
  getMonthLabel,
  getTodayIsoDate,
  getWeekRangeLabel,
  isCalendarItemOverdue,
  isCalendarItemUpcoming,
  shiftCalendarAnchor,
  sortCalendarItems,
} from '../lib/contentCalendar';
import type {
  CalendarItemStatus,
  ContentCalendarItem,
  SeoArticle,
  Website,
} from '../types';

export interface CalendarCreationPrefill {
  websiteId?: string | null;
  title?: string;
  primaryKeyword: string;
  secondaryKeywords?: string[];
  description?: string;
  contentType?: ContentCalendarItem['contentType'];
  country?: string;
  language?: string;
  clusterName?: string;
  origin?: ContentCalendarItem['origin'];
  sourceNotice?: string;
  plannedDate?: string;
}

interface ContentCalendarViewProps {
  websites: Website[];
  items: ContentCalendarItem[];
  selectedWebsiteId: string;
  loading?: boolean;
  error?: string | null;
  permissionDenied?: boolean;
  onRetryLoad?: () => void;
  onItemSynced?: (item: ContentCalendarItem) => void;
  onItemDeleted?: (itemId: string) => void;
  onWriteArticle: (item: ContentCalendarItem) => void | Promise<void>;
  prefill?: CalendarCreationPrefill | null;
  onClearPrefill?: () => void;
}

type CalendarViewMode = 'month' | 'week' | 'list';

const WEEKDAY_HEADERS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function getToneClasses(tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'): string {
  switch (tone) {
    case 'success':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/60';
    case 'warning':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/60';
    case 'danger':
      return 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/60';
    case 'info':
      return 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-900/60';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
}

export function ContentCalendarView({
  websites,
  items,
  selectedWebsiteId,
  loading = false,
  error = null,
  permissionDenied = false,
  onRetryLoad,
  onItemSynced,
  onItemDeleted,
  onWriteArticle,
  prefill = null,
  onClearPrefill,
}: ContentCalendarViewProps) {
  const { toast } = useToast();
  const todayIso = getTodayIsoDate();

  const [viewMode, setViewMode] = useState<CalendarViewMode>('month');
  const [anchorDate, setAnchorDate] = useState<string>(todayIso);
  const [searchQuery, setSearchQuery] = useState('');
  const [websiteFilter, setWebsiteFilter] = useState<string>(selectedWebsiteId || 'all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  const [contentTypeFilter, setContentTypeFilter] = useState<string>('all');
  const [keywordFilter, setKeywordFilter] = useState<string>('');

  const [writeError, setWriteError] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [savingItem, setSavingItem] = useState(false);
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dragOverDate, setDragOverDate] = useState<string | null>(null);
  const [writingArticleItemId, setWritingArticleItemId] = useState<string | null>(null);
  const writingLockRef = useRef<Set<string>>(new Set());

  const [itemModalOpen, setItemModalOpen] = useState(false);
  const [itemModalMode, setItemModalMode] = useState<'create' | 'edit'>('create');
  const [modalInitialItem, setModalInitialItem] = useState<Partial<ContentCalendarItem> | null>(null);
  const [aiPlanOpen, setAiPlanOpen] = useState(false);

  const [availableArticles, setAvailableArticles] = useState<SeoArticle[]>([]);
  const [pendingDeleteConfirmId, setPendingDeleteConfirmId] = useState<string | null>(null);

  // Sync website filter when topbar website switcher changes
  useEffect(() => {
    setWebsiteFilter(selectedWebsiteId || 'all');
  }, [selectedWebsiteId]);

  const effectiveError = writeError || error || null;
  const isUnavailable = Boolean(permissionDenied || writeError);

  const websiteNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of websites) {
      map.set(w.id, w.name || w.domain);
    }
    return map;
  }, [websites]);

  // Fetch owner's saved articles lazily when needed (link selector or calendar open) without coupling subscriptions
  const loadLinkableArticles = useCallback(async () => {
    try {
      const resp = await apiFetch<{ articles: SeoArticle[] }>('/api/articles');
      setAvailableArticles(resp.articles || []);
    } catch {
      // Non-fatal: Article linking dropdown gracefully shows existing linked metadata
    }
  }, []);

  useEffect(() => {
    if (itemModalOpen) {
      void loadLinkableArticles();
    }
  }, [itemModalOpen, loadLinkableArticles]);

  // Consume optional prefill sent from Keyword Research
  useEffect(() => {
    if (!prefill || !prefill.primaryKeyword) return;
    setItemModalMode('create');
    setModalInitialItem({
      websiteId:
        prefill.websiteId !== undefined
          ? prefill.websiteId
          : selectedWebsiteId !== 'all'
          ? selectedWebsiteId
          : null,
      title: prefill.title || prefill.primaryKeyword,
      primaryKeyword: prefill.primaryKeyword,
      secondaryKeywords: prefill.secondaryKeywords || [],
      description: prefill.description || '',
      contentType: prefill.contentType || 'blog_post',
      country: prefill.country || 'US',
      language: prefill.language || 'en',
      clusterName: prefill.clusterName || '',
      origin: prefill.origin || 'keyword_research',
      sourceNotice: prefill.sourceNotice || '',
      plannedDate: prefill.plannedDate || todayIso,
      status: 'Planned',
      priority: 'Medium',
    });
    setItemModalOpen(true);
    onClearPrefill?.();
  }, [prefill, selectedWebsiteId, todayIso, onClearPrefill]);

  // Scope items by selected website filter for editorial statistics
  const websiteScopedItems = useMemo(() => {
    if (!websiteFilter || websiteFilter === 'all') return items;
    if (websiteFilter === '__unassigned__') {
      return items.filter((item) => !item.websiteId);
    }
    return items.filter((item) => item.websiteId === websiteFilter);
  }, [items, websiteFilter]);

  const stats = useMemo(
    () => computeCalendarStatistics(websiteScopedItems, todayIso),
    [websiteScopedItems, todayIso]
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const kw = keywordFilter.trim().toLowerCase();
    return sortCalendarItems(
      websiteScopedItems.filter((item) => {
        if (statusFilter !== 'all' && item.status !== statusFilter) return false;
        if (priorityFilter !== 'all' && item.priority !== priorityFilter) return false;
        if (contentTypeFilter !== 'all' && item.contentType !== contentTypeFilter) return false;
        if (kw) {
          const matchesKw =
            item.primaryKeyword.toLowerCase().includes(kw) ||
            (item.secondaryKeywords || []).some((s) => s.toLowerCase().includes(kw)) ||
            (item.clusterName || '').toLowerCase().includes(kw);
          if (!matchesKw) return false;
        }
        if (q) {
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
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
    );
  }, [
    websiteScopedItems,
    statusFilter,
    priorityFilter,
    contentTypeFilter,
    keywordFilter,
    searchQuery,
  ]);

  const itemsByDate = useMemo(() => {
    const map = new Map<string, ContentCalendarItem[]>();
    for (const item of filteredItems) {
      const list = map.get(item.plannedDate) || [];
      list.push(item);
      map.set(item.plannedDate, list);
    }
    return map;
  }, [filteredItems]);

  const monthCells = useMemo(
    () => buildMonthCalendarDays(anchorDate, todayIso),
    [anchorDate, todayIso]
  );
  const weekCells = useMemo(
    () => buildWeekCalendarDays(anchorDate, todayIso),
    [anchorDate, todayIso]
  );

  const handleOpenCreateModal = (presetDate?: string) => {
    setItemModalMode('create');
    setModalInitialItem({
      websiteId:
        websiteFilter !== 'all' && websiteFilter !== '__unassigned__'
          ? websiteFilter
          : null,
      plannedDate: presetDate || anchorDate || todayIso,
      status: 'Planned',
      priority: 'Medium',
      origin: 'manual',
    });
    setItemModalOpen(true);
  };

  const handleOpenEditModal = async (item: ContentCalendarItem) => {
    setItemModalMode('edit');
    setModalInitialItem(item);
    setItemModalOpen(true);

    // Fetch fresh revision & updateTime metadata so OCC updates stay accurate
    try {
      const resp = await apiFetch<{ item: ContentCalendarItem }>(
        `/api/calendar/${encodeURIComponent(item.id)}`
      );
      if (resp.item) {
        setWriteError(null);
        setModalInitialItem(resp.item);
        onItemSynced?.(resp.item);
      }
    } catch (err) {
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        const msg = err instanceof Error ? err.message : 'Permission denied.';
        setWriteError(
          `SEO Content Calendar persistence is currently unavailable (${msg}). Other RankPilot SEO modules remain unaffected.`
        );
      }
    }
  };

  const handlePersistModalItem = async (
    payload: Partial<ContentCalendarItem> & { syncStatusFromArticle?: boolean }
  ) => {
    setSavingItem(true);
    setConflictMessage(null);
    try {
      const isEdit = itemModalMode === 'edit' && Boolean(payload.id);
      const current = isEdit ? (modalInitialItem as ContentCalendarItem | null) : null;
      const resp = isEdit
        ? await apiFetch<{ item: ContentCalendarItem }>(
            `/api/calendar/${encodeURIComponent(payload.id!)}`,
            {
              method: 'PUT',
              body: JSON.stringify({
                ...payload,
                expectedRevision: current?.revision,
                expectedUpdateTime: current?.updateTime,
              }),
            }
          )
        : await apiFetch<{
            item: ContentCalendarItem;
            duplicateKeywords?: Array<{ title: string; plannedDate: string }>;
          }>('/api/calendar', {
            method: 'POST',
            body: JSON.stringify(payload),
          });

      if (resp.item) {
        setWriteError(null);
        onItemSynced?.(resp.item);
        setItemModalOpen(false);
        toast({
          title: isEdit ? 'Calendar item updated' : 'Scheduled on calendar',
          description: resp.item.title,
          variant: 'success',
        });
      }
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409 && err.code === 'CALENDAR_CONFLICT') {
        setConflictMessage(err.message);
        toast({
          title: 'Schedule conflict detected',
          description: err.message,
          variant: 'error',
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to save calendar item.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWriteError(
          `Content Calendar save failed due to Firestore permissions (${msg}). Your changes were not saved; other RankPilot SEO modules remain unaffected.`
        );
      }
      toast({ title: 'Save failed', description: msg, variant: 'error' });
    } finally {
      setSavingItem(false);
    }
  };

  const handleQuickPatchItem = async (
    item: ContentCalendarItem,
    patch: Partial<ContentCalendarItem>,
    successLabel: string
  ) => {
    setConflictMessage(null);
    try {
      const resp = await apiFetch<{ item: ContentCalendarItem }>(
        `/api/calendar/${encodeURIComponent(item.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            ...patch,
            expectedRevision: item.revision,
            expectedUpdateTime: item.updateTime,
          }),
        }
      );
      if (resp.item) {
        setWriteError(null);
        onItemSynced?.(resp.item);
        toast({ title: successLabel, description: resp.item.title, variant: 'success' });
      }
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409 && err.code === 'CALENDAR_CONFLICT') {
        setConflictMessage(err.message);
        toast({
          title: 'Schedule conflict detected',
          description: 'Reload calendar data before updating this item.',
          variant: 'error',
        });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to update calendar item.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWriteError(
          `Content Calendar update failed due to Firestore permissions (${msg}). No changes were saved.`
        );
      }
      toast({ title: 'Update failed', description: msg, variant: 'error' });
    }
  };

  const handleDuplicateItem = async (item: ContentCalendarItem) => {
    setSavingItem(true);
    try {
      const resp = await apiFetch<{ item: ContentCalendarItem }>(
        `/api/calendar/${encodeURIComponent(item.id)}/duplicate`,
        { method: 'POST' }
      );
      if (resp.item) {
        setWriteError(null);
        onItemSynced?.(resp.item);
        setItemModalOpen(false);
        toast({
          title: 'Calendar item duplicated',
          description: resp.item.title,
          variant: 'success',
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to duplicate item.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWriteError(
          `Content Calendar duplicate failed due to Firestore permissions (${msg}).`
        );
      }
      toast({ title: 'Duplicate failed', description: msg, variant: 'error' });
    } finally {
      setSavingItem(false);
    }
  };

  const handleDeleteItem = async (item: ContentCalendarItem) => {
    setSavingItem(true);
    try {
      const querySuffix = item.updateTime
        ? `?expectedUpdateTime=${encodeURIComponent(item.updateTime)}`
        : '';
      await apiFetch(`/api/calendar/${encodeURIComponent(item.id)}${querySuffix}`, {
        method: 'DELETE',
      });
      setWriteError(null);
      onItemDeleted?.(item.id);
      setItemModalOpen(false);
      setPendingDeleteConfirmId(null);
      toast({
        title: 'Removed from calendar',
        description: item.linkedArticleId
          ? 'Calendar entry deleted. Linked Article Writer draft was preserved.'
          : item.title,
        variant: 'info',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to delete calendar item.';
      if ((err instanceof ApiRequestError && err.status === 403) || isFirestorePermissionDeniedError(err)) {
        setWriteError(
          `Content Calendar delete failed due to Firestore permissions (${msg}).`
        );
      }
      toast({ title: 'Delete failed', description: msg, variant: 'error' });
    } finally {
      setSavingItem(false);
    }
  };

  const handleTriggerWriteArticle = async (item: ContentCalendarItem) => {
    if (writingLockRef.current.has(item.id)) return;
    writingLockRef.current.add(item.id);
    setWritingArticleItemId(item.id);
    try {
      await Promise.resolve(onWriteArticle(item));
    } finally {
      writingLockRef.current.delete(item.id);
      setWritingArticleItemId(null);
    }
  };

  const handleDropOnDate = async (targetIsoDate: string) => {
    const id = draggedItemId;
    setDraggedItemId(null);
    setDragOverDate(null);
    if (!id) return;
    const item = items.find((entry) => entry.id === id);
    if (!item || item.plannedDate === targetIsoDate) return;
    await handleQuickPatchItem(
      item,
      { plannedDate: targetIsoDate },
      `Rescheduled to ${formatDisplayDate(targetIsoDate)}`
    );
  };

  const hasActiveFilters = Boolean(
    searchQuery ||
      statusFilter !== 'all' ||
      priorityFilter !== 'all' ||
      contentTypeFilter !== 'all' ||
      keywordFilter
  );

  const periodHeading =
    viewMode === 'week' ? getWeekRangeLabel(anchorDate) : getMonthLabel(anchorDate);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-white">
              SEO Content Calendar
            </h1>
            <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
              <Info className="h-3 w-3 text-slate-400" />
              Editorial planning & workflow tracking
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Plan SEO topics, prevent keyword cannibalization, track deadlines, and launch drafts directly in AI Article Writer.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setAiPlanOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            AI Content Plan
          </button>
          <button
            type="button"
            onClick={() => handleOpenCreateModal()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700"
          >
            <Plus className="h-3.5 w-3.5" />
            Schedule Content
          </button>
        </div>
      </div>

      {/* Isolated Module Error / Permission Banner */}
      {effectiveError && (
        <div className="space-y-2">
          <ErrorBanner message={effectiveError} />
          {onRetryLoad && (
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => {
                  setWriteError(null);
                  onRetryLoad();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry Connection
              </button>
            </div>
          )}
        </div>
      )}

      {/* Optimistic Concurrency Conflict Banner */}
      {conflictMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{conflictMessage}</span>
          </div>
          {onRetryLoad && (
            <button
              type="button"
              onClick={() => {
                setConflictMessage(null);
                onRetryLoad();
              }}
              className="rounded-lg border border-amber-300 bg-white px-3 py-1 font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
            >
              Reload Latest Schedule
            </button>
          )}
        </div>
      )}

      {/* Real Persisted Editorial Statistics */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span>Scheduled & Approved</span>
            <CalendarDays className="h-3.5 w-3.5 text-indigo-500" />
          </div>
          <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 tabular-nums dark:text-white">
            {stats.scheduledCount}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {stats.totalCount} total planned item{stats.totalCount === 1 ? '' : 's'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span>Upcoming (7d)</span>
            <Clock className="h-3.5 w-3.5 text-amber-500" />
          </div>
          <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 tabular-nums dark:text-white">
            {stats.upcomingDeadlinesCount}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            Due within next 7 days
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span>Overdue Tasks</span>
            <AlertCircle
              className={`h-3.5 w-3.5 ${
                stats.overdueCount > 0 ? 'text-red-500' : 'text-slate-400'
              }`}
            />
          </div>
          <p
            className={`mt-1.5 font-display text-2xl font-bold tabular-nums ${
              stats.overdueCount > 0
                ? 'text-red-600 dark:text-red-400'
                : 'text-slate-900 dark:text-white'
            }`}
          >
            {stats.overdueCount}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            Needs reschedule or completion
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span>Completed</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
          </div>
          <p className="mt-1.5 font-display text-2xl font-bold text-emerald-600 tabular-nums dark:text-emerald-400">
            {stats.completedCount}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {stats.inProgressCount} in active workflow
          </p>
        </div>

        <div className="col-span-2 rounded-xl border border-slate-200 bg-white p-3.5 sm:col-span-1 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span>Editorial Progress</span>
            <span className="font-semibold text-indigo-600 tabular-nums dark:text-indigo-400">
              {stats.weightedProgressPct}%
            </span>
          </div>
          <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              className="h-full rounded-full bg-indigo-600 transition-all"
              style={{ width: `${stats.weightedProgressPct}%` }}
            />
          </div>
          <p className="mt-1.5 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
            {stats.completionRatePct}% marked Published
          </p>
        </div>
      </div>

      {/* Actionable Reminders & Tasks Panel */}
      {stats.tasks.length > 0 && (
        <section
          aria-label="Editorial Reminders and Tasks"
          className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-amber-500" />
              <h2 className="text-xs font-semibold text-slate-900 dark:text-white">
                Editorial Reminders & Actionable Tasks ({stats.tasks.length})
              </h2>
            </div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Derived directly from your saved schedule & deadlines
            </span>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {stats.tasks.slice(0, 6).map((task) => {
              const targetItem = items.find((i) => i.id === task.itemId);
              return (
                <div
                  key={task.id}
                  className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 text-xs ${getToneClasses(
                    task.severity
                  )}`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold">{task.title}</p>
                    <p className="mt-0.5 text-[11px] opacity-90">{task.detail}</p>
                  </div>
                  {targetItem && (
                    <button
                      type="button"
                      onClick={() =>
                        task.kind === 'missing_draft'
                          ? handleTriggerWriteArticle(targetItem)
                          : handleOpenEditModal(targetItem)
                      }
                      className="shrink-0 rounded border border-current/25 bg-white/80 px-2 py-1 text-[11px] font-medium whitespace-nowrap hover:bg-white dark:bg-slate-900/70 dark:hover:bg-slate-900"
                    >
                      {task.actionLabel}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Navigation, View Switcher & Filters */}
      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Date Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAnchorDate(todayIso)}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Today
            </button>
            <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700">
              <button
                type="button"
                aria-label="Previous period"
                onClick={() =>
                  setAnchorDate((prev) => shiftCalendarAnchor(prev, viewMode, -1))
                }
                className="p-1.5 text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="px-3 text-xs font-semibold text-slate-900 whitespace-nowrap dark:text-white">
                {periodHeading}
              </span>
              <button
                type="button"
                aria-label="Next period"
                onClick={() =>
                  setAnchorDate((prev) => shiftCalendarAnchor(prev, viewMode, 1))
                }
                className="p-1.5 text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <CalendarIcon className="h-3.5 w-3.5 text-slate-400" />
              <input
                type="date"
                aria-label="Jump to calendar date"
                value={anchorDate}
                onChange={(e) => {
                  if (e.target.value) setAnchorDate(e.target.value);
                }}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              />
            </div>
          </div>

          {/* View Mode Switcher */}
          <div
            role="tablist"
            aria-label="Calendar view mode"
            className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800"
          >
            {(
              [
                { id: 'month', label: 'Monthly' },
                { id: 'week', label: 'Weekly' },
                { id: 'list', label: 'List' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={viewMode === tab.id}
                onClick={() => setViewMode(tab.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                  viewMode === tab.id
                    ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-900 dark:text-indigo-400'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Filters */}
        <div className="grid grid-cols-1 gap-2.5 border-t border-slate-100 pt-3 sm:grid-cols-2 lg:grid-cols-6 dark:border-slate-800">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search titles, notes..."
              aria-label="Search scheduled content"
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>

          <select
            aria-label="Filter by website"
            value={websiteFilter}
            onChange={(e) => setWebsiteFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Websites</option>
            <option value="__unassigned__">Unassigned / General</option>
            {websites.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Statuses</option>
            {CALENDAR_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by priority"
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Priorities</option>
            {CALENDAR_PRIORITY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by content type"
            value={contentTypeFilter}
            onChange={(e) => setContentTypeFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Content Types</option>
            {ARTICLE_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Filter className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={keywordFilter}
                onChange={(e) => setKeywordFilter(e.target.value)}
                placeholder="Keyword / cluster..."
                aria-label="Filter by keyword or cluster"
                className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-2.5 pl-8 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all');
                  setPriorityFilter('all');
                  setContentTypeFilter('all');
                  setKeywordFilter('');
                }}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Calendar Content Area */}
      {loading && items.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          Loading SEO Content Calendar...
        </div>
      ) : items.length === 0 && !isUnavailable ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-700 dark:bg-slate-900">
          <CalendarDays className="mx-auto h-9 w-9 text-indigo-500" />
          <h2 className="mt-3 font-display text-sm font-bold text-slate-900 dark:text-white">
            Your SEO Content Calendar is Ready
          </h2>
          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">
            Schedule articles manually, send topics directly from Keyword Research, or generate a 7, 14, or 30-day AI editorial plan grounded in your workspace SEO telemetry.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => setAiPlanOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Generate AI Content Plan
            </button>
            <button
              type="button"
              onClick={() => handleOpenCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Schedule First Item
            </button>
          </div>
        </div>
      ) : null}

      {/* Monthly Calendar Grid */}
      {viewMode === 'month' && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950/50">
            {WEEKDAY_HEADERS.map((day) => (
              <div
                key={day}
                className="px-2 py-2 text-center text-[11px] font-semibold tracking-wide text-slate-500 uppercase dark:text-slate-400"
              >
                {day}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-7">
            {monthCells.map((cell) => {
              const dayItems = itemsByDate.get(cell.isoDate) || [];
              const isDropTarget = dragOverDate === cell.isoDate;
              return (
                <div
                  key={cell.isoDate}
                  data-calendar-date={cell.isoDate}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverDate !== cell.isoDate) setDragOverDate(cell.isoDate);
                  }}
                  onDragLeave={() => {
                    if (dragOverDate === cell.isoDate) setDragOverDate(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    void handleDropOnDate(cell.isoDate);
                  }}
                  className={`min-h-[126px] border-r border-b border-slate-100 p-2 transition-colors last:border-r-0 dark:border-slate-800 ${
                    !cell.inCurrentMonth ? 'bg-slate-50/60 dark:bg-slate-950/30' : ''
                  } ${
                    isDropTarget
                      ? 'bg-indigo-50/80 ring-2 ring-indigo-500 ring-inset dark:bg-indigo-950/40'
                      : ''
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`inline-flex h-6 w-6 items-center justify-center rounded-md text-xs font-semibold tabular-nums ${
                        cell.isToday
                          ? 'bg-indigo-600 text-white'
                          : cell.inCurrentMonth
                          ? 'text-slate-800 dark:text-slate-200'
                          : 'text-slate-400 dark:text-slate-600'
                      }`}
                    >
                      {cell.dayNumber}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleOpenCreateModal(cell.isoDate)}
                      aria-label={`Schedule content on ${cell.isoDate}`}
                      className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 dark:hover:bg-slate-800 dark:hover:text-indigo-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="mt-1.5 space-y-1.5">
                    {dayItems.map((item) => {
                      const statusMeta = getCalendarStatusMeta(item.status);
                      const priorityMeta = getCalendarPriorityMeta(item.priority);
                      const overdue = isCalendarItemOverdue(item, todayIso);
                      return (
                        <div
                          key={item.id}
                          draggable
                          onDragStart={() => setDraggedItemId(item.id)}
                          onDragEnd={() => {
                            setDraggedItemId(null);
                            setDragOverDate(null);
                          }}
                          className={`group rounded-lg border p-2 text-left text-[11px] shadow-2xs transition-colors ${
                            overdue
                              ? 'border-red-300 bg-red-50/80 dark:border-red-900/60 dark:bg-red-950/30'
                              : 'border-slate-200 bg-white hover:border-indigo-300 dark:border-slate-700 dark:bg-slate-800/80 dark:hover:border-indigo-700'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-1">
                            <button
                              type="button"
                              onClick={() => void handleOpenEditModal(item)}
                              className="line-clamp-2 flex-1 text-left font-semibold text-slate-900 hover:text-indigo-600 dark:text-white dark:hover:text-indigo-400"
                            >
                              {item.title}
                            </button>
                            {overdue && (
                              <span className="shrink-0 font-semibold text-red-600 dark:text-red-400">
                                Late
                              </span>
                            )}
                          </div>

                          <p className="mt-0.5 truncate text-[10px] text-slate-500 dark:text-slate-400">
                            {item.primaryKeyword}
                          </p>

                          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1">
                            <span
                              className={`inline-flex rounded border px-1.5 py-0.5 text-[10px] font-medium ${getToneClasses(
                                statusMeta.tone
                              )}`}
                            >
                              {item.status}
                            </span>
                            <span
                              className={`text-[10px] font-medium ${
                                priorityMeta.tone === 'danger'
                                  ? 'text-red-600 dark:text-red-400'
                                  : priorityMeta.tone === 'warning'
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {item.priority}
                            </span>
                          </div>

                          <div className="mt-1.5 flex items-center justify-between gap-1 border-t border-slate-100 pt-1 dark:border-slate-700/70">
                            <button
                              type="button"
                              disabled={writingArticleItemId === item.id}
                              onClick={() => void handleTriggerWriteArticle(item)}
                              className="inline-flex items-center gap-1 text-[10px] font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-60 dark:text-indigo-400"
                            >
                              <FileEdit className="h-3 w-3" />
                              {item.linkedArticleId ? 'Open Article' : 'Write Article'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleOpenEditModal(item)}
                              className="text-[10px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                            >
                              Edit
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Weekly Calendar View */}
      {viewMode === 'week' && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-7">
          {weekCells.map((cell) => {
            const dayItems = itemsByDate.get(cell.isoDate) || [];
            const isDropTarget = dragOverDate === cell.isoDate;
            const dayLabel = new Date(`${cell.isoDate}T00:00:00Z`).toLocaleDateString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              timeZone: 'UTC',
            });
            return (
              <div
                key={cell.isoDate}
                data-calendar-date={cell.isoDate}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverDate !== cell.isoDate) setDragOverDate(cell.isoDate);
                }}
                onDragLeave={() => {
                  if (dragOverDate === cell.isoDate) setDragOverDate(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropOnDate(cell.isoDate);
                }}
                className={`flex min-h-[280px] flex-col rounded-xl border bg-white p-3 dark:bg-slate-900 ${
                  cell.isToday
                    ? 'border-indigo-400 dark:border-indigo-600'
                    : 'border-slate-200 dark:border-slate-800'
                } ${
                  isDropTarget
                    ? 'bg-indigo-50/70 ring-2 ring-indigo-500 dark:bg-indigo-950/30'
                    : ''
                }`}
              >
                <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-slate-800">
                  <span
                    className={`text-xs font-semibold ${
                      cell.isToday
                        ? 'text-indigo-600 dark:text-indigo-400'
                        : 'text-slate-800 dark:text-slate-200'
                    }`}
                  >
                    {dayLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleOpenCreateModal(cell.isoDate)}
                    aria-label={`Schedule content on ${cell.isoDate}`}
                    className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 dark:hover:bg-slate-800"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="mt-2.5 flex-1 space-y-2">
                  {dayItems.length === 0 ? (
                    <p className="py-6 text-center text-[11px] text-slate-400">No items scheduled</p>
                  ) : (
                    dayItems.map((item) => {
                      const statusMeta = getCalendarStatusMeta(item.status);
                      const overdue = isCalendarItemOverdue(item, todayIso);
                      return (
                        <div
                          key={item.id}
                          draggable
                          onDragStart={() => setDraggedItemId(item.id)}
                          onDragEnd={() => {
                            setDraggedItemId(null);
                            setDragOverDate(null);
                          }}
                          className={`rounded-lg border p-2.5 text-xs ${
                            overdue
                              ? 'border-red-300 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30'
                              : 'border-slate-200 bg-slate-50/60 dark:border-slate-700 dark:bg-slate-800/70'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => void handleOpenEditModal(item)}
                            className="line-clamp-2 text-left font-semibold text-slate-900 hover:text-indigo-600 dark:text-white dark:hover:text-indigo-400"
                          >
                            {item.title}
                          </button>
                          <p className="mt-1 truncate text-[11px] text-slate-500 dark:text-slate-400">
                            Keyword: {item.primaryKeyword}
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex rounded border px-1.5 py-0.5 text-[10px] font-medium ${getToneClasses(
                                statusMeta.tone
                              )}`}
                            >
                              {item.status}
                            </span>
                            <span className="text-[10px] text-slate-500 dark:text-slate-400">
                              {getArticleTypeLabel(item.contentType)}
                            </span>
                          </div>
                          {item.linkedArticleId && (
                            <p className="mt-1.5 flex items-center gap-1 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                              <Link2 className="h-3 w-3" />
                              Linked ({item.linkedArticleWordCount ?? 0} words
                              {item.linkedArticleSeoScore !== null
                                ? ` · SEO ${item.linkedArticleSeoScore}/100`
                                : ''}
                              )
                            </p>
                          )}
                          <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-200/70 pt-1.5 dark:border-slate-700">
                            <button
                              type="button"
                              disabled={writingArticleItemId === item.id}
                              onClick={() => void handleTriggerWriteArticle(item)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
                            >
                              <FileEdit className="h-3 w-3" />
                              {item.linkedArticleId ? 'Open Article' : 'Write Article'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleOpenEditModal(item)}
                              className="text-[11px] text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white"
                            >
                              Edit / Move
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* List View */}
      {viewMode === 'list' && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
              <ListFilter className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              <span>Scheduled SEO Content ({filteredItems.length})</span>
            </div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Sorted chronologically by planned date & priority
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                  <th className="px-4 py-2.5">Schedule & Deadline</th>
                  <th className="px-4 py-2.5">Title & Target Keyword</th>
                  <th className="px-4 py-2.5">Website & Format</th>
                  <th className="px-4 py-2.5">Priority</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Article Draft</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {filteredItems.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-xs text-slate-500 dark:text-slate-400"
                    >
                      No content calendar items match the active filters.
                    </td>
                  </tr>
                ) : (
                  filteredItems.map((item) => {
                    const overdue = isCalendarItemOverdue(item, todayIso);
                    const upcoming = isCalendarItemUpcoming(item, todayIso, 7);
                    const priorityMeta = getCalendarPriorityMeta(item.priority);
                    const siteName = item.websiteId
                      ? websiteNameById.get(item.websiteId) || item.websiteId
                      : 'General';
                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                      >
                        <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                          <div className="font-medium text-slate-900 dark:text-white">
                            {formatDisplayDate(item.plannedDate)}
                          </div>
                          {item.deadlineDate && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              Due {formatDisplayDate(item.deadlineDate)}
                            </div>
                          )}
                          {overdue && (
                            <span className="mt-0.5 inline-block text-[10px] font-semibold text-red-600 dark:text-red-400">
                              Overdue
                            </span>
                          )}
                          {!overdue && upcoming && (
                            <span className="mt-0.5 inline-block text-[10px] font-medium text-amber-600 dark:text-amber-400">
                              Upcoming
                            </span>
                          )}
                        </td>

                        <td className="max-w-xs px-4 py-3">
                          <button
                            type="button"
                            onClick={() => void handleOpenEditModal(item)}
                            className="text-left font-semibold text-slate-900 hover:text-indigo-600 dark:text-white dark:hover:text-indigo-400"
                          >
                            {item.title}
                          </button>
                          <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                            Keyword: <span className="font-medium">{item.primaryKeyword}</span>
                            {item.clusterName ? ` · Cluster: ${item.clusterName}` : ''}
                          </div>
                        </td>

                        <td className="px-4 py-3 text-[11px] text-slate-600 dark:text-slate-300">
                          <div className="font-medium text-slate-800 dark:text-slate-200">
                            {siteName}
                          </div>
                          <div className="text-slate-500 dark:text-slate-400">
                            {getArticleTypeLabel(item.contentType)} · {item.targetWordCount}w
                          </div>
                        </td>

                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex rounded border px-2 py-0.5 text-[11px] font-medium ${getToneClasses(
                              priorityMeta.tone
                            )}`}
                          >
                            {item.priority}
                          </span>
                        </td>

                        <td className="px-4 py-3 whitespace-nowrap">
                          <select
                            aria-label={`Change status for ${item.title}`}
                            value={item.status}
                            onChange={(e) =>
                              void handleQuickPatchItem(
                                item,
                                { status: e.target.value as CalendarItemStatus },
                                `Status set to ${e.target.value}`
                              )
                            }
                            className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                          >
                            {CALENDAR_STATUS_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </td>

                        <td className="px-4 py-3 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={writingArticleItemId === item.id}
                            onClick={() => void handleTriggerWriteArticle(item)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-60 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                          >
                            <FileEdit className="h-3 w-3" />
                            {item.linkedArticleId ? 'Open Linked Article' : 'Write Article'}
                          </button>
                          {item.linkedArticleId && item.linkedArticleSeoScore !== null && (
                            <div className="mt-1 text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                              SEO {item.linkedArticleSeoScore}/100 ·{' '}
                              {item.linkedArticleWordCount ?? 0}w
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {pendingDeleteConfirmId === item.id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleDeleteItem(item)}
                                className="rounded bg-red-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-700"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setPendingDeleteConfirmId(null)}
                                className="rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => void handleOpenEditModal(item)}
                                aria-label={`Edit ${item.title}`}
                                className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDuplicateItem(item)}
                                aria-label={`Duplicate ${item.title}`}
                                className="rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setPendingDeleteConfirmId(item.id)}
                                aria-label={`Delete ${item.title}`}
                                className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/30 dark:hover:text-red-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create / Edit Calendar Item Modal */}
      <CalendarItemModal
        isOpen={itemModalOpen}
        mode={itemModalMode}
        initialItem={modalInitialItem}
        websites={websites}
        existingItems={items}
        availableArticles={availableArticles}
        saving={savingItem}
        writingArticleItemId={writingArticleItemId}
        onClose={() => setItemModalOpen(false)}
        onSave={handlePersistModalItem}
        onDuplicate={handleDuplicateItem}
        onDelete={handleDeleteItem}
        onWriteArticle={handleTriggerWriteArticle}
      />

      {/* AI Content Plan Modal */}
      <AiContentPlanModal
        isOpen={aiPlanOpen}
        websites={websites}
        selectedWebsiteId={websiteFilter !== '__unassigned__' ? websiteFilter : 'all'}
        onClose={() => setAiPlanOpen(false)}
        onSavedItems={(created) => {
          setWriteError(null);
          created.forEach((c) => onItemSynced?.(c));
          toast({
            title: `Saved ${created.length} AI-planned item(s)`,
            description: 'Your SEO editorial schedule has been updated.',
            variant: 'success',
          });
        }}
        onPermissionError={(msg) =>
          setWriteError(
            `Content Calendar save failed due to Firestore permissions (${msg}). Other RankPilot SEO modules remain unaffected.`
          )
        }
      />
    </div>
  );
}

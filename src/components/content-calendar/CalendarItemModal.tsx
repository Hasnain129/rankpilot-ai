import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Copy,
  FileEdit,
  Info,
  Link2,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import {
  ARTICLE_LANGUAGE_OPTIONS,
  ARTICLE_SEARCH_INTENT_OPTIONS,
  ARTICLE_TYPE_OPTIONS,
} from '../../lib/articleWriter';
import {
  CALENDAR_PRIORITY_OPTIONS,
  CALENDAR_STATUS_OPTIONS,
  detectDuplicateCalendarKeywords,
  formatDisplayDate,
  getTodayIsoDate,
} from '../../lib/contentCalendar';
import type {
  ArticleSearchIntent,
  ArticleType,
  CalendarItemOrigin,
  CalendarItemStatus,
  CalendarPriority,
  ContentCalendarItem,
  SeoArticle,
  Website,
} from '../../types';

interface CalendarItemModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  initialItem: Partial<ContentCalendarItem> | null;
  websites: Website[];
  existingItems: ContentCalendarItem[];
  availableArticles: SeoArticle[];
  saving: boolean;
  writingArticleItemId?: string | null;
  onClose: () => void;
  onSave: (
    payload: Partial<ContentCalendarItem> & { syncStatusFromArticle?: boolean }
  ) => Promise<void>;
  onDuplicate?: (item: ContentCalendarItem) => Promise<void>;
  onDelete?: (item: ContentCalendarItem) => Promise<void>;
  onWriteArticle?: (item: ContentCalendarItem) => void;
}

export function CalendarItemModal({
  isOpen,
  mode,
  initialItem,
  websites,
  existingItems,
  availableArticles,
  saving,
  writingArticleItemId = null,
  onClose,
  onSave,
  onDuplicate,
  onDelete,
  onWriteArticle,
}: CalendarItemModalProps) {
  const [title, setTitle] = useState('');
  const [primaryKeyword, setPrimaryKeyword] = useState('');
  const [secondaryKeywordsText, setSecondaryKeywordsText] = useState('');
  const [websiteId, setWebsiteId] = useState<string>('');
  const [contentType, setContentType] = useState<ArticleType>('blog_post');
  const [targetWordCount, setTargetWordCount] = useState<number>(1500);
  const [language, setLanguage] = useState('en');
  const [country, setCountry] = useState('US');
  const [searchIntent, setSearchIntent] = useState<ArticleSearchIntent>('informational');
  const [priority, setPriority] = useState<CalendarPriority>('Medium');
  const [status, setStatus] = useState<CalendarItemStatus>('Planned');
  const [plannedDate, setPlannedDate] = useState(getTodayIsoDate());
  const [deadlineDate, setDeadlineDate] = useState('');
  const [clusterName, setClusterName] = useState('');
  const [description, setDescription] = useState('');
  const [editorialNotes, setEditorialNotes] = useState('');
  const [linkedArticleId, setLinkedArticleId] = useState<string>('');
  const [syncStatusFromArticle, setSyncStatusFromArticle] = useState(true);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setTitle(initialItem?.title || '');
    setPrimaryKeyword(initialItem?.primaryKeyword || '');
    setSecondaryKeywordsText((initialItem?.secondaryKeywords || []).join(', '));
    setWebsiteId(initialItem?.websiteId || '');
    setContentType((initialItem?.contentType as ArticleType) || 'blog_post');
    setTargetWordCount(initialItem?.targetWordCount || 1500);
    setLanguage(initialItem?.language || 'en');
    setCountry(initialItem?.country || 'US');
    setSearchIntent((initialItem?.searchIntent as ArticleSearchIntent) || 'informational');
    setPriority((initialItem?.priority as CalendarPriority) || 'Medium');
    setStatus((initialItem?.status as CalendarItemStatus) || 'Planned');
    setPlannedDate(initialItem?.plannedDate || getTodayIsoDate());
    setDeadlineDate(initialItem?.deadlineDate || '');
    setClusterName(initialItem?.clusterName || '');
    setDescription(initialItem?.description || '');
    setEditorialNotes(initialItem?.editorialNotes || '');
    setLinkedArticleId(initialItem?.linkedArticleId || '');
    setSyncStatusFromArticle(true);
    setConfirmDeleteOpen(false);
    setLocalError(null);
  }, [isOpen, initialItem]);

  const duplicateMatches = useMemo(() => {
    return detectDuplicateCalendarKeywords(existingItems, primaryKeyword, {
      websiteId: websiteId || null,
      excludeItemId: mode === 'edit' ? initialItem?.id : undefined,
    });
  }, [existingItems, primaryKeyword, websiteId, mode, initialItem?.id]);

  const selectedArticle = useMemo(() => {
    if (!linkedArticleId) return null;
    return availableArticles.find((a) => a.id === linkedArticleId) || null;
  }, [availableArticles, linkedArticleId]);

  if (!isOpen) return null;

  const editableItem = mode === 'edit' && initialItem?.id ? (initialItem as ContentCalendarItem) : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (primaryKeyword.trim().length < 2) {
      setLocalError('Primary target keyword must be at least 2 characters.');
      return;
    }
    if (title.trim().length < 2) {
      setLocalError('Content title must be at least 2 characters.');
      return;
    }
    if (!plannedDate) {
      setLocalError('Select a planned calendar date.');
      return;
    }

    const secondaryKeywords = secondaryKeywordsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    await onSave({
      ...(editableItem ? { id: editableItem.id } : {}),
      websiteId: websiteId || null,
      title: title.trim(),
      description: description.trim(),
      primaryKeyword: primaryKeyword.trim(),
      secondaryKeywords,
      contentType,
      targetWordCount,
      language,
      country: country.trim().toUpperCase() || 'US',
      searchIntent,
      priority,
      status,
      plannedDate,
      deadlineDate: deadlineDate.trim() ? deadlineDate.trim() : null,
      editorialNotes: editorialNotes.trim(),
      clusterName: clusterName.trim(),
      origin: ((initialItem?.origin as CalendarItemOrigin) || 'manual'),
      sourceNotice: initialItem?.sourceNotice || '',
      linkedArticleId: linkedArticleId || null,
      syncStatusFromArticle: Boolean(linkedArticleId && syncStatusFromArticle),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="calendar-item-modal-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div>
            <h2
              id="calendar-item-modal-title"
              className="font-display text-base font-bold text-slate-900 dark:text-white"
            >
              {mode === 'create' ? 'Schedule SEO Content Item' : 'Edit Scheduled Content Item'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Plan target keywords, deadlines, priority, and linked Article Writer drafts.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="Close calendar item dialog"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {initialItem?.sourceNotice && (
            <div className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5 text-xs text-indigo-800 dark:border-indigo-900/50 dark:bg-indigo-950/30 dark:text-indigo-200">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
              <div>
                <p className="font-semibold">Imported Context</p>
                <p className="mt-0.5 opacity-90">{initialItem.sourceNotice}</p>
              </div>
            </div>
          )}

          {duplicateMatches.length > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-semibold">Duplicate or Overlapping Target Keyword Detected</p>
                <p className="mt-0.5">
                  Already scheduled in &ldquo;{duplicateMatches[0].item.title}&rdquo; on{' '}
                  <span className="font-medium tabular-nums">
                    {formatDisplayDate(duplicateMatches[0].item.plannedDate)}
                  </span>{' '}
                  ({duplicateMatches[0].item.status}). Consider differentiating angle or consolidating to avoid keyword cannibalization.
                </p>
              </div>
            </div>
          )}

          {localError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
              {localError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Content Title *
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Technical SEO Audit Checklist for SaaS Sites"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Primary Target Keyword *
              </label>
              <input
                type="text"
                required
                value={primaryKeyword}
                onChange={(e) => setPrimaryKeyword(e.target.value)}
                placeholder="e.g., technical seo checklist"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Target Website
              </label>
              <select
                value={websiteId}
                onChange={(e) => setWebsiteId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              >
                <option value="">Workspace General (No specific site)</option>
                {websites.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.name} ({site.domain})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Planned Date *
              </label>
              <div className="relative flex items-center">
                <Calendar className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="date"
                  required
                  value={plannedDate}
                  onChange={(e) => setPlannedDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-3 pl-8 text-xs text-slate-900 tabular-nums focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Editorial Deadline (Optional)
                </label>
                {deadlineDate && (
                  <button
                    type="button"
                    onClick={() => setDeadlineDate('')}
                    className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                  >
                    Clear
                  </button>
                )}
              </div>
              <input
                type="date"
                value={deadlineDate}
                onChange={(e) => setDeadlineDate(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 tabular-nums focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Editorial Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as CalendarItemStatus)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              >
                {CALENDAR_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {(status === 'Scheduled' || status === 'Published') && (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Editorial workflow status only — does not auto-publish to WordPress.
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Priority
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as CalendarPriority)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              >
                {CALENDAR_PRIORITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Content Format
              </label>
              <select
                value={contentType}
                onChange={(e) => setContentType(e.target.value as ArticleType)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              >
                {ARTICLE_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Search Intent
              </label>
              <select
                value={searchIntent}
                onChange={(e) => setSearchIntent(e.target.value as ArticleSearchIntent)}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              >
                {ARTICLE_SEARCH_INTENT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Words
                </label>
                <input
                  type="number"
                  min={300}
                  max={10000}
                  step={100}
                  value={targetWordCount}
                  onChange={(e) => setTargetWordCount(Number(e.target.value) || 1500)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 tabular-nums focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Language
                </label>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                >
                  {ARTICLE_LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Country
                </label>
                <input
                  type="text"
                  maxLength={8}
                  value={country}
                  onChange={(e) => setCountry(e.target.value.toUpperCase())}
                  placeholder="US"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-900 uppercase focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Topic Cluster (Optional)
              </label>
              <input
                type="text"
                value={clusterName}
                onChange={(e) => setClusterName(e.target.value)}
                placeholder="e.g., Technical SEO Audits"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Secondary Keywords (comma-separated)
              </label>
              <input
                type="text"
                value={secondaryKeywordsText}
                onChange={(e) => setSecondaryKeywordsText(e.target.value)}
                placeholder="crawl budget, core web vitals, canonical tags"
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Content Angle & Brief Summary
              </label>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Outline the target reader question, editorial angle, and key sections to cover..."
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Editorial Notes & Reviewer Instructions
              </label>
              <textarea
                rows={2}
                value={editorialNotes}
                onChange={(e) => setEditorialNotes(e.target.value)}
                placeholder="Internal links to include, subject-matter checks, product positioning notes..."
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
            </div>

            {/* Linked Article Panel */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 sm:col-span-2 dark:border-slate-800 dark:bg-slate-800/50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Link2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <span className="text-xs font-semibold text-slate-900 dark:text-white">
                    Linked AI Article Writer Draft
                  </span>
                </div>
                {editableItem && onWriteArticle && (
                  <button
                    type="button"
                    disabled={saving || writingArticleItemId === editableItem.id}
                    onClick={() => onWriteArticle(editableItem)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                  >
                    <FileEdit className="h-3.5 w-3.5" />
                    {editableItem.linkedArticleId ? 'Open Linked Article' : 'Write Article'}
                  </button>
                )}
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <select
                  aria-label="Link existing saved article"
                  value={linkedArticleId}
                  onChange={(e) => setLinkedArticleId(e.target.value)}
                  className="min-w-[220px] flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                >
                  <option value="">No linked article</option>
                  {availableArticles.map((art) => (
                    <option key={art.id} value={art.id}>
                      {art.title} ({art.status} · {art.wordCount || 0} words)
                    </option>
                  ))}
                  {initialItem?.linkedArticleId &&
                    !availableArticles.some((a) => a.id === initialItem.linkedArticleId) && (
                      <option value={initialItem.linkedArticleId}>
                        {initialItem.linkedArticleTitle || initialItem.linkedArticleId} (Linked)
                      </option>
                    )}
                </select>

                {linkedArticleId && (
                  <button
                    type="button"
                    onClick={() => setLinkedArticleId('')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                    Unlink
                  </button>
                )}
              </div>

              {linkedArticleId && (
                <div className="mt-2 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600 dark:text-slate-300">
                    <span>
                      Linked:{' '}
                      <strong className="font-semibold text-slate-900 dark:text-white">
                        {selectedArticle?.title || initialItem?.linkedArticleTitle || linkedArticleId}
                      </strong>
                    </span>
                    <span className="tabular-nums">
                      Words: {selectedArticle?.wordCount ?? initialItem?.linkedArticleWordCount ?? 0}
                    </span>
                    {(selectedArticle?.seoAnalysis?.overallScore ??
                      initialItem?.linkedArticleSeoScore) !== null && (
                      <span className="tabular-nums">
                        SEO Score:{' '}
                        {selectedArticle?.seoAnalysis?.overallScore ??
                          initialItem?.linkedArticleSeoScore}
                        /100
                      </span>
                    )}
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                    <input
                      type="checkbox"
                      checked={syncStatusFromArticle}
                      onChange={(e) => setSyncStatusFromArticle(e.target.checked)}
                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    Sync editorial status from linked article progress when Planned / In Progress
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Delete Confirmation Guard */}
          {editableItem && confirmDeleteOpen && onDelete && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
              <p className="font-semibold">Remove this item from the content calendar?</p>
              <p className="mt-1 opacity-90">
                Deleting this calendar entry removes it from the schedule only. Any linked Article Writer draft is preserved safely in AI Article Writer.
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onDelete(editableItem)}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60"
                >
                  Confirm Delete Entry
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDeleteOpen(false)}
                  className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-800 hover:bg-red-100 dark:border-red-800 dark:text-red-200 dark:hover:bg-red-900/40"
                >
                  Keep Item
                </button>
              </div>
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
            <div className="flex items-center gap-2">
              {editableItem && onDuplicate && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onDuplicate(editableItem)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Copy className="h-3.5 w-3.5" />
                  Duplicate
                </button>
              )}
              {editableItem && onDelete && !confirmDeleteOpen && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDeleteOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-60 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-950/30"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {saving
                  ? 'Saving...'
                  : mode === 'create'
                  ? 'Save to Calendar'
                  : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

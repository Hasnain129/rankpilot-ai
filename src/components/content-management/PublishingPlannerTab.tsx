import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  FileEdit,
  Globe,
  Info,
  PackageCheck,
  XCircle,
} from 'lucide-react';
import {
  COMMON_PUBLISHING_TIMEZONES,
  getEditorialBadgeClass,
  formatScheduledWindow,
  isScheduledSlotOverdue,
  isValidIanaTimezone,
  isValidTimeHhMm,
  resolveArticleEditorialStatus,
} from '../../lib/contentManagement';
import { getTodayIsoDate } from '../../lib/contentCalendar';
import type { ContentCalendarItem, SeoArticle, Website } from '../../types';

interface PublishingPlannerTabProps {
  articles: SeoArticle[];
  calendarItems: ContentCalendarItem[];
  websites: Website[];
  busyArticleId: string | null;
  onScheduleArticle: (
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
  ) => Promise<void>;
  onOpenInWriter: (article: SeoArticle) => void;
  onOpenReview: (article: SeoArticle) => void;
  onOpenWordPressPrep: (article: SeoArticle) => void;
}

export function PublishingPlannerTab({
  articles,
  calendarItems,
  websites,
  busyArticleId,
  onScheduleArticle,
  onOpenInWriter,
  onOpenReview,
  onOpenWordPressPrep,
}: PublishingPlannerTabProps) {
  const [editingArticle, setEditingArticle] = useState<SeoArticle | null>(null);
  const [markingPublishedArticle, setMarkingPublishedArticle] = useState<SeoArticle | null>(null);
  const [plannedDate, setPlannedDate] = useState(getTodayIsoDate());
  const [plannedTime, setPlannedTime] = useState('09:00');
  const [timezone, setTimezone] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  });
  const [targetWebsiteId, setTargetWebsiteId] = useState<string>('');
  const [createCalendarItemIfMissing, setCreateCalendarItemIfMissing] = useState(true);
  const [manualPublishedUrl, setManualPublishedUrl] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const websiteNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of websites) map.set(w.id, w.name || w.domain);
    return map;
  }, [websites]);

  const calendarByArticleId = useMemo(() => {
    const map = new Map<string, ContentCalendarItem[]>();
    for (const item of calendarItems) {
      if (!item.linkedArticleId) continue;
      const list = map.get(item.linkedArticleId) || [];
      list.push(item);
      map.set(item.linkedArticleId, list);
    }
    return map;
  }, [calendarItems]);

  const scheduledQueue = useMemo(() => {
    return articles
      .filter((a) => resolveArticleEditorialStatus(a) === 'Scheduled')
      .sort((a, b) => {
        const da = `${a.publishingPlan?.plannedDate || '9999-99-99'}T${a.publishingPlan?.plannedTime || '23:59'}`;
        const db = `${b.publishingPlan?.plannedDate || '9999-99-99'}T${b.publishingPlan?.plannedTime || '23:59'}`;
        return da.localeCompare(db);
      });
  }, [articles]);

  const approvedReadyToSchedule = useMemo(
    () => articles.filter((a) => resolveArticleEditorialStatus(a) === 'Approved'),
    [articles]
  );

  const publishedManually = useMemo(
    () => articles.filter((a) => resolveArticleEditorialStatus(a) === 'Published'),
    [articles]
  );

  const overdueCount = useMemo(
    () => scheduledQueue.filter((a) => isScheduledSlotOverdue(a.publishingPlan, 'Scheduled')).length,
    [scheduledQueue]
  );

  const openScheduleForm = (article: SeoArticle) => {
    setFormError(null);
    setMarkingPublishedArticle(null);
    setEditingArticle(article);
    setPlannedDate(article.publishingPlan?.plannedDate || getTodayIsoDate());
    setPlannedTime(article.publishingPlan?.plannedTime || '09:00');
    const defaultTz =
      article.publishingPlan?.timezone ||
      (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        } catch {
          return 'UTC';
        }
      })();
    setTimezone(defaultTz);
    setTargetWebsiteId(article.publishingPlan?.targetWebsiteId || article.websiteId || '');
    setCreateCalendarItemIfMissing(true);
  };

  const handleSubmitSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingArticle) return;
    setFormError(null);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(plannedDate.trim())) {
      setFormError('Select a valid publishing date (YYYY-MM-DD).');
      return;
    }
    if (!isValidTimeHhMm(plannedTime.trim())) {
      setFormError('Enter a valid 24-hour time (HH:mm).');
      return;
    }
    if (!isValidIanaTimezone(timezone.trim())) {
      setFormError(`"${timezone}" is not a recognized IANA timezone.`);
      return;
    }

    const isReschedule = resolveArticleEditorialStatus(editingArticle) === 'Scheduled';
    await onScheduleArticle(editingArticle, {
      action: isReschedule ? 'reschedule' : 'schedule',
      plannedDate: plannedDate.trim(),
      plannedTime: plannedTime.trim(),
      timezone: timezone.trim(),
      targetWebsiteId: targetWebsiteId || null,
      createCalendarItemIfMissing,
    });
    setEditingArticle(null);
  };

  const handleSubmitMarkPublished = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!markingPublishedArticle) return;
    setFormError(null);
    await onScheduleArticle(markingPublishedArticle, {
      action: 'mark_published',
      manualPublishedUrl: manualPublishedUrl.trim() || null,
    });
    setMarkingPublishedArticle(null);
    setManualPublishedUrl('');
  };

  return (
    <div className="space-y-5">
      {/* Honest Internal Editorial Scheduling Notice */}
      <div className="flex items-start gap-2.5 rounded-xl border border-indigo-200 bg-indigo-50/70 p-3.5 text-xs text-indigo-950 dark:border-indigo-900/60 dark:bg-indigo-950/30 dark:text-indigo-200">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
        <div>
          <p className="font-semibold">Internal Editorial Publishing Schedule</p>
          <p className="mt-0.5 opacity-90">
            Scheduling assigns an internal publication date, time, and timezone synced with your SEO Content Calendar. Live autonomous WordPress publishing and background cron jobs are disabled; export a draft-only WordPress package or manually mark an article published once live.
          </p>
        </div>
      </div>

      {/* Queue Metrics */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Scheduled Queue
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {scheduledQueue.length}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Overdue Scheduled
          </p>
          <p
            className={`mt-1 font-display text-xl font-bold tabular-nums ${
              overdueCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-white'
            }`}
          >
            {overdueCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Approved & Ready to Schedule
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
            {approvedReadyToSchedule.length}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Marked Published (Manual)
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-indigo-600 dark:text-indigo-400">
            {publishedManually.length}
          </p>
        </div>
      </div>

      {/* Inline Schedule / Reschedule Form */}
      {editingArticle && (
        <form
          onSubmit={handleSubmitSchedule}
          className="rounded-xl border border-indigo-200 bg-white p-4 shadow-sm dark:border-indigo-900/60 dark:bg-slate-900"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              {resolveArticleEditorialStatus(editingArticle) === 'Scheduled'
                ? 'Reschedule Publishing Slot'
                : 'Schedule Approved Article'}{' '}
              — {editingArticle.title}
            </h3>
            <button
              type="button"
              onClick={() => setEditingArticle(null)}
              className="text-xs text-slate-500 hover:text-slate-700"
            >
              Close
            </button>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Planned Date
              </label>
              <input
                type="date"
                aria-label="Planned publishing date"
                value={plannedDate}
                onChange={(e) => setPlannedDate(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Planned Time (24h)
              </label>
              <input
                type="time"
                aria-label="Planned publishing time"
                value={plannedTime}
                onChange={(e) => setPlannedTime(e.target.value)}
                required
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Timezone (IANA)
              </label>
              <select
                aria-label="Publishing timezone"
                value={
                  (COMMON_PUBLISHING_TIMEZONES as readonly string[]).includes(timezone) ? timezone : 'custom'
                }
                onChange={(e) => {
                  if (e.target.value !== 'custom') setTimezone(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                {COMMON_PUBLISHING_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
                {!(COMMON_PUBLISHING_TIMEZONES as readonly string[]).includes(timezone) && (
                  <option value="custom">{timezone}</option>
                )}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                Target Website
              </label>
              <select
                aria-label="Target website for publishing"
                value={targetWebsiteId}
                onChange={(e) => setTargetWebsiteId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="">Unassigned</option>
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name || w.domain}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label className="mt-3 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={createCalendarItemIfMissing}
              onChange={(e) => setCreateCalendarItemIfMissing(e.target.checked)}
              className="rounded border-slate-300 text-indigo-600"
            />
            Automatically add to SEO Content Calendar if not already linked
          </label>

          {formError && (
            <p className="mt-2 text-xs font-medium text-red-600 dark:text-red-400">{formError}</p>
          )}

          <div className="mt-3 flex items-center gap-2">
            <button
              type="submit"
              disabled={busyArticleId === editingArticle.id}
              className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              Save Editorial Schedule
            </button>
            <button
              type="button"
              onClick={() => setEditingArticle(null)}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 dark:border-slate-700 dark:text-slate-300"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Manual Mark Published Form */}
      {markingPublishedArticle && (
        <form
          onSubmit={handleSubmitMarkPublished}
          className="rounded-xl border border-emerald-200 bg-white p-4 shadow-sm dark:border-emerald-900/60 dark:bg-slate-900"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Mark Manually Published — {markingPublishedArticle.title}
            </h3>
            <button
              type="button"
              onClick={() => setMarkingPublishedArticle(null)}
              className="text-xs text-slate-500 hover:text-slate-700"
            >
              Close
            </button>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Confirm this article has been published manually on your site. Optionally record the verified live URL for reference.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <input
              type="url"
              value={manualPublishedUrl}
              onChange={(e) => setManualPublishedUrl(e.target.value)}
              placeholder="Optional published URL (https://example.com/blog/...)"
              className="min-w-[260px] flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
            />
            <button
              type="submit"
              disabled={busyArticleId === markingPublishedArticle.id}
              className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              Confirm Published
            </button>
          </div>
        </form>
      )}

      {/* Scheduled Queue Section */}
      <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
              Scheduled Publishing Queue ({scheduledQueue.length})
            </h3>
          </div>
        </div>

        {scheduledQueue.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            No articles are currently scheduled. Approve an article first, then schedule its editorial publication slot below.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {scheduledQueue.map((art) => {
              const overdue = isScheduledSlotOverdue(art.publishingPlan, 'Scheduled');
              const linkedCal = calendarByArticleId.get(art.id) || [];
              const siteLabel =
                websiteNameById.get(art.publishingPlan?.targetWebsiteId || art.websiteId || '') ||
                'No website assigned';

              return (
                <div
                  key={art.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {art.title}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getEditorialBadgeClass('Scheduled')}`}
                      >
                        Scheduled
                      </span>
                      {overdue && (
                        <span className="inline-flex items-center gap-1 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-900/40 dark:text-red-300">
                          <AlertTriangle className="h-3 w-3" />
                          Overdue
                        </span>
                      )}
                      {art.editorialReview?.decisionByUid && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" />
                          Approved
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-300">
                        <Clock className="h-3 w-3" />
                        {formatScheduledWindow(art.publishingPlan)}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Globe className="h-3 w-3" />
                        {siteLabel}
                      </span>
                      <span className="tabular-nums">
                        SEO {art.seoAnalysis?.overallScore ?? 0}/100
                      </span>
                      {linkedCal.length > 0 && (
                        <span className="text-indigo-600 dark:text-indigo-400">
                          Synced to {linkedCal.length} calendar item(s)
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyArticleId === art.id}
                      onClick={() => openScheduleForm(art)}
                      className="rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Reschedule
                    </button>
                    <button
                      type="button"
                      disabled={busyArticleId === art.id}
                      onClick={() => onOpenWordPressPrep(art)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <PackageCheck className="h-3.5 w-3.5" />
                      WP Prep
                    </button>
                    <button
                      type="button"
                      disabled={busyArticleId === art.id}
                      onClick={() => {
                        setEditingArticle(null);
                        setManualPublishedUrl(art.publishingPlan?.manualPublishedUrl || '');
                        setMarkingPublishedArticle(art);
                      }}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1.5 font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      Mark Published
                    </button>
                    <button
                      type="button"
                      disabled={busyArticleId === art.id}
                      onClick={() => void onScheduleArticle(art, { action: 'cancel' })}
                      className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2 py-1.5 font-medium text-red-700 hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/30"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Approved & Ready to Schedule */}
      <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
            Approved & Ready to Schedule ({approvedReadyToSchedule.length})
          </h3>
        </div>
        {approvedReadyToSchedule.length === 0 ? (
          <div className="p-5 text-xs text-slate-500 dark:text-slate-400">
            Articles approved in Editorial Review appear here ready for scheduling or manual WordPress export.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {approvedReadyToSchedule.map((art) => (
              <div
                key={art.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-900 dark:text-white">{art.title}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                    <span>{art.primaryKeyword}</span>
                    <span>·</span>
                    <span className="tabular-nums">SEO {art.seoAnalysis?.overallScore ?? 0}/100</span>
                    <span>·</span>
                    <span className="tabular-nums">{art.wordCount || 0} words</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => openScheduleForm(art)}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700"
                  >
                    Schedule Slot
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenWordPressPrep(art)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    WP Prep
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenReview(art)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    Review
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenInWriter(art)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200"
                  >
                    <FileEdit className="h-3.5 w-3.5" />
                    Writer
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

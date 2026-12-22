import React, { useEffect, useMemo, useState } from 'react';
import {
  Copy,
  Download,
  Edit3,
  FileText,
  Globe,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { EmptyState, ErrorBanner, StatusText, TableSkeleton } from '../ui/DataState';
import { getArticleTypeLabel, getLanguageLabel } from '../../lib/articleWriter';
import { ArticleStatus, SeoArticle, Website } from '../../types';

interface ArticleDashboardProps {
  articles: SeoArticle[];
  websites: Website[];
  selectedWebsiteId: string;
  loading?: boolean;
  error?: string | null;
  permissionDenied?: boolean;
  busyArticleId?: string | null;
  onRetry?: () => void;
  onCreateNew: () => void;
  onOpenArticle: (article: SeoArticle, mode: 'wizard' | 'editor') => void;
  onDuplicateArticle: (article: SeoArticle) => Promise<void>;
  onDeleteArticle: (article: SeoArticle) => Promise<void>;
  onExportArticle: (article: SeoArticle) => void;
}

const STATUS_META: Record<
  ArticleStatus,
  { label: string; tone: 'neutral' | 'info' | 'warning' | 'success' }
> = {
  draft: { label: 'Draft', tone: 'neutral' },
  brief_ready: { label: 'Brief Ready', tone: 'info' },
  outline_approved: { label: 'Outline Approved', tone: 'info' },
  generating: { label: 'Generating', tone: 'warning' },
  completed: { label: 'Completed', tone: 'success' },
};

function formatShortDate(val: unknown): string {
  if (!val) return 'Just now';
  if (typeof val === 'object' && val !== null && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate().toLocaleDateString();
  }
  const ms = typeof val === 'string' ? Date.parse(val) : 0;
  return ms ? new Date(ms).toLocaleDateString() : 'Recent';
}

export function ArticleDashboard({
  articles,
  websites,
  selectedWebsiteId,
  loading = false,
  error = null,
  permissionDenied = false,
  busyArticleId = null,
  onRetry,
  onCreateNew,
  onOpenArticle,
  onDuplicateArticle,
  onDeleteArticle,
  onExportArticle,
}: ArticleDashboardProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | ArticleStatus>('all');
  const [websiteFilter, setWebsiteFilter] = useState<string>(selectedWebsiteId || 'all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    setWebsiteFilter(selectedWebsiteId || 'all');
  }, [selectedWebsiteId]);

  const websiteMap = useMemo(() => {
    const map = new Map<string, Website>();
    for (const w of websites) map.set(w.id, w);
    return map;
  }, [websites]);

  const effectiveWebsiteFilter = websiteFilter;

  const filteredArticles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return articles.filter((art) => {
      if (effectiveWebsiteFilter !== 'all') {
        if (effectiveWebsiteFilter === 'none') {
          if (art.websiteId) return false;
        } else if (art.websiteId !== effectiveWebsiteFilter) {
          return false;
        }
      }
      if (statusFilter !== 'all' && art.status !== statusFilter) return false;
      if (q) {
        const hay = `${art.title} ${art.primaryKeyword} ${(art.secondaryKeywords || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [articles, effectiveWebsiteFilter, statusFilter, searchQuery]);

  const stats = useMemo(() => {
    const total = articles.length;
    const completed = articles.filter((a) => a.status === 'completed').length;
    const inProgress = articles.filter((a) => a.status !== 'completed').length;
    const scored = articles.filter((a) => (a.wordCount || 0) > 0 && typeof a.seoAnalysis?.overallScore === 'number');
    const avgScore =
      scored.length > 0
        ? Math.round(scored.reduce((sum, a) => sum + (a.seoAnalysis?.overallScore || 0), 0) / scored.length)
        : null;
    return { total, completed, inProgress, avgScore };
  }, [articles]);

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-6 sm:flex-row sm:items-center dark:border-slate-800 dark:bg-slate-900">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-indigo-600 dark:text-indigo-400">
            <Sparkles className="h-4 w-4" />
            <span>AI Article Writer &amp; SEO Content Studio</span>
          </div>
          <h2 className="mt-1 font-display text-xl font-bold text-slate-900 dark:text-slate-100">
            Plan, Draft &amp; Optimize Long-Form SEO Articles
          </h2>
          <p className="mt-1 max-w-2xl text-xs text-slate-500 dark:text-slate-400">
            Move from keyword target to verified SEO brief, outline approval, section-by-section drafting, live on-page scoring, and clean CMS export.
          </p>
        </div>
        <button
          type="button"
          onClick={onCreateNew}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap shrink-0"
        >
          <Plus className="h-4 w-4" />
          <span>New Article</span>
        </button>
      </div>

      {error && (
        <div className="space-y-2">
          <ErrorBanner message={error} />
          {onRetry && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onRetry}
                className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-red-950/40"
              >
                Retry Connection
              </button>
            </div>
          )}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Saved Articles</p>
          <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 dark:text-slate-100">{stats.total}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Completed Drafts</p>
          <p className="mt-1.5 font-display text-2xl font-bold text-emerald-600 dark:text-emerald-400">{stats.completed}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">In Progress / Briefs</p>
          <p className="mt-1.5 font-display text-2xl font-bold text-indigo-600 dark:text-indigo-400">{stats.inProgress}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Avg On-Page SEO Score</p>
          <p className="mt-1.5 font-display text-2xl font-bold text-slate-900 dark:text-slate-100">
            {stats.avgScore !== null ? `${stats.avgScore}/100` : '—'}
          </p>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-900">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by article title or target keyword..."
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={websiteFilter}
            onChange={(e) => setWebsiteFilter(e.target.value)}
            aria-label="Filter articles by website"
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Websites</option>
            <option value="none">General (No Website Linked)</option>
            {websites.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.domain})
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | ArticleStatus)}
            aria-label="Filter articles by status"
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <option value="all">All Statuses</option>
            <option value="draft">Draft</option>
            <option value="brief_ready">Brief Ready</option>
            <option value="outline_approved">Outline Approved</option>
            <option value="generating">Generating</option>
            <option value="completed">Completed</option>
          </select>
        </div>
      </div>

      {/* Articles List */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        {loading ? (
          <TableSkeleton rows={4} />
        ) : filteredArticles.length === 0 ? (
          <div className="p-6">
            {error ? (
              <EmptyState
                title={
                  permissionDenied
                    ? 'Article Writer Persistence Unavailable'
                    : 'Unable to Load Saved Articles'
                }
                description={error}
                actionLabel={onRetry ? 'Retry Connection' : undefined}
                onAction={onRetry}
              />
            ) : (
              <EmptyState
                title={articles.length === 0 ? 'No SEO Articles Created Yet' : 'No Articles Match Current Filters'}
                description={
                  articles.length === 0
                    ? 'Start your first article by configuring a target keyword, audience, and tone. RankPilot AI will guide you from SEO brief and approved outline to full draft.'
                    : 'Try clearing your search term or switching the website/status filters.'
                }
                actionLabel={articles.length === 0 ? 'Create Your First Article' : undefined}
                onAction={articles.length === 0 ? onCreateNew : undefined}
              />
            )}
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {filteredArticles.map((article) => {
              const site = article.websiteId ? websiteMap.get(article.websiteId) : null;
              const statusInfo = STATUS_META[article.status] || STATUS_META.draft;
              const seoScore = article.seoAnalysis?.overallScore ?? 0;
              const hasBody = Boolean(article.content && article.content.trim().length > 0);
              const isBusy = busyArticleId === article.id;

              return (
                <div
                  key={article.id}
                  className="flex flex-col justify-between gap-4 p-5 transition-colors hover:bg-slate-50/70 md:flex-row md:items-center dark:hover:bg-slate-800/40"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => onOpenArticle(article, hasBody ? 'editor' : 'wizard')}
                        className="truncate text-left font-display text-sm font-bold text-slate-900 hover:text-indigo-600 dark:text-slate-100 dark:hover:text-indigo-400"
                      >
                        {article.title || 'Untitled Article'}
                      </button>
                      <StatusText label={statusInfo.label} tone={statusInfo.tone} />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span>
                        Keyword: <strong className="font-medium text-slate-700 dark:text-slate-200">{article.primaryKeyword}</strong>
                      </span>
                      <span>
                        {getArticleTypeLabel(article.configuration?.articleType || 'blog_post')} ·{' '}
                        {getLanguageLabel(article.configuration?.language || 'en')}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Globe className="h-3 w-3" />
                        {site ? site.domain : 'General'}
                      </span>
                      <span>{(article.wordCount || 0).toLocaleString()} words</span>
                      <span>
                        SEO Score:{' '}
                        <strong
                          className={
                            seoScore >= 80
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : seoScore >= 55
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-700 dark:text-slate-300'
                          }
                        >
                          {seoScore}/100
                        </strong>
                      </span>
                      <span>Updated {formatShortDate(article.updatedAt || article.createdAt)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {hasBody ? (
                      <>
                        <button
                          type="button"
                          onClick={() => onOpenArticle(article, 'editor')}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                          <span>Open Editor</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenArticle(article, 'wizard')}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          <span>Brief/Outline</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onOpenArticle(article, 'wizard')}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Continue Setup</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onExportArticle(article)}
                      disabled={isBusy || !hasBody}
                      title={hasBody ? 'Export Markdown, HTML, or WordPress Draft' : 'Generate or write content before exporting'}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onDuplicateArticle(article)}
                      disabled={isBusy}
                      title="Duplicate Article"
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>

                    {confirmDeleteId === article.id ? (
                      <div className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1 dark:border-red-900/60 dark:bg-red-950/50">
                        <button
                          type="button"
                          onClick={async () => {
                            await onDeleteArticle(article);
                            setConfirmDeleteId(null);
                          }}
                          disabled={isBusy}
                          className="text-xs font-semibold text-red-700 hover:underline dark:text-red-400"
                        >
                          Confirm
                        </button>
                        <span className="text-slate-300 dark:text-slate-600">|</span>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="text-xs text-slate-600 hover:underline dark:text-slate-400"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(article.id)}
                        disabled={isBusy}
                        title="Delete Article"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-red-400 dark:hover:bg-red-950/30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

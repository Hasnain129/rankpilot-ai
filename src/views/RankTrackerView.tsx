import React, { useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Info,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import { EmptyState, ErrorBanner, StatusText } from '../components/ui/DataState';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../lib/apiClient';
import {
  GSC_DEFAULT_DELAY_NOTE,
  adaptLegacySnapshotToHistorical,
  computeGscPositionBuckets,
  computePeriodDelta,
} from '../lib/searchConsole';
import type {
  GscHistoricalSnapshot,
  GscQueryStatusTag,
  GscSnapshot,
  TrackedKeyword,
  Website,
} from '../types';

export interface RankTrackerViewProps {
  websites: Website[];
  trackedKeywords: TrackedKeyword[];
  gscSnapshots: GscSnapshot[];
  historicalSnapshots?: GscHistoricalSnapshot[];
  selectedWebsiteId: string;
  onAddTrackedKeyword: (input: {
    websiteId: string;
    keyword: string;
    targetUrl?: string;
    country: string;
    language: string;
    device: 'desktop' | 'mobile';
  }) => Promise<string>;
  onDeleteTrackedKeyword: (id: string) => Promise<void>;
  onAddWebsitePrompt: () => void;
  onOpenInternalLinking?: (params: { websiteId?: string; url?: string; keyword?: string }) => void;
}

const TRACKER_PAGE_SIZE = 15;

function sourceLabel(src: TrackedKeyword['sourceType']): {
  label: string;
  tone: 'success' | 'info' | 'warning';
} {
  if (src === 'gsc_verified') return { label: 'Verified GSC', tone: 'success' };
  if (src === 'serp_api') return { label: 'SERP API', tone: 'info' };
  return { label: 'Unretrieved', tone: 'warning' };
}

function RankHistoryChart({ keyword }: { keyword: TrackedKeyword }) {
  const validPoints = (keyword.history || []).filter((p) => p.position > 0);
  if (validPoints.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-slate-500">
        No ranked checkpoints recorded yet. Run &ldquo;Sync Verified Rankings&rdquo; with Google Search Console or SERP API to plot positive positions.
      </div>
    );
  }

  const width = 560;
  const height = 180;
  const padL = 36;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const validPositions = validPoints.map((p) => p.position);
  const maxPos = Math.max(10, ...validPositions, 20);
  const getX = (i: number) =>
    validPoints.length <= 1 ? padL + innerW / 2 : padL + (i / (validPoints.length - 1)) * innerW;
  const getY = (pos: number) => {
    const clamped = Math.min(maxPos, Math.max(1, pos));
    return padT + ((clamped - 1) / Math.max(1, maxPos - 1)) * innerH;
  };

  const poly = validPoints.map((p, i) => `${getX(i)},${getY(p.position)}`).join(' ');

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-48 w-full overflow-visible">
      {[1, Math.round(maxPos / 2), maxPos].map((tick) => {
        const y = getY(tick);
        return (
          <g key={tick}>
            <line
              x1={padL}
              y1={y}
              x2={width - padR}
              y2={y}
              stroke="currentColor"
              className="text-slate-200 dark:text-slate-800"
            />
            <text
              x={padL - 6}
              y={y + 3}
              textAnchor="end"
              className="fill-slate-400 font-mono text-xs tabular-nums"
            >
              #{tick}
            </text>
          </g>
        );
      })}
      {validPoints.length > 1 && (
        <polyline
          fill="none"
          stroke="#4f46e5"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={poly}
        />
      )}
      {validPoints.map((p, i) => (
        <g key={p.date + i}>
          <circle
            cx={getX(i)}
            cy={getY(p.position)}
            r={3.5}
            className="fill-indigo-600 stroke-white dark:fill-indigo-400 dark:stroke-slate-900"
            strokeWidth="1.5"
          />
          <text
            x={getX(i)}
            y={height - 6}
            textAnchor="middle"
            className="fill-slate-400 font-mono text-xs tabular-nums"
          >
            {p.date.slice(5)}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function RankTrackerView({
  websites,
  trackedKeywords,
  gscSnapshots,
  historicalSnapshots = [],
  selectedWebsiteId,
  onAddTrackedKeyword,
  onDeleteTrackedKeyword,
  onAddWebsitePrompt,
  onOpenInternalLinking,
}: RankTrackerViewProps) {
  const { gscAccessToken } = useAuth();
  const { toast } = useToast();

  const activeSite =
    (selectedWebsiteId !== 'all' ? websites.find((w) => w.id === selectedWebsiteId) : websites[0]) ||
    null;

  const [keyword, setKeyword] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [country, setCountry] = useState('US');
  const [language, setLanguage] = useState('en');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [adding, setAdding] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedKwId, setSelectedKwId] = useState<string>('');

  // Filtering, Sorting, Pagination & GSC Mover Feed controls
  const [viewMode, setViewMode] = useState<'tracked' | 'gsc_movers'>('tracked');
  const [searchTerm, setSearchTerm] = useState('');
  const [movementFilter, setMovementFilter] = useState<'all' | 'gainers' | 'losers'>('all');
  const [bucketFilter, setBucketFilter] = useState<'all' | 'top3' | 'top10' | '11to20' | '21plus'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | TrackedKeyword['sourceType']>('all');
  const [sortBy, setSortBy] = useState<'position' | 'clicks' | 'impressions' | 'delta'>('position');
  const [currentPage, setCurrentPage] = useState(1);

  const [gscMoverTag, setGscMoverTag] = useState<'all' | GscQueryStatusTag>('all');
  const [gscMoverSearch, setGscMoverSearch] = useState('');

  const scopedKeywords = useMemo(() => {
    if (!activeSite) return [];
    return trackedKeywords.filter((k) => k.websiteId === activeSite.id);
  }, [trackedKeywords, activeSite]);

  const latestHistorical: GscHistoricalSnapshot | null = useMemo(() => {
    if (!activeSite) return null;
    const hist = historicalSnapshots.find((s) => s.websiteId === activeSite.id);
    if (hist) return hist;
    const legacy = gscSnapshots.find((s) => s.websiteId === activeSite.id);
    return legacy ? adaptLegacySnapshotToHistorical(legacy) : null;
  }, [historicalSnapshots, gscSnapshots, activeSite]);

  const latestGscProp = latestHistorical?.propertyUrl || '';

  const filteredTracked = useMemo(() => {
    const qLower = searchTerm.trim().toLowerCase();
    const list = scopedKeywords.filter((kw) => {
      if (qLower && !kw.keyword.toLowerCase().includes(qLower) && !(kw.targetUrl || '').toLowerCase().includes(qLower)) {
        return false;
      }
      if (sourceFilter !== 'all' && kw.sourceType !== sourceFilter) return false;
      const delta =
        kw.previousPosition > 0 && kw.currentPosition > 0
          ? kw.previousPosition - kw.currentPosition
          : 0;
      if (movementFilter === 'gainers' && !(delta > 0)) return false;
      if (movementFilter === 'losers' && !(delta < 0)) return false;
      const pos = kw.currentPosition;
      if (bucketFilter === 'top3' && !(pos > 0 && pos <= 3.4)) return false;
      if (bucketFilter === 'top10' && !(pos > 0 && pos <= 10.4)) return false;
      if (bucketFilter === '11to20' && !(pos > 10.4 && pos <= 20.4)) return false;
      if (bucketFilter === '21plus' && !(pos > 20.4)) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === 'clicks') return (b.clicks || 0) - (a.clicks || 0);
      if (sortBy === 'impressions') return (b.impressions || 0) - (a.impressions || 0);
      if (sortBy === 'delta') {
        const da = a.previousPosition > 0 && a.currentPosition > 0 ? Math.abs(a.previousPosition - a.currentPosition) : 0;
        const db = b.previousPosition > 0 && b.currentPosition > 0 ? Math.abs(b.previousPosition - b.currentPosition) : 0;
        return db - da;
      }
      const pa = a.currentPosition > 0 ? a.currentPosition : 9999;
      const pb = b.currentPosition > 0 ? b.currentPosition : 9999;
      return pa - pb;
    });
  }, [scopedKeywords, searchTerm, sourceFilter, movementFilter, bucketFilter, sortBy]);

  const paginatedTracked = useMemo(() => {
    const start = (currentPage - 1) * TRACKER_PAGE_SIZE;
    return filteredTracked.slice(start, start + TRACKER_PAGE_SIZE);
  }, [filteredTracked, currentPage]);

  const selectedKw =
    scopedKeywords.find((k) => k.id === selectedKwId) || filteredTracked[0] || scopedKeywords[0] || null;

  const trackedBuckets = useMemo(
    () => computeGscPositionBuckets(scopedKeywords.map((k) => ({ position: k.currentPosition }))),
    [scopedKeywords]
  );

  const gscMoversList = useMemo(() => {
    if (!latestHistorical) return [];
    const sLower = gscMoverSearch.trim().toLowerCase();
    return (latestHistorical.topQueries || []).filter((q) => {
      if (gscMoverTag !== 'all' && q.statusTag !== gscMoverTag) return false;
      if (sLower && !q.query.toLowerCase().includes(sLower) && !(q.primaryPage || '').toLowerCase().includes(sLower)) {
        return false;
      }
      return true;
    });
  }, [latestHistorical, gscMoverTag, gscMoverSearch]);

  if (!activeSite) {
    return (
      <EmptyState
        title="Add a website to start tracking rankings"
        description="Track verified Google Search Console positions or authorized SERP API rankings across desktop, mobile, country, and language targets."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyword.trim()) return;
    setAdding(true);
    try {
      const id = await onAddTrackedKeyword({
        websiteId: activeSite.id,
        keyword: keyword.trim(),
        targetUrl: targetUrl.trim() || activeSite.url,
        country,
        language,
        device,
      });
      setKeyword('');
      setTargetUrl('');
      setSelectedKwId(id);
      toast({ title: 'Keyword added to tracker', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Failed to add keyword',
        description: err instanceof Error ? err.message : 'Unable to save keyword.',
        variant: 'error',
      });
    } finally {
      setAdding(false);
    }
  };

  const handleSyncRankings = async () => {
    setError(null);
    if (scopedKeywords.length === 0) return;
    setSyncing(true);
    try {
      const data = await apiFetch<{ updated?: Array<{ id: string }> }>('/api/rank-tracker/check', {
        method: 'POST',
        googleAccessToken: gscAccessToken || undefined,
        body: JSON.stringify({
          websiteId: activeSite.id,
          keywordIds: scopedKeywords.slice(0, 20).map((k) => k.id),
          gscPropertyUrl: latestGscProp || activeSite.url,
        }),
      });
      toast({
        title: `Updated ${data.updated?.length || 0} tracked keyword(s)`,
        description: 'Ranking checkpoints saved to Firestore.',
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to check rankings.';
      setError(msg);
      toast({ title: 'Rank sync failed', description: msg, variant: 'error' });
    } finally {
      setSyncing(false);
    }
  };

  const handlePromoteGscQuery = async (q: { query: string; primaryPage?: string }) => {
    try {
      const id = await onAddTrackedKeyword({
        websiteId: activeSite.id,
        keyword: q.query,
        targetUrl: q.primaryPage || activeSite.url,
        country: 'US',
        language: 'en',
        device: 'desktop',
      });
      setSelectedKwId(id);
      toast({ title: `Added "${q.query}" to Rank Tracker`, variant: 'success' });
    } catch (err) {
      toast({
        title: 'Failed to track query',
        description: err instanceof Error ? err.message : 'Unable to save keyword.',
        variant: 'error',
      });
    }
  };

  const ranked = scopedKeywords.filter((k) => k.currentPosition > 0);
  const avgTrackedPos =
    ranked.length > 0 ? ranked.reduce((s, k) => s + k.currentPosition, 0) / ranked.length : 0;
  const gainersCount = scopedKeywords.filter(
    (k) => k.previousPosition > 0 && k.currentPosition > 0 && k.previousPosition > k.currentPosition
  ).length;
  const losersCount = scopedKeywords.filter(
    (k) => k.previousPosition > 0 && k.currentPosition > 0 && k.currentPosition > k.previousPosition
  ).length;

  const gscPosDelta = computePeriodDelta(
    latestHistorical && latestHistorical.weightedAvgPosition > 0 ? latestHistorical.weightedAvgPosition : null,
    latestHistorical && latestHistorical.prevWeightedAvgPosition && latestHistorical.prevWeightedAvgPosition > 0
      ? latestHistorical.prevWeightedAvgPosition
      : null,
    { lowerIsBetter: true }
  );

  const trackedSetLower = new Set(scopedKeywords.map((k) => k.keyword.toLowerCase()));

  return (
    <div className="space-y-6">
      {/* Data Authenticity & Source Disclosure */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
        <div className="flex items-start gap-2.5 min-w-0">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
          <div>
            <strong>Verified Telemetry Only:</strong> Positions come from Google Search Console (`webmasters.readonly`) or a server-configured `SERP_API_KEY`. {GSC_DEFAULT_DELAY_NOTE} Search volumes, KD, and competitor SERP positions are not fetched or fabricated here.
          </div>
        </div>
        <button
          type="button"
          onClick={handleSyncRankings}
          disabled={syncing || scopedKeywords.length === 0}
          className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          <span>{syncing ? 'Checking Positions...' : 'Sync Verified Rankings'}</span>
        </button>
      </div>

      {/* Add Keyword Form */}
      <form
        onSubmit={handleAdd}
        className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="md:col-span-4">
            <label className="block text-xs font-medium text-slate-500 mb-1">Keyword to Track</label>
            <input
              type="text"
              required
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="e.g. titanium gravel frame"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
          <div className="md:col-span-3">
            <label className="block text-xs font-medium text-slate-500 mb-1">Target URL (optional)</label>
            <input
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder={activeSite.url}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
            />
          </div>
          <div className="md:col-span-1">
            <label className="block text-xs font-medium text-slate-500 mb-1">Country</label>
            <select
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {['US', 'GB', 'CA', 'AU', 'DE', 'FR', 'IN'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="md:col-span-1">
            <label className="block text-xs font-medium text-slate-500 mb-1">Lang</label>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {['en', 'de', 'fr', 'es'].map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </div>
          <div className="md:col-span-1">
            <label className="block text-xs font-medium text-slate-500 mb-1">Device</label>
            <select
              value={device}
              onChange={(e) => setDevice(e.target.value as 'desktop' | 'mobile')}
              className="w-full rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="desktop">Desktop</option>
              <option value="mobile">Mobile</option>
            </select>
          </div>
          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={adding}
              className="flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{adding ? 'Adding...' : 'Track Keyword'}</span>
            </button>
          </div>
        </div>
      </form>

      {error && <ErrorBanner message={error} />}

      {/* Summary & Position Buckets KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Tracked Keywords</div>
          <div className="mt-1 font-mono text-2xl font-semibold tabular-nums">
            {scopedKeywords.length}
          </div>
          <div className="mt-1 text-xs font-mono tabular-nums text-slate-500">
            {ranked.length} ranked · +{gainersCount} gained · -{losersCount} lost
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Tracked Avg Position</div>
          <div className="mt-1 font-mono text-2xl font-semibold tabular-nums">
            {avgTrackedPos > 0 ? `#${avgTrackedPos.toFixed(1)}` : '—'}
          </div>
          <div className="mt-1 text-xs font-mono tabular-nums text-slate-500">
            GSC Property Avg:{' '}
            {latestHistorical && latestHistorical.weightedAvgPosition > 0
              ? `#${latestHistorical.weightedAvgPosition.toFixed(1)}`
              : '—'}
            {gscPosDelta.available && gscPosDelta.absoluteDelta !== null
              ? ` (${gscPosDelta.absoluteDelta > 0 ? `+${gscPosDelta.absoluteDelta.toFixed(1)}` : gscPosDelta.absoluteDelta.toFixed(1)} vs prior)`
              : ''}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Tracked Position Buckets</div>
          <div className="mt-1.5 grid grid-cols-4 gap-1 font-mono text-xs tabular-nums">
            <div>
              <div className="text-slate-400">Top 3</div>
              <div className="font-semibold text-sm">{trackedBuckets.top3}</div>
            </div>
            <div>
              <div className="text-slate-400">4–10</div>
              <div className="font-semibold text-sm">{trackedBuckets.top4to10}</div>
            </div>
            <div>
              <div className="text-slate-400">11–20</div>
              <div className="font-semibold text-sm">{trackedBuckets.top11to20}</div>
            </div>
            <div>
              <div className="text-slate-400">21+</div>
              <div className="font-semibold text-sm">{trackedBuckets.top21to100}</div>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">GSC Query Distribution</div>
          {latestHistorical ? (
            <div className="mt-1.5 grid grid-cols-4 gap-1 font-mono text-xs tabular-nums">
              <div>
                <div className="text-slate-400">Top 3</div>
                <div className="font-semibold text-sm">{latestHistorical.positionBuckets.top3}</div>
              </div>
              <div>
                <div className="text-slate-400">4–10</div>
                <div className="font-semibold text-sm">{latestHistorical.positionBuckets.top4to10}</div>
              </div>
              <div>
                <div className="text-slate-400">11–20</div>
                <div className="font-semibold text-sm">{latestHistorical.positionBuckets.top11to20}</div>
              </div>
              <div>
                <div className="text-slate-400">21+</div>
                <div className="font-semibold text-sm">{latestHistorical.positionBuckets.top21to100}</div>
              </div>
            </div>
          ) : (
            <div className="mt-2 text-xs text-slate-400">Sync Search Console to populate</div>
          )}
        </div>
      </div>

      {/* Mode Switcher: Tracked Keywords vs Verified GSC Movers */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/70">
          <button
            type="button"
            onClick={() => setViewMode('tracked')}
            className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium ${
              viewMode === 'tracked'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            Tracked Keywords ({scopedKeywords.length})
          </button>
          <button
            type="button"
            onClick={() => setViewMode('gsc_movers')}
            className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium ${
              viewMode === 'gsc_movers'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            GSC Verified Queries &amp; Movers ({latestHistorical?.topQueries.length || 0})
          </button>
        </div>
      </div>

      {viewMode === 'tracked' ? (
        scopedKeywords.length === 0 ? (
          <EmptyState
            title="No tracked keywords for this website yet"
            description="Add target keywords above or switch to GSC Verified Queries & Movers to promote live queries."
          />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="lg:col-span-8 rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
              {/* Filter Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
                <input
                  type="search"
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    setCurrentPage(1);
                  }}
                  placeholder="Search keyword or target URL..."
                  className="w-48 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                />
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <select
                    value={movementFilter}
                    onChange={(e) => {
                      setMovementFilter(e.target.value as 'all' | 'gainers' | 'losers');
                      setCurrentPage(1);
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="all">All Movement</option>
                    <option value="gainers">Gainers</option>
                    <option value="losers">Losers</option>
                  </select>
                  <select
                    value={bucketFilter}
                    onChange={(e) => {
                      setBucketFilter(
                        e.target.value as 'all' | 'top3' | 'top10' | '11to20' | '21plus'
                      );
                      setCurrentPage(1);
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="all">All Ranks</option>
                    <option value="top3">Top 3</option>
                    <option value="top10">Top 10</option>
                    <option value="11to20">Pos 11–20</option>
                    <option value="21plus">Pos 21+</option>
                  </select>
                  <select
                    value={sourceFilter}
                    onChange={(e) => {
                      setSourceFilter(e.target.value as 'all' | TrackedKeyword['sourceType']);
                      setCurrentPage(1);
                    }}
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="all">All Sources</option>
                    <option value="gsc_verified">GSC Verified</option>
                    <option value="serp_api">SERP API</option>
                    <option value="unverified">Unretrieved</option>
                  </select>
                  <select
                    value={sortBy}
                    onChange={(e) =>
                      setSortBy(e.target.value as 'position' | 'clicks' | 'impressions' | 'delta')
                    }
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="position">Best Position</option>
                    <option value="delta">Biggest Swing</option>
                    <option value="clicks">GSC Clicks</option>
                    <option value="impressions">GSC Impressions</option>
                  </select>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Keyword</th>
                      <th className="px-4 py-2.5 font-medium">Locale / Device</th>
                      <th className="px-4 py-2.5 font-medium">Source</th>
                      <th className="px-4 py-2.5 font-medium text-right">Position</th>
                      <th className="px-4 py-2.5 font-medium text-right">Best</th>
                      <th className="px-4 py-2.5 font-medium text-right">Delete</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {paginatedTracked.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                          No tracked keywords match these filters.
                        </td>
                      </tr>
                    ) : (
                      paginatedTracked.map((kw) => {
                        const src = sourceLabel(kw.sourceType);
                        const delta =
                          kw.previousPosition > 0 && kw.currentPosition > 0
                            ? kw.previousPosition - kw.currentPosition
                            : 0;
                        const active = selectedKw?.id === kw.id;

                        return (
                          <tr
                            key={kw.id}
                            onClick={() => setSelectedKwId(kw.id)}
                            className={`cursor-pointer ${
                              active
                                ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                            }`}
                          >
                            <td className="px-4 py-3">
                              <div className="font-medium text-slate-900 dark:text-slate-100">{kw.keyword}</div>
                              {kw.targetUrl && (
                                <div className="truncate max-w-[210px] font-mono text-xs text-slate-500">
                                  {kw.targetUrl}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 font-mono text-xs text-slate-600 dark:text-slate-400">
                              {kw.country}/{kw.language} · {kw.device}
                            </td>
                            <td className="px-4 py-3">
                              <StatusText label={src.label} tone={src.tone} />
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              <span className="font-semibold">
                                {kw.currentPosition > 0
                                  ? `#${kw.currentPosition.toFixed(1)}`
                                  : kw.sourceType === 'unverified'
                                  ? 'Unretrieved'
                                  : 'Not Ranked'}
                              </span>
                              {delta !== 0 && (
                                <span
                                  className={`ml-1.5 inline-flex items-center ${
                                    delta > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                                  }`}
                                >
                                  {delta > 0 ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
                                  {Math.abs(delta).toFixed(1)}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-500">
                              {kw.bestPosition > 0 ? `#${kw.bestPosition.toFixed(1)}` : '—'}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <div className="inline-flex items-center justify-end gap-1">
                                {onOpenInternalLinking && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenInternalLinking({
                                        websiteId: kw.websiteId,
                                        url: kw.targetUrl,
                                        keyword: kw.keyword,
                                      });
                                    }}
                                    className="rounded p-1 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400"
                                    title="Open in Internal Linking Automation"
                                    aria-label="Open in Internal Linking"
                                  >
                                    <Link2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={async (e) => {
                                    e.stopPropagation();
                                    await onDeleteTrackedKeyword(kw.id);
                                    toast({ title: 'Keyword removed', variant: 'info' });
                                  }}
                                  className="rounded p-1 text-slate-400 hover:text-red-600"
                                  aria-label="Delete keyword"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {filteredTracked.length > TRACKER_PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-xs text-slate-500 dark:border-slate-800">
                  <span>
                    Showing {(currentPage - 1) * TRACKER_PAGE_SIZE + 1}–
                    {Math.min(currentPage * TRACKER_PAGE_SIZE, filteredTracked.length)} of {filteredTracked.length}
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={currentPage <= 1}
                      onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                      className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Prev
                    </button>
                    <button
                      type="button"
                      disabled={currentPage * TRACKER_PAGE_SIZE >= filteredTracked.length}
                      onClick={() => setCurrentPage((p) => p + 1)}
                      className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Selected Keyword Detail & Trend Chart */}
            <div className="lg:col-span-4 rounded-xl border border-slate-200 bg-white p-5 space-y-3 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="font-display text-sm font-semibold truncate">
                  {selectedKw ? selectedKw.keyword : 'Position History'}
                </h3>
              </div>
              {selectedKw && (
                <>
                  <div className="space-y-1 text-xs text-slate-500 dark:text-slate-400">
                    {selectedKw.targetUrl && (
                      <div className="truncate font-mono">{selectedKw.targetUrl}</div>
                    )}
                    {selectedKw.clicks > 0 || selectedKw.impressions > 0 ? (
                      <div className="font-mono tabular-nums">
                        GSC: {selectedKw.clicks.toLocaleString()} clicks ·{' '}
                        {selectedKw.impressions.toLocaleString()} impressions
                      </div>
                    ) : (
                      <div>Position checkpoint trajectory (#1 at top)</div>
                    )}
                  </div>
                  <RankHistoryChart keyword={selectedKw} />
                </>
              )}
            </div>
          </div>
        )
      ) : !latestHistorical ? (
        <EmptyState
          title="No verified Search Console query history yet"
          description="Sync Search Console in the Search Console view to inspect live Gainers, Losers, New, and Missing Recent queries."
        />
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <input
              type="search"
              value={gscMoverSearch}
              onChange={(e) => setGscMoverSearch(e.target.value)}
              placeholder="Filter GSC queries..."
              className="w-60 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
            />
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'gainer', label: 'Gainers' },
                  { id: 'loser', label: 'Losers' },
                  { id: 'new', label: 'New' },
                  { id: 'missing_recent', label: 'Missing Recent' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setGscMoverTag(f.id)}
                  className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${
                    gscMoverTag === f.id
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">GSC Query</th>
                  <th className="px-4 py-2.5 font-medium">Tag</th>
                  <th className="px-4 py-2.5 font-medium text-right">Clicks</th>
                  <th className="px-4 py-2.5 font-medium text-right">Impressions</th>
                  <th className="px-4 py-2.5 font-medium text-right">Position</th>
                  <th className="px-4 py-2.5 font-medium text-right">Pos Delta</th>
                  <th className="px-4 py-2.5 font-medium text-right">Track</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {gscMoversList.slice(0, 40).map((q) => {
                  const alreadyTracked = trackedSetLower.has(q.query.toLowerCase());
                  return (
                    <tr key={`${q.query}:${q.statusTag}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{q.query}</div>
                        {q.primaryPage && (
                          <div className="truncate max-w-xs font-mono text-xs text-slate-500">
                            {q.primaryPage}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 capitalize font-medium text-slate-600 dark:text-slate-300">
                        {q.statusTag.replace('_', ' ')}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">{q.clicks.toLocaleString()}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">{q.impressions.toLocaleString()}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold">
                        {q.position > 0 ? `#${q.position.toFixed(1)}` : '—'}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        {q.positionDelta !== null ? (
                          <span
                            className={
                              q.positionDelta > 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : q.positionDelta < 0
                                ? 'text-red-600 dark:text-red-400'
                                : 'text-slate-500'
                            }
                          >
                            {q.positionDelta > 0 ? `+${q.positionDelta.toFixed(1)}` : q.positionDelta.toFixed(1)}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {alreadyTracked ? (
                          <span className="text-xs text-slate-400">Tracked</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handlePromoteGscQuery(q)}
                            className="whitespace-nowrap rounded border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            Track Keyword
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart2,
  Bell,
  CheckCircle2,
  Download,
  ExternalLink,
  Filter,
  Info,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';
import { DualTrendChart } from '../components/charts/AnalyticsCharts';
import { EmptyState, ErrorBanner, StatusText } from '../components/ui/DataState';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../lib/apiClient';
import {
  DEFAULT_GSC_OPPORTUNITY_THRESHOLDS,
  GSC_DEFAULT_DELAY_NOTE,
  adaptLegacySnapshotToHistorical,
  aggregateGscDailySeries,
  buildGscPerformanceCsv,
  computePeriodDelta,
  detectGscOpportunities,
  normalizeGscThresholds,
} from '../lib/searchConsole';
import type {
  AnalyticsSnapshot,
  GscAlertStatus,
  GscChartGranularity,
  GscDatePreset,
  GscDimensionFilters,
  GscHistoricalSnapshot,
  GscOpportunity,
  GscOpportunityThresholds,
  GscOpportunityType,
  GscPerformanceAlert,
  GscPropertyMapping,
  GscQueryStatusTag,
  GscSearchType,
  GscSnapshot,
  NavSection,
  Website,
} from '../types';

export interface SearchConsoleViewProps {
  websites: Website[];
  gscSnapshots: GscSnapshot[];
  historicalSnapshots?: GscHistoricalSnapshot[];
  propertyMappings?: GscPropertyMapping[];
  alerts?: GscPerformanceAlert[];
  analyticsSnapshots?: AnalyticsSnapshot[];
  monitoringLoading?: boolean;
  monitoringError?: string | null;
  monitoringPermissionDenied?: boolean;
  onRetryMonitoring?: () => void;
  onMappingSaved?: (mapping: GscPropertyMapping) => void;
  onSyncCompleted?: (payload: {
    snapshot: GscHistoricalSnapshot;
    mapping: GscPropertyMapping | null;
    alerts: GscPerformanceAlert[];
  }) => void;
  onAlertUpdated?: (alert: GscPerformanceAlert) => void;
  selectedWebsiteId: string;
  onAddWebsitePrompt: () => void;
  onOptimizeUrl: (url: string, websiteId: string, query?: string) => void;
  onTrackKeyword: (keyword: string, url: string, websiteId: string) => Promise<void>;
  onAuditUrl?: (url: string, websiteId: string) => void;
  onWriteArticle?: (keyword: string, url: string, websiteId: string) => void;
  onOpenContentManagement?: (websiteId: string) => void;
  onOpenContentRefresh?: (params: {
    websiteId: string;
    url: string;
    keyword?: string;
    title?: string;
  }) => void;
  onOpenInternalLinking?: (params: { websiteId?: string; url?: string; keyword?: string }) => void;
  onNavigateToSection?: (section: NavSection) => void;
}

interface GscSiteEntry {
  siteUrl: string;
  permissionLevel: string;
}

interface UrlInspectionResult {
  verdict: string;
  coverageState: string;
  indexingState: string;
  lastCrawlTime: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
}

interface PendingHandoff {
  targetModule:
    | 'on-page-seo'
    | 'website-audit'
    | 'article-writer'
    | 'content-management'
    | 'content-calendar'
    | 'content-refresh'
    | 'internal-linking'
    | 'content-gap'
    | 'rank-tracker';
  title: string;
  description: string;
  url?: string;
  keyword?: string;
}

const PAGE_SIZE = 15;

function isoDateDaysAgoUtc(days: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function normalizeUrlPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return rawUrl.trim().replace(/\/+$/, '') || '/';
  }
}

function freshnessLabel(freshness: GscHistoricalSnapshot['dataFreshness']): {
  label: string;
  tone: 'success' | 'info' | 'warning' | 'danger';
} {
  switch (freshness) {
    case 'fresh':
      return { label: 'Fresh telemetry', tone: 'success' };
    case 'delayed_normal':
      return { label: 'GSC standard 2–3d lag', tone: 'info' };
    case 'partial':
      return { label: 'Partial sync (some breakdowns missing)', tone: 'warning' };
    case 'stale':
      return { label: 'Stale (>7d since sync)', tone: 'warning' };
  }
}

function queryTagText(tag: GscQueryStatusTag): { label: string; className: string } {
  switch (tag) {
    case 'gainer':
      return { label: 'Gainer', className: 'text-emerald-700 dark:text-emerald-400' };
    case 'loser':
      return { label: 'Loser', className: 'text-red-700 dark:text-red-400' };
    case 'new':
      return { label: 'New', className: 'text-indigo-700 dark:text-indigo-400' };
    case 'missing_recent':
      return { label: 'Missing Recent', className: 'text-amber-700 dark:text-amber-400' };
    default:
      return { label: 'Stable', className: 'text-slate-500 dark:text-slate-400' };
  }
}

export function SearchConsoleView({
  websites,
  gscSnapshots,
  historicalSnapshots = [],
  propertyMappings = [],
  alerts = [],
  analyticsSnapshots = [],
  monitoringLoading = false,
  monitoringError = null,
  monitoringPermissionDenied = false,
  onRetryMonitoring,
  onMappingSaved,
  onSyncCompleted,
  onAlertUpdated,
  selectedWebsiteId,
  onAddWebsitePrompt,
  onOptimizeUrl,
  onTrackKeyword,
  onAuditUrl,
  onWriteArticle,
  onOpenContentManagement,
  onOpenContentRefresh,
  onOpenInternalLinking,
  onNavigateToSection,
}: SearchConsoleViewProps) {
  const { gscAccessToken, connectGoogleSearchConsole, clearGscToken } = useAuth();
  const { toast } = useToast();

  const activeSite =
    (selectedWebsiteId !== 'all' ? websites.find((w) => w.id === selectedWebsiteId) : websites[0]) ||
    null;

  const [connectingOauth, setConnectingOauth] = useState(false);
  const [gscSites, setGscSites] = useState<GscSiteEntry[]>([]);
  const [selectedProperty, setSelectedProperty] = useState('');
  const [savingMapping, setSavingMapping] = useState(false);

  // Sync configuration
  const [datePreset, setDatePreset] = useState<GscDatePreset>('28d');
  const [customStart, setCustomStart] = useState(() => isoDateDaysAgoUtc(30));
  const [customEnd, setCustomEnd] = useState(() => isoDateDaysAgoUtc(2));
  const [searchType, setSearchType] = useState<GscSearchType>('web');
  const [includeYoy, setIncludeYoy] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [filters, setFilters] = useState<GscDimensionFilters>({
    country: '',
    device: '',
    queryContains: '',
    pageContains: '',
  });
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSyncNote, setLastSyncNote] = useState<string | null>(null);

  // Visualization & tables state
  const [activeTab, setActiveTab] = useState<
    'overview' | 'queries' | 'pages' | 'opportunities' | 'alerts'
  >('overview');
  const [chartGranularity, setChartGranularity] = useState<GscChartGranularity>('daily');
  const [chartMode, setChartMode] = useState<'traffic' | 'efficiency'>('traffic');

  // Queries controls
  const [querySearch, setQuerySearch] = useState('');
  const [queryTagFilter, setQueryTagFilter] = useState<'all' | GscQueryStatusTag>('all');
  const [querySort, setQuerySort] = useState<'impressions' | 'clicks' | 'ctr' | 'position' | 'delta'>('impressions');
  const [queryPageNum, setQueryPageNum] = useState(1);

  // Pages controls
  const [pageSearch, setPageSearch] = useState('');
  const [pageSort, setPageSort] = useState<'clicks' | 'impressions' | 'ctr' | 'position'>('clicks');
  const [pageNum, setPageNum] = useState(1);

  // Opportunities controls
  const [oppFilter, setOppFilter] = useState<'all' | GscOpportunityType>('all');
  const [showThresholdConfig, setShowThresholdConfig] = useState(false);
  const [thresholds, setThresholds] = useState<GscOpportunityThresholds>(
    DEFAULT_GSC_OPPORTUNITY_THRESHOLDS
  );

  // Alerts controls
  const [alertFilter, setAlertFilter] = useState<'active' | 'all' | 'dismissed' | 'resolved'>('active');
  const [updatingAlertId, setUpdatingAlertId] = useState<string | null>(null);

  // URL Indexing Inspection
  const [inspectUrl, setInspectUrl] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectionResult, setInspectionResult] = useState<UrlInspectionResult | null>(null);

  // Confirmation-gated cross-module handoff
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoff | null>(null);

  const siteMapping = useMemo(
    () => (activeSite ? propertyMappings.find((m) => m.websiteId === activeSite.id) || null : null),
    [propertyMappings, activeSite]
  );

  const scopedHistorical = useMemo(() => {
    if (!activeSite) return [];
    return historicalSnapshots.filter((s) => s.websiteId === activeSite.id);
  }, [historicalSnapshots, activeSite]);

  const scopedLegacy = useMemo(() => {
    if (!activeSite) return [];
    return gscSnapshots.filter((s) => s.websiteId === activeSite.id);
  }, [gscSnapshots, activeSite]);

  const activeSnapshot: GscHistoricalSnapshot | null = useMemo(() => {
    if (scopedHistorical.length > 0) {
      const latest = scopedHistorical[0];
      const syncedMs = Date.parse(latest.syncedAt || '');
      const isStale =
        Number.isFinite(syncedMs) &&
        Date.now() - syncedMs > 7 * 86_400_000 &&
        latest.dataFreshness !== 'partial';
      return isStale ? { ...latest, dataFreshness: 'stale' } : latest;
    }
    if (scopedLegacy.length > 0) {
      return adaptLegacySnapshotToHistorical(scopedLegacy[0]);
    }
    return null;
  }, [scopedHistorical, scopedLegacy]);

  const scopedAlerts = useMemo(() => {
    if (!activeSite) return [];
    return alerts.filter((a) => a.websiteId === activeSite.id);
  }, [alerts, activeSite]);

  const activeAlertsCount = useMemo(
    () =>
      scopedAlerts.filter(
        (a) => a.status === 'unread' || a.status === 'read' || a.status === 'acknowledged'
      ).length,
    [scopedAlerts]
  );

  const latestGa4 = useMemo(() => {
    if (!activeSite) return null;
    return analyticsSnapshots.find((a) => a.websiteId === activeSite.id) || null;
  }, [analyticsSnapshots, activeSite]);

  const ga4PageMap = useMemo(() => {
    const map = new Map<string, { sessions: number; conversions: number }>();
    for (const p of latestGa4?.topLandingPages || []) {
      const path = normalizeUrlPath(p.page).toLowerCase();
      const prev = map.get(path) || { sessions: 0, conversions: 0 };
      map.set(path, {
        sessions: prev.sessions + (p.sessions || 0),
        conversions: prev.conversions + (p.conversions || 0),
      });
    }
    return map;
  }, [latestGa4]);

  // Reset property URL & inspect target cleanly when switching websites (fixes stale cross-site property bug)
  useEffect(() => {
    if (!activeSite) {
      setSelectedProperty('');
      setInspectUrl('');
      return;
    }
    const domainMatch = gscSites.find((s) =>
      s.siteUrl.toLowerCase().includes(activeSite.domain.toLowerCase())
    );
    const preferred =
      siteMapping?.propertyUrl ||
      scopedHistorical[0]?.propertyUrl ||
      scopedLegacy[0]?.propertyUrl ||
      domainMatch?.siteUrl ||
      '';
    setSelectedProperty(preferred);
    if (siteMapping?.defaultSearchType) {
      setSearchType(siteMapping.defaultSearchType);
    }
    setInspectUrl(activeSite.url || '');
    setInspectionResult(null);
    setQueryPageNum(1);
    setPageNum(1);
    setError(null);
  }, [activeSite?.id, siteMapping?.propertyUrl, scopedHistorical, scopedLegacy, gscSites]);

  // Auto-load verified Search Console properties when OAuth token is present
  useEffect(() => {
    if (!gscAccessToken) return;
    let cancelled = false;
    (async () => {
      try {
        const data = await apiFetch<{ siteEntry?: GscSiteEntry[] }>('/api/gsc/sites', {
          method: 'POST',
          googleAccessToken: gscAccessToken,
        });
        if (!cancelled && Array.isArray(data.siteEntry)) {
          setGscSites(data.siteEntry);
          if (activeSite && !selectedProperty && data.siteEntry[0]?.siteUrl) {
            const domainMatch = data.siteEntry.find((s) =>
              s.siteUrl.toLowerCase().includes(activeSite.domain.toLowerCase())
            );
            setSelectedProperty(domainMatch?.siteUrl || data.siteEntry[0].siteUrl);
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.toLowerCase().includes('401')) {
          clearGscToken();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gscAccessToken, activeSite, selectedProperty, clearGscToken]);

  const chartPoints = useMemo(() => {
    if (!activeSnapshot) return [];
    const series = aggregateGscDailySeries(activeSnapshot.dailySeries || [], chartGranularity);
    if (chartMode === 'traffic') {
      return series.map((d) => ({
        label: d.label,
        primary: d.clicks,
        secondary: d.impressions,
      }));
    }
    return series.map((d) => ({
      label: d.label,
      primary: d.ctr,
      secondary: d.position,
    }));
  }, [activeSnapshot, chartGranularity, chartMode]);

  const opportunities = useMemo(() => {
    if (!activeSnapshot) return [];
    return detectGscOpportunities(activeSnapshot, normalizeGscThresholds(thresholds));
  }, [activeSnapshot, thresholds]);

  const filteredOpportunities = useMemo(
    () =>
      oppFilter === 'all' ? opportunities : opportunities.filter((o) => o.type === oppFilter),
    [opportunities, oppFilter]
  );

  const filteredQueries = useMemo(() => {
    if (!activeSnapshot) return [];
    const qLower = querySearch.trim().toLowerCase();
    const list = (activeSnapshot.topQueries || []).filter((row) => {
      if (queryTagFilter !== 'all' && row.statusTag !== queryTagFilter) return false;
      if (qLower) {
        return (
          row.query.toLowerCase().includes(qLower) ||
          (row.primaryPage || '').toLowerCase().includes(qLower)
        );
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (querySort === 'clicks') return b.clicks - a.clicks;
      if (querySort === 'ctr') return b.ctr - a.ctr;
      if (querySort === 'position') {
        const ap = a.position > 0 ? a.position : 999;
        const bp = b.position > 0 ? b.position : 999;
        return ap - bp;
      }
      if (querySort === 'delta') {
        return Math.abs(b.positionDelta || 0) - Math.abs(a.positionDelta || 0);
      }
      return b.impressions - a.impressions;
    });
  }, [activeSnapshot, querySearch, queryTagFilter, querySort]);

  const paginatedQueries = useMemo(() => {
    const start = (queryPageNum - 1) * PAGE_SIZE;
    return filteredQueries.slice(start, start + PAGE_SIZE);
  }, [filteredQueries, queryPageNum]);

  const filteredPages = useMemo(() => {
    if (!activeSnapshot) return [];
    const sLower = pageSearch.trim().toLowerCase();
    const list = (activeSnapshot.topPages || []).filter(
      (row) =>
        !sLower ||
        row.page.toLowerCase().includes(sLower) ||
        row.topQueries.some((tq) => tq.query.toLowerCase().includes(sLower))
    );
    return [...list].sort((a, b) => {
      if (pageSort === 'impressions') return b.impressions - a.impressions;
      if (pageSort === 'ctr') return b.ctr - a.ctr;
      if (pageSort === 'position') {
        const ap = a.position > 0 ? a.position : 999;
        const bp = b.position > 0 ? b.position : 999;
        return ap - bp;
      }
      return b.clicks - a.clicks;
    });
  }, [activeSnapshot, pageSearch, pageSort]);

  const paginatedPages = useMemo(() => {
    const start = (pageNum - 1) * PAGE_SIZE;
    return filteredPages.slice(start, start + PAGE_SIZE);
  }, [filteredPages, pageNum]);

  const visibleAlerts = useMemo(() => {
    return scopedAlerts.filter((al) => {
      if (alertFilter === 'active') {
        return al.status === 'unread' || al.status === 'read' || al.status === 'acknowledged';
      }
      if (alertFilter === 'dismissed') return al.status === 'dismissed';
      if (alertFilter === 'resolved') return al.status === 'resolved';
      return true;
    });
  }, [scopedAlerts, alertFilter]);

  if (!activeSite) {
    return (
      <EmptyState
        title="Add a website to connect Google Search Console"
        description="Bind a verified Search Console property via Google OAuth to track clicks, impressions, weighted CTR, weighted average position, landing page trends, and evidence-backed SEO opportunities."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  const handleConnectGoogle = async () => {
    setError(null);
    setConnectingOauth(true);
    try {
      await connectGoogleSearchConsole();
      toast({
        title: 'Google Search Console authorized',
        description: 'Select a verified property below to bind and sync Search Console data.',
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google OAuth sign-in failed.';
      setError(msg);
      toast({ title: 'OAuth connection failed', description: msg, variant: 'error' });
    } finally {
      setConnectingOauth(false);
    }
  };

  const handleSaveMapping = async () => {
    if (!selectedProperty.trim()) {
      setError('Select or enter a verified Search Console property URL first.');
      return;
    }
    setError(null);
    setSavingMapping(true);
    try {
      const matched = gscSites.find(
        (s) => s.siteUrl.toLowerCase() === selectedProperty.trim().toLowerCase()
      );
      const res = await apiFetch<{ mapping: GscPropertyMapping }>('/api/gsc/mappings', {
        method: 'PUT',
        googleAccessToken: gscAccessToken || undefined,
        body: JSON.stringify({
          websiteId: activeSite.id,
          propertyUrl: selectedProperty.trim(),
          permissionLevel: matched?.permissionLevel || siteMapping?.permissionLevel || '',
          defaultSearchType: searchType,
          ...(siteMapping?.revision !== undefined ? { expectedRevision: siteMapping.revision } : {}),
          ...(siteMapping?.updateTime ? { expectedUpdateTime: siteMapping.updateTime } : {}),
        }),
      });
      if (res.mapping) {
        onMappingSaved?.(res.mapping);
      }
      toast({
        title: 'Search Console property linked',
        description: `${selectedProperty.trim()} bound to ${activeSite.domain}.`,
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to save property mapping.';
      setError(msg);
      toast({ title: 'Mapping save failed', description: msg, variant: 'error' });
    } finally {
      setSavingMapping(false);
    }
  };

  const handleSyncPerformance = async (forceRefresh = false) => {
    setError(null);
    setLastSyncNote(null);
    if (!gscAccessToken) {
      setError('Authorize Google Search Console OAuth first.');
      return;
    }
    if (!selectedProperty.trim()) {
      setError('Select or enter a verified Search Console property URL.');
      return;
    }
    setSyncing(true);
    try {
      const matched = gscSites.find(
        (s) => s.siteUrl.toLowerCase() === selectedProperty.trim().toLowerCase()
      );
      const res = await apiFetch<{
        cached: boolean;
        snapshot: GscHistoricalSnapshot;
        mapping: GscPropertyMapping | null;
        alerts: GscPerformanceAlert[];
      }>('/api/gsc/sync', {
        method: 'POST',
        googleAccessToken: gscAccessToken,
        body: JSON.stringify({
          websiteId: activeSite.id,
          propertyUrl: selectedProperty.trim(),
          permissionLevel: matched?.permissionLevel || siteMapping?.permissionLevel || '',
          datePreset,
          ...(datePreset === 'custom' ? { startDate: customStart, endDate: customEnd } : {}),
          searchType,
          includeYoy,
          filters,
          forceRefresh,
        }),
      });
      onSyncCompleted?.({
        snapshot: res.snapshot,
        mapping: res.mapping,
        alerts: res.alerts || [],
      });
      setLastSyncNote(
        res.cached
          ? 'Returned recent cached Search Console snapshot (cooldown active; use Force Refresh to bypass).'
          : res.snapshot.dataFreshness === 'partial'
          ? `Synced core telemetry with partial warnings (${res.snapshot.partialWarnings.length}).`
          : `Synced ${res.snapshot.totalClicks.toLocaleString()} clicks · ${res.snapshot.totalImpressions.toLocaleString()} impressions.`
      );
      toast({
        title: res.cached ? 'Loaded cached GSC snapshot' : 'Search Console monitoring synced',
        description: `${res.snapshot.dateRangeStart} → ${res.snapshot.dateRangeEnd} · ${res.snapshot.totalClicks.toLocaleString()} clicks`,
        variant: res.snapshot.dataFreshness === 'partial' ? 'info' : 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'GSC sync error.';
      if (msg.toLowerCase().includes('401') || msg.toLowerCase().includes('invalid credentials')) {
        clearGscToken();
      }
      setError(msg);
      toast({ title: 'Sync failed', description: msg, variant: 'error' });
    } finally {
      setSyncing(false);
    }
  };

  const handleInspectUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gscAccessToken || !selectedProperty || !inspectUrl.trim()) return;
    setInspecting(true);
    setError(null);
    try {
      const data = await apiFetch<UrlInspectionResult>('/api/gsc/inspect', {
        method: 'POST',
        googleAccessToken: gscAccessToken,
        body: JSON.stringify({
          inspectionUrl: inspectUrl.trim(),
          siteUrl: selectedProperty.trim(),
        }),
      });
      setInspectionResult(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'URL inspection failed.';
      setError(msg);
      toast({ title: 'Inspection failed', description: msg, variant: 'error' });
    } finally {
      setInspecting(false);
    }
  };

  const handleUpdateAlertStatus = async (alert: GscPerformanceAlert, nextStatus: GscAlertStatus) => {
    setUpdatingAlertId(alert.id);
    try {
      const res = await apiFetch<{ alert: GscPerformanceAlert }>(
        `/api/gsc/alerts/${encodeURIComponent(alert.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            status: nextStatus,
            expectedRevision: alert.revision,
            ...(alert.updateTime ? { expectedUpdateTime: alert.updateTime } : {}),
          }),
        }
      );
      if (res.alert) {
        onAlertUpdated?.(res.alert);
      }
      toast({ title: `Alert marked ${nextStatus}`, variant: 'info' });
    } catch (err) {
      toast({
        title: 'Failed to update alert',
        description: err instanceof Error ? err.message : 'Alert update failed.',
        variant: 'error',
      });
    } finally {
      setUpdatingAlertId(null);
    }
  };

  const handleExportCsv = () => {
    if (!activeSnapshot) return;
    const csv = buildGscPerformanceCsv({
      scopeLabel: `${activeSite.name} (${activeSite.domain})`,
      snapshot: activeSnapshot,
      opportunities,
      alerts: scopedAlerts,
    });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rankpilot-gsc-${activeSite.domain}-${activeSnapshot.dateRangeEnd}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const executeHandoff = () => {
    if (!pendingHandoff) return;
    const h = pendingHandoff;
    setPendingHandoff(null);
    if (h.targetModule === 'on-page-seo') {
      onOptimizeUrl(h.url || activeSite.url, activeSite.id, h.keyword);
      return;
    }
    if (h.targetModule === 'website-audit') {
      if (onAuditUrl) {
        onAuditUrl(h.url || activeSite.url, activeSite.id);
      } else {
        onNavigateToSection?.('website-audit');
      }
      return;
    }
    if (h.targetModule === 'article-writer') {
      if (onWriteArticle) {
        onWriteArticle(h.keyword || h.title, h.url || activeSite.url, activeSite.id);
      } else {
        onNavigateToSection?.('article-writer');
      }
      return;
    }
    if (h.targetModule === 'content-management') {
      if (onOpenContentManagement) {
        onOpenContentManagement(activeSite.id);
      } else {
        onNavigateToSection?.('content-management');
      }
      return;
    }
    if (h.targetModule === 'content-refresh') {
      if (onOpenContentRefresh) {
        onOpenContentRefresh({
          websiteId: activeSite.id,
          url: h.url || activeSite.url,
          keyword: h.keyword,
          title: h.title,
        });
      } else {
        onNavigateToSection?.('content-refresh');
      }
      return;
    }
    if (h.targetModule === 'internal-linking') {
      if (onOpenInternalLinking) {
        onOpenInternalLinking({
          websiteId: activeSite.id,
          url: h.url || activeSite.url,
          keyword: h.keyword,
        });
      } else {
        onNavigateToSection?.('internal-linking');
      }
      return;
    }
    if (h.targetModule === 'content-calendar') {
      onNavigateToSection?.('content-calendar');
      return;
    }
    if (h.targetModule === 'content-gap') {
      onNavigateToSection?.('content-gap');
      return;
    }
    if (h.targetModule === 'rank-tracker') {
      if (h.keyword) {
        void onTrackKeyword(h.keyword, h.url || activeSite.url, activeSite.id);
      } else {
        onNavigateToSection?.('rank-tracker');
      }
    }
  };

  const clicksDelta = computePeriodDelta(activeSnapshot?.totalClicks, activeSnapshot?.prevClicks);
  const imprDelta = computePeriodDelta(activeSnapshot?.totalImpressions, activeSnapshot?.prevImpressions);
  const ctrDelta = computePeriodDelta(activeSnapshot?.weightedCtr, activeSnapshot?.prevWeightedCtr);
  const posDelta = computePeriodDelta(
    activeSnapshot && activeSnapshot.weightedAvgPosition > 0 ? activeSnapshot.weightedAvgPosition : null,
    activeSnapshot && activeSnapshot.prevWeightedAvgPosition && activeSnapshot.prevWeightedAvgPosition > 0
      ? activeSnapshot.prevWeightedAvgPosition
      : null,
    { lowerIsBetter: true }
  );
  const yoyClicksDelta = computePeriodDelta(activeSnapshot?.totalClicks, activeSnapshot?.yoyClicks);
  const yoyImprDelta = computePeriodDelta(activeSnapshot?.totalImpressions, activeSnapshot?.yoyImpressions);

  const freshnessMeta = activeSnapshot ? freshnessLabel(activeSnapshot.dataFreshness) : null;

  return (
    <div className="space-y-6">
      {/* Isolated Firestore permission notice if Phase 2.2 collections aren't deployed yet */}
      {monitoringError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <div className="font-semibold">
                {monitoringPermissionDenied
                  ? 'Advanced Search Console Monitoring Storage Unavailable'
                  : 'Search Console History Sync Warning'}
              </div>
              <div className="mt-0.5 text-amber-800 dark:text-amber-300">{monitoringError}</div>
            </div>
          </div>
          {onRetryMonitoring && (
            <button
              type="button"
              onClick={onRetryMonitoring}
              className="whitespace-nowrap shrink-0 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-50 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-200"
            >
              Retry Load
            </button>
          )}
        </div>
      )}

      {/* OAuth, Property Binding, and Sync Controls */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Google Search Console ({activeSite.domain})
              </h2>
              {siteMapping && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">{siteMapping.propertyUrl}</span>
                  {siteMapping.permissionLevel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{siteMapping.permissionLevel}</span>
                    </>
                  )}
                </>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {GSC_DEFAULT_DELAY_NOTE}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StatusText
              label={gscAccessToken ? 'OAuth Connected' : 'OAuth Not Connected'}
              tone={gscAccessToken ? 'success' : 'neutral'}
            />
            {activeSnapshot && (
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export CSV</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleConnectGoogle}
              disabled={connectingOauth}
              className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {connectingOauth ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              <span>{gscAccessToken ? 'Re-authorize Google' : 'Connect Google Search Console'}</span>
            </button>
          </div>
        </div>

        {/* Property selector + Sync parameters */}
        <div className="grid grid-cols-1 gap-3 border-t border-slate-200 pt-4 md:grid-cols-12 dark:border-slate-800">
          <div className="md:col-span-4">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
              Verified Search Console Property
            </label>
            <div className="flex gap-1.5">
              {gscSites.length > 0 ? (
                <select
                  value={selectedProperty}
                  onChange={(e) => setSelectedProperty(e.target.value)}
                  className="w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="">Select verified property...</option>
                  {gscSites.map((s) => (
                    <option key={s.siteUrl} value={s.siteUrl}>
                      {s.siteUrl} ({s.permissionLevel})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={selectedProperty}
                  onChange={(e) => setSelectedProperty(e.target.value)}
                  placeholder="sc-domain:example.com or https://example.com/"
                  className="w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                />
              )}
              <button
                type="button"
                onClick={handleSaveMapping}
                disabled={savingMapping || !selectedProperty.trim()}
                title="Bind selected Search Console property to this website"
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 px-2.5 py-2 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                {savingMapping ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
                <span>Bind</span>
              </button>
            </div>
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
              Date Range
            </label>
            <select
              value={datePreset}
              onChange={(e) => setDatePreset(e.target.value as GscDatePreset)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="7d">Last 7 Days</option>
              <option value="28d">Last 28 Days</option>
              <option value="90d">Last 90 Days</option>
              <option value="custom">Custom Range</option>
            </select>
          </div>

          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
              Search Type
            </label>
            <select
              value={searchType}
              onChange={(e) => setSearchType(e.target.value as GscSearchType)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="web">Web Search</option>
              <option value="image">Image Search</option>
              <option value="video">Video Search</option>
              <option value="news">News Search</option>
            </select>
          </div>

          <div className="md:col-span-4 flex flex-wrap items-end gap-2">
            <label className="inline-flex items-center gap-1.5 px-2 py-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={includeYoy}
                onChange={(e) => setIncludeYoy(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-600"
              />
              <span className="whitespace-nowrap">Compare YoY</span>
            </label>
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              <Filter className="h-3.5 w-3.5" />
              <span>Filters</span>
            </button>
            <button
              type="button"
              onClick={() => handleSyncPerformance(false)}
              disabled={syncing || !gscAccessToken}
              className="inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
            >
              {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              <span>{syncing ? 'Syncing...' : 'Sync Search Console'}</span>
            </button>
            {activeSnapshot && gscAccessToken && (
              <button
                type="button"
                onClick={() => handleSyncPerformance(true)}
                disabled={syncing}
                title="Bypass cooldown cache and force live GSC refresh"
                className="whitespace-nowrap shrink-0 rounded-lg border border-slate-300 px-2.5 py-2 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                Force
              </button>
            )}
          </div>
        </div>

        {/* Custom dates & dimension filters */}
        {(datePreset === 'custom' || showFilters) && (
          <div className="grid grid-cols-1 gap-3 border-t border-slate-200 pt-3 sm:grid-cols-2 lg:grid-cols-6 dark:border-slate-800">
            {datePreset === 'custom' && (
              <>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Start Date</label>
                  <input
                    type="date"
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">End Date</label>
                  <input
                    type="date"
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
              </>
            )}
            {showFilters && (
              <>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Country Code</label>
                  <input
                    type="text"
                    value={filters.country}
                    onChange={(e) => setFilters((f) => ({ ...f, country: e.target.value.toUpperCase() }))}
                    placeholder="e.g. USA"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Device</label>
                  <select
                    value={filters.device}
                    onChange={(e) =>
                      setFilters((f) => ({
                        ...f,
                        device: e.target.value as GscDimensionFilters['device'],
                      }))
                    }
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="">All Devices</option>
                    <option value="DESKTOP">Desktop</option>
                    <option value="MOBILE">Mobile</option>
                    <option value="TABLET">Tablet</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Query Contains</label>
                  <input
                    type="text"
                    value={filters.queryContains}
                    onChange={(e) => setFilters((f) => ({ ...f, queryContains: e.target.value }))}
                    placeholder="Filter query..."
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Page Contains</label>
                  <input
                    type="text"
                    value={filters.pageContains}
                    onChange={(e) => setFilters((f) => ({ ...f, pageContains: e.target.value }))}
                    placeholder="e.g. /blog/"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
              </>
            )}
          </div>
        )}

        {/* Freshness & sync metadata */}
        {(activeSnapshot || lastSyncNote) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <div className="flex flex-wrap items-center gap-2">
              {freshnessMeta && <StatusText label={freshnessMeta.label} tone={freshnessMeta.tone} />}
              {activeSnapshot && (
                <span className="font-mono tabular-nums">
                  Window: {activeSnapshot.dateRangeStart} → {activeSnapshot.dateRangeEnd}
                  {activeSnapshot.prevRangeStart
                    ? ` · Prior: ${activeSnapshot.prevRangeStart} → ${activeSnapshot.prevRangeEnd}`
                    : ''}
                  {activeSnapshot.syncedAt ? ` · Synced ${activeSnapshot.syncedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}
                </span>
              )}
            </div>
            {lastSyncNote && <span className="text-slate-600 dark:text-slate-300">{lastSyncNote}</span>}
          </div>
        )}
      </div>

      {error && <ErrorBanner message={error} />}

      {activeSnapshot && activeSnapshot.partialWarnings.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="font-semibold">Partial Search Console Telemetry</div>
          <ul className="mt-1 list-disc pl-4 space-y-0.5">
            {activeSnapshot.partialWarnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Confirmation Banner for Cross-Module Handoff */}
      {pendingHandoff && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs dark:border-indigo-900/60 dark:bg-indigo-950/30">
          <div className="min-w-0">
            <div className="font-semibold text-indigo-950 dark:text-indigo-200">
              Confirm Workflow Handoff: {pendingHandoff.title}
            </div>
            <div className="mt-0.5 text-indigo-800 dark:text-indigo-300">
              {pendingHandoff.description}
              {pendingHandoff.url ? ` · Target URL: ${pendingHandoff.url}` : ''}
              {pendingHandoff.keyword ? ` · Keyword: "${pendingHandoff.keyword}"` : ''}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setPendingHandoff(null)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={executeHandoff}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
            >
              <span>Confirm &amp; Open</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {monitoringLoading && !activeSnapshot ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-24 animate-pulse rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
            />
          ))}
        </div>
      ) : !activeSnapshot ? (
        <EmptyState
          title="No Google Search Console telemetry synced for this website yet"
          description="Connect your Google account above, bind a verified Search Console property, and click Sync Search Console to import clicks, impressions, weighted CTR, weighted average position, movers, and opportunities."
        />
      ) : (
        <>
          {/* Weighted KPI Summary Strip */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs font-medium text-slate-500">Total Organic Clicks</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
                {activeSnapshot.totalClicks.toLocaleString()}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                {clicksDelta.available && clicksDelta.pctDelta !== null ? (
                  <span
                    className={`inline-flex items-center gap-0.5 ${
                      clicksDelta.improved ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {clicksDelta.improved ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
                    {clicksDelta.pctDelta >= 0 ? '+' : ''}
                    {clicksDelta.pctDelta.toFixed(1)}% vs prior
                  </span>
                ) : (
                  <span className="text-slate-400">Prior period: —</span>
                )}
                {yoyClicksDelta.available && yoyClicksDelta.pctDelta !== null && (
                  <span className="text-slate-500">
                    · YoY {yoyClicksDelta.pctDelta >= 0 ? '+' : ''}
                    {yoyClicksDelta.pctDelta.toFixed(1)}%
                  </span>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs font-medium text-slate-500">Total Impressions</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
                {activeSnapshot.totalImpressions.toLocaleString()}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                {imprDelta.available && imprDelta.pctDelta !== null ? (
                  <span
                    className={`inline-flex items-center gap-0.5 ${
                      imprDelta.improved ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {imprDelta.improved ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
                    {imprDelta.pctDelta >= 0 ? '+' : ''}
                    {imprDelta.pctDelta.toFixed(1)}% vs prior
                  </span>
                ) : (
                  <span className="text-slate-400">Prior period: —</span>
                )}
                {yoyImprDelta.available && yoyImprDelta.pctDelta !== null && (
                  <span className="text-slate-500">
                    · YoY {yoyImprDelta.pctDelta >= 0 ? '+' : ''}
                    {yoyImprDelta.pctDelta.toFixed(1)}%
                  </span>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs font-medium text-slate-500">Weighted Average CTR</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
                {activeSnapshot.totalImpressions > 0 ? `${activeSnapshot.weightedCtr.toFixed(2)}%` : '—'}
              </div>
              <div className="mt-1 text-xs font-mono tabular-nums">
                {ctrDelta.available && ctrDelta.absoluteDelta !== null ? (
                  <span
                    className={
                      ctrDelta.improved
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : ctrDelta.improved === false
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-500'
                    }
                  >
                    {ctrDelta.absoluteDelta >= 0 ? '+' : ''}
                    {ctrDelta.absoluteDelta.toFixed(2)} pts vs prior
                  </span>
                ) : (
                  <span className="text-slate-400">Clicks / Impressions · Prior: —</span>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs font-medium text-slate-500">Weighted Search Position</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
                {activeSnapshot.weightedAvgPosition > 0
                  ? `#${activeSnapshot.weightedAvgPosition.toFixed(1)}`
                  : '—'}
              </div>
              <div className="mt-1 text-xs font-mono tabular-nums">
                {posDelta.available && posDelta.absoluteDelta !== null ? (
                  <span
                    className={
                      posDelta.improved
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : posDelta.improved === false
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-slate-500'
                    }
                  >
                    {posDelta.absoluteDelta > 0
                      ? `+${posDelta.absoluteDelta.toFixed(1)} pos improved`
                      : `${posDelta.absoluteDelta.toFixed(1)} pos vs prior`}
                  </span>
                ) : (
                  <span className="text-slate-400">Impression-weighted · Prior: —</span>
                )}
              </div>
            </div>
          </div>

          {/* Primary Navigation Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800/70">
              {[
                { id: 'overview', label: 'Overview & Trends' },
                { id: 'queries', label: `Queries & Movers (${activeSnapshot.topQueries.length})` },
                { id: 'pages', label: `Landing Pages (${activeSnapshot.topPages.length})` },
                { id: 'opportunities', label: `Opportunities (${opportunities.length})` },
                { id: 'alerts', label: `Alerts (${activeAlertsCount})` },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() =>
                    setActiveTab(t.id as 'overview' | 'queries' | 'pages' | 'opportunities' | 'alerts')
                  }
                  className={`whitespace-nowrap shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    activeTab === t.id
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {onNavigateToSection && (
              <button
                type="button"
                onClick={() => onNavigateToSection('rank-tracker')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                <TrendingUp className="h-3.5 w-3.5" />
                <span>Open Rank Tracker</span>
              </button>
            )}
          </div>

          {/* TAB 1: Overview & Trends */}
          {activeTab === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                <div className="lg:col-span-8 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="font-display text-sm font-semibold">
                        {chartMode === 'traffic'
                          ? 'Clicks & Impressions Trend'
                          : 'Weighted CTR (%) & Avg Position Trend'}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {chartPoints.length} bucket(s) · {activeSnapshot.searchType} search
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                        {(['traffic', 'efficiency'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setChartMode(m)}
                            className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${
                              chartMode === m
                                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                                : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {m === 'traffic' ? 'Clicks / Impr' : 'CTR / Pos'}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                        {(['daily', 'weekly', 'monthly'] as GscChartGranularity[]).map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => setChartGranularity(g)}
                            className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium capitalize ${
                              chartGranularity === g
                                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                                : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {g}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                  <DualTrendChart
                    data={chartPoints}
                    primaryLabel={chartMode === 'traffic' ? 'Clicks' : 'Weighted CTR (%)'}
                    secondaryLabel={chartMode === 'traffic' ? 'Impressions' : 'Avg Position'}
                    formatPrimary={(n) =>
                      chartMode === 'traffic' ? n.toLocaleString() : `${n.toFixed(2)}%`
                    }
                    formatSecondary={(n) =>
                      chartMode === 'traffic' ? n.toLocaleString() : `#${n.toFixed(1)}`
                    }
                  />
                </div>

                {/* Live URL Index Inspection */}
                <div className="lg:col-span-4 rounded-xl border border-slate-200 bg-white p-5 space-y-3.5 dark:border-slate-800 dark:bg-slate-900">
                  <div className="flex items-center gap-2">
                    <Search className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    <h3 className="font-display text-sm font-semibold">Live URL Index Inspection</h3>
                  </div>
                  <form onSubmit={handleInspectUrl} className="space-y-2.5">
                    <input
                      type="url"
                      required
                      value={inspectUrl}
                      onChange={(e) => setInspectUrl(e.target.value)}
                      placeholder="https://example.com/page"
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                    />
                    <button
                      type="submit"
                      disabled={inspecting || !gscAccessToken}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
                    >
                      {inspecting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      <span>{inspecting ? 'Inspecting Index...' : 'Check Google Indexing'}</span>
                    </button>
                  </form>

                  {inspectionResult && (
                    <div className="space-y-1.5 border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">Verdict</span>
                        <StatusText
                          label={inspectionResult.verdict}
                          tone={inspectionResult.verdict === 'PASS' ? 'success' : 'warning'}
                        />
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Coverage</span>
                        <span className="text-right font-medium">{inspectionResult.coverageState}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-500">Indexing</span>
                        <span className="text-right">{inspectionResult.indexingState}</span>
                      </div>
                      {inspectionResult.lastCrawlTime && (
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">Last Crawl</span>
                          <span className="font-mono tabular-nums">
                            {inspectionResult.lastCrawlTime.slice(0, 10)}
                          </span>
                        </div>
                      )}
                      {inspectionResult.googleCanonical && (
                        <div className="pt-1 border-t border-slate-200 dark:border-slate-800">
                          <div className="text-slate-500">Google Canonical</div>
                          <div className="truncate font-mono">{inspectionResult.googleCanonical}</div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Countries & Devices */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
                  <div className="border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                    <h3 className="font-display text-sm font-semibold">Countries Breakdown</h3>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                        <tr>
                          <th className="px-4 py-2.5 font-medium">Country</th>
                          <th className="px-4 py-2.5 font-medium text-right">Clicks</th>
                          <th className="px-4 py-2.5 font-medium text-right">Impressions</th>
                          <th className="px-4 py-2.5 font-medium text-right">CTR</th>
                          <th className="px-4 py-2.5 font-medium text-right">Avg Pos</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {(activeSnapshot.topCountries || []).length === 0 ? (
                          <tr>
                            <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                              No country data in this snapshot.
                            </td>
                          </tr>
                        ) : (
                          activeSnapshot.topCountries.slice(0, 10).map((row) => (
                            <tr key={row.country} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="px-4 py-2.5 font-mono font-medium">{row.country}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.clicks.toLocaleString()}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.impressions.toLocaleString()}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.ctr.toFixed(2)}%</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                                #{row.position.toFixed(1)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
                  <div className="border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                    <h3 className="font-display text-sm font-semibold">Devices Breakdown</h3>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                        <tr>
                          <th className="px-4 py-2.5 font-medium">Device</th>
                          <th className="px-4 py-2.5 font-medium text-right">Clicks</th>
                          <th className="px-4 py-2.5 font-medium text-right">Impressions</th>
                          <th className="px-4 py-2.5 font-medium text-right">CTR</th>
                          <th className="px-4 py-2.5 font-medium text-right">Avg Pos</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {(activeSnapshot.topDevices || []).length === 0 ? (
                          <tr>
                            <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                              No device breakdown in this snapshot.
                            </td>
                          </tr>
                        ) : (
                          activeSnapshot.topDevices.map((row) => (
                            <tr key={row.device} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="px-4 py-2.5 font-mono font-medium">{row.device}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.clicks.toLocaleString()}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.impressions.toLocaleString()}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums">{row.ctr.toFixed(2)}%</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                                #{row.position.toFixed(1)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: Queries & Movers */}
          {activeTab === 'queries' && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="search"
                    value={querySearch}
                    onChange={(e) => {
                      setQuerySearch(e.target.value);
                      setQueryPageNum(1);
                    }}
                    placeholder="Filter queries or landing URLs..."
                    className="w-60 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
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
                        onClick={() => {
                          setQueryTagFilter(f.id);
                          setQueryPageNum(1);
                        }}
                        className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${
                          queryTagFilter === f.id
                            ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs">
                  <span className="text-slate-500">Sort:</span>
                  <select
                    value={querySort}
                    onChange={(e) =>
                      setQuerySort(
                        e.target.value as 'impressions' | 'clicks' | 'ctr' | 'position' | 'delta'
                      )
                    }
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="impressions">Impressions</option>
                    <option value="clicks">Clicks</option>
                    <option value="ctr">CTR</option>
                    <option value="position">Best Position</option>
                    <option value="delta">Largest Position Swing</option>
                  </select>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Search Query</th>
                      <th className="px-4 py-2.5 font-medium">Movement</th>
                      <th className="px-4 py-2.5 font-medium text-right">Clicks</th>
                      <th className="px-4 py-2.5 font-medium text-right">Impressions</th>
                      <th className="px-4 py-2.5 font-medium text-right">CTR</th>
                      <th className="px-4 py-2.5 font-medium text-right">Avg Pos</th>
                      <th className="px-4 py-2.5 font-medium text-right">Pos Delta</th>
                      <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {paginatedQueries.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                          No queries match the active search or mover filters.
                        </td>
                      </tr>
                    ) : (
                      paginatedQueries.map((row) => {
                        const tagInfo = queryTagText(row.statusTag);
                        return (
                          <tr key={`${row.query}:${row.statusTag}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                            <td className="px-4 py-3 max-w-xs">
                              <div className="font-medium text-slate-900 dark:text-slate-100">{row.query}</div>
                              {row.primaryPage && (
                                <div className="mt-0.5 truncate font-mono text-xs text-slate-500">
                                  {row.primaryPage}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3">
                              <span className={`font-medium ${tagInfo.className}`}>{tagInfo.label}</span>
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              {row.clicks.toLocaleString()}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              {row.impressions.toLocaleString()}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              {row.impressions > 0 ? `${row.ctr.toFixed(2)}%` : '—'}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold">
                              {row.position > 0 ? `#${row.position.toFixed(1)}` : '—'}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              {row.positionDelta !== null ? (
                                <span
                                  className={
                                    row.positionDelta > 0
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : row.positionDelta < 0
                                      ? 'text-red-600 dark:text-red-400'
                                      : 'text-slate-500'
                                  }
                                >
                                  {row.positionDelta > 0 ? `+${row.positionDelta.toFixed(1)}` : row.positionDelta.toFixed(1)}
                                </span>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onTrackKeyword(
                                      row.query,
                                      row.primaryPage || activeSite.url,
                                      activeSite.id
                                    )
                                  }
                                  className="whitespace-nowrap rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                                >
                                  Track
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPendingHandoff({
                                      targetModule: 'on-page-seo',
                                      title: 'On-Page SEO Optimization',
                                      description: 'Open On-Page SEO with this Search Console query and page.',
                                      url: row.primaryPage || activeSite.url,
                                      keyword: row.query,
                                    })
                                  }
                                  className="whitespace-nowrap rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                                >
                                  Optimize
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

              {filteredQueries.length > PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3 text-xs text-slate-500 dark:border-slate-800">
                  <span>
                    Showing {(queryPageNum - 1) * PAGE_SIZE + 1}–
                    {Math.min(queryPageNum * PAGE_SIZE, filteredQueries.length)} of {filteredQueries.length}
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={queryPageNum <= 1}
                      onClick={() => setQueryPageNum((p) => Math.max(1, p - 1))}
                      className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Prev
                    </button>
                    <button
                      type="button"
                      disabled={queryPageNum * PAGE_SIZE >= filteredQueries.length}
                      onClick={() => setQueryPageNum((p) => p + 1)}
                      className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 3: Landing Pages */}
          {activeTab === 'pages' && (
            <div className="space-y-3">
              {latestGa4 && (
                <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300">
                  <Info className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    GA4 landing-page sessions/conversions ({latestGa4.dateRangeStart}..{latestGa4.dateRangeEnd}) are shown separately alongside GSC search clicks. GA4 sessions measure site visits while GSC clicks measure Search Engine clicks and should not be treated as identical metrics.
                  </span>
                </div>
              )}

              <div className="rounded-xl border border-slate-200 bg-white overflow-hidden dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                  <input
                    type="search"
                    value={pageSearch}
                    onChange={(e) => {
                      setPageSearch(e.target.value);
                      setPageNum(1);
                    }}
                    placeholder="Filter landing URL or query..."
                    className="w-72 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                  />
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-slate-500">Sort:</span>
                    <select
                      value={pageSort}
                      onChange={(e) =>
                        setPageSort(e.target.value as 'clicks' | 'impressions' | 'ctr' | 'position')
                      }
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value="clicks">Clicks</option>
                      <option value="impressions">Impressions</option>
                      <option value="ctr">CTR</option>
                      <option value="position">Best Position</option>
                    </select>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-400">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Landing Page &amp; Top Queries</th>
                        <th className="px-4 py-2.5 font-medium text-right">Clicks (Δ)</th>
                        <th className="px-4 py-2.5 font-medium text-right">Impressions</th>
                        <th className="px-4 py-2.5 font-medium text-right">CTR</th>
                        <th className="px-4 py-2.5 font-medium text-right">Position (Δ)</th>
                        <th className="px-4 py-2.5 font-medium text-right">GA4 Sessions / Conv</th>
                        <th className="px-4 py-2.5 font-medium text-right">Workflow Handoffs</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {paginatedPages.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                            No landing pages match your filter.
                          </td>
                        </tr>
                      ) : (
                        paginatedPages.map((row) => {
                          const ga4Match = ga4PageMap.get(normalizeUrlPath(row.page).toLowerCase());
                          const isGrowing = row.clickDelta !== null && row.clickDelta > 0;
                          const isDeclining = row.clickDelta !== null && row.clickDelta < 0;
                          return (
                            <tr key={row.page} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="px-4 py-3 max-w-sm">
                                <div className="truncate font-mono text-slate-900 dark:text-slate-100">
                                  {row.page}
                                </div>
                                {row.topQueries.length > 0 && (
                                  <div className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
                                    {row.topQueries.map((q) => `${q.query} (#${q.position.toFixed(1)})`).join(' · ')}
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-3 text-right font-mono tabular-nums">
                                <span className="font-semibold">{row.clicks.toLocaleString()}</span>
                                {row.clickDelta !== null && row.clickDelta !== 0 && (
                                  <span
                                    className={`ml-1.5 ${
                                      isGrowing
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : isDeclining
                                        ? 'text-red-600 dark:text-red-400'
                                        : 'text-slate-500'
                                    }`}
                                  >
                                    ({row.clickDelta > 0 ? `+${row.clickDelta}` : row.clickDelta})
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-3 text-right font-mono tabular-nums">
                                {row.impressions.toLocaleString()}
                              </td>
                              <td className="px-4 py-3 text-right font-mono tabular-nums">
                                {row.impressions > 0 ? `${row.ctr.toFixed(2)}%` : '—'}
                              </td>
                              <td className="px-4 py-3 text-right font-mono tabular-nums">
                                <span className="font-semibold">
                                  {row.position > 0 ? `#${row.position.toFixed(1)}` : '—'}
                                </span>
                                {row.positionDelta !== null && row.positionDelta !== 0 && (
                                  <span
                                    className={`ml-1.5 ${
                                      row.positionDelta > 0
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : 'text-red-600 dark:text-red-400'
                                    }`}
                                  >
                                    ({row.positionDelta > 0 ? `+${row.positionDelta.toFixed(1)}` : row.positionDelta.toFixed(1)})
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                                {ga4Match
                                  ? `${ga4Match.sessions.toLocaleString()} / ${ga4Match.conversions}`
                                  : '—'}
                              </td>
                              <td className="px-4 py-3 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingHandoff({
                                        targetModule: 'website-audit',
                                        title: 'Website Audit',
                                        description: 'Inspect page crawl health, headings, and canonicals.',
                                        url: row.page,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md border border-slate-300 px-2 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                                  >
                                    Audit
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingHandoff({
                                        targetModule: 'on-page-seo',
                                        title: 'On-Page SEO',
                                        description: 'Refine title, meta description, and focus keyword.',
                                        url: row.page,
                                        keyword: row.topQueries[0]?.query,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                                  >
                                    On-Page
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingHandoff({
                                        targetModule: 'article-writer',
                                        title: 'AI Article Writer',
                                        description: 'Draft supporting or refreshed content for this topic.',
                                        url: row.page,
                                        keyword: row.topQueries[0]?.query || activeSite.domain,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md border border-slate-300 px-2 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                                  >
                                    Write
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingHandoff({
                                        targetModule: 'content-refresh',
                                        title: 'Content Refresh Automation',
                                        description: 'Analyze decay signals and prepare a side-by-side SEO refresh draft.',
                                        url: row.page,
                                        keyword: row.topQueries[0]?.query,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300"
                                  >
                                    Refresh
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingHandoff({
                                        targetModule: 'internal-linking',
                                        title: 'Internal Linking Automation',
                                        description: 'Inspect inbound/outbound internal links and opportunities for this Search Console page.',
                                        url: row.page,
                                        keyword: row.topQueries[0]?.query,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md border border-slate-300 px-2 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                                  >
                                    Links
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

                {filteredPages.length > PAGE_SIZE && (
                  <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3 text-xs text-slate-500 dark:border-slate-800">
                    <span>
                      Showing {(pageNum - 1) * PAGE_SIZE + 1}–
                      {Math.min(pageNum * PAGE_SIZE, filteredPages.length)} of {filteredPages.length}
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={pageNum <= 1}
                        onClick={() => setPageNum((p) => Math.max(1, p - 1))}
                        className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        disabled={pageNum * PAGE_SIZE >= filteredPages.length}
                        onClick={() => setPageNum((p) => p + 1)}
                        className="rounded border border-slate-300 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: Evidence-Based Opportunities */}
          {activeTab === 'opportunities' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-5 py-3.5 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={oppFilter}
                    onChange={(e) => setOppFilter(e.target.value as 'all' | GscOpportunityType)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="all">All Opportunity Types ({opportunities.length})</option>
                    <option value="high_impressions_low_ctr">High Impressions, Low CTR</option>
                    <option value="approaching_page_1">Approaching Page 1 (Pos 11–20)</option>
                    <option value="position_decline">Significant Position Decline</option>
                    <option value="click_decline">Declining Clicks</option>
                    <option value="growing_keyword">Growing Keyword Momentum</option>
                    <option value="high_impression_low_click_page">High-Impression, Low-Click Pages</option>
                    <option value="underperforming_page">Declining Landing Pages</option>
                    <option value="candidate_cannibalization">Candidate Cannibalization (Investigate)</option>
                  </select>
                </div>

                <button
                  type="button"
                  onClick={() => setShowThresholdConfig((v) => !v)}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  <span>{showThresholdConfig ? 'Hide Thresholds' : 'Configure Thresholds'}</span>
                </button>
              </div>

              {showThresholdConfig && (
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-800 dark:bg-slate-900">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-semibold">Deterministic Opportunity Thresholds</div>
                    <button
                      type="button"
                      onClick={() => setThresholds(DEFAULT_GSC_OPPORTUNITY_THRESHOLDS)}
                      className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      Reset Defaults
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
                    <label className="space-y-1">
                      <span className="text-slate-500">Min Impr (Low CTR)</span>
                      <input
                        type="number"
                        value={thresholds.minImpressionsCtr}
                        onChange={(e) =>
                          setThresholds((t) => ({ ...t, minImpressionsCtr: Number(e.target.value) || 10 }))
                        }
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-500">Max CTR % (Low CTR)</span>
                      <input
                        type="number"
                        step="0.1"
                        value={thresholds.maxCtrPct}
                        onChange={(e) =>
                          setThresholds((t) => ({ ...t, maxCtrPct: Number(e.target.value) || 0.5 }))
                        }
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-500">Pos Drop Threshold</span>
                      <input
                        type="number"
                        step="0.5"
                        value={thresholds.positionDropDelta}
                        onChange={(e) =>
                          setThresholds((t) => ({ ...t, positionDropDelta: Number(e.target.value) || 1 }))
                        }
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-500">Click Drop %</span>
                      <input
                        type="number"
                        value={thresholds.clickDropPct}
                        onChange={(e) =>
                          setThresholds((t) => ({ ...t, clickDropPct: Number(e.target.value) || 10 }))
                        }
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                  </div>
                </div>
              )}

              {filteredOpportunities.length === 0 ? (
                <EmptyState
                  title="No opportunities detected under current thresholds"
                  description="Adjust thresholds above or sync a wider Search Console window to evaluate additional query and page signals."
                />
              ) : (
                <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
                  {filteredOpportunities.map((opp: GscOpportunity) => (
                    <div key={opp.id} className="p-5 space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                            <StatusText
                              label={`${opp.severity} · ${opp.label}`}
                              tone={
                                opp.severity === 'High'
                                  ? 'danger'
                                  : opp.severity === 'Medium'
                                  ? 'warning'
                                  : 'info'
                              }
                            />
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">{opp.deltaLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">{opp.comparisonPeriod}</span>
                          </div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {opp.query ? `"${opp.query}"` : opp.page}
                          </div>
                          {opp.query && opp.page && (
                            <div className="truncate font-mono text-xs text-slate-500">{opp.page}</div>
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            setPendingHandoff({
                              targetModule: opp.suggestedTargetModule,
                              title: opp.label,
                              description: opp.recommendedAction,
                              url: opp.page,
                              keyword: opp.query,
                            })
                          }
                          className="whitespace-nowrap shrink-0 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                        >
                          Open in {opp.suggestedTargetModule.replace(/-/g, ' ')}
                        </button>
                      </div>

                      <div className="text-xs text-slate-700 dark:text-slate-300">
                        <strong>Evidence:</strong> {opp.evidenceSummary}
                      </div>
                      <div className="text-xs text-slate-600 dark:text-slate-400">
                        <strong>Recommended action:</strong> {opp.recommendedAction}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        <strong>Limitation:</strong> {opp.limitationNote}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 5: Performance Alerts */}
          {activeTab === 'alerts' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-5 py-3.5 dark:border-slate-800 dark:bg-slate-900">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <Bell className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Persisted Search Console Alerts ({visibleAlerts.length})</span>
                </div>
                <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                  {(
                    [
                      { id: 'active', label: `Active (${activeAlertsCount})` },
                      { id: 'all', label: `All (${scopedAlerts.length})` },
                      { id: 'resolved', label: 'Resolved' },
                      { id: 'dismissed', label: 'Dismissed' },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setAlertFilter(f.id)}
                      className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium ${
                        alertFilter === f.id
                          ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {visibleAlerts.length === 0 ? (
                <EmptyState
                  title="No Search Console alerts in this filter"
                  description="Alerts are evaluated automatically after each Search Console sync using verified period-over-period comparisons."
                />
              ) : (
                <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
                  {visibleAlerts.map((al) => {
                    const busy = updatingAlertId === al.id;
                    return (
                      <div key={al.id} className="p-5 space-y-2.5">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                              <StatusText
                                label={`${al.severity} · ${al.status}`}
                                tone={
                                  al.severity === 'Critical' || al.severity === 'High'
                                    ? 'danger'
                                    : al.severity === 'Medium'
                                    ? 'warning'
                                    : 'info'
                                }
                              />
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">{al.comparisonPeriod}</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">{al.evidence.deltaLabel}</span>
                            </div>
                            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {al.title}
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-300">{al.summary}</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              <strong>Next step:</strong> {al.recommendedAction}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                            {al.status === 'unread' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleUpdateAlertStatus(al, 'read')}
                                className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                              >
                                Mark Read
                              </button>
                            )}
                            {(al.status === 'unread' || al.status === 'read') && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleUpdateAlertStatus(al, 'acknowledged')}
                                className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                              >
                                Acknowledge
                              </button>
                            )}
                            {al.status !== 'resolved' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleUpdateAlertStatus(al, 'resolved')}
                                className="rounded-md border border-emerald-300 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-950/30"
                              >
                                Resolve
                              </button>
                            )}
                            {al.status !== 'dismissed' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleUpdateAlertStatus(al, 'dismissed')}
                                className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-500 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                              >
                                Dismiss
                              </button>
                            )}
                            {al.targetModule !== 'search-console' && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingHandoff({
                                    targetModule: al.targetModule as PendingHandoff['targetModule'],
                                    title: al.title,
                                    description: al.recommendedAction,
                                    url: al.targetPage || undefined,
                                    keyword: al.targetQuery || undefined,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                              >
                                <AlertCircle className="h-3 w-3" />
                                <span>Inspect</span>
                              </button>
                            )}
                            {al.targetPage && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingHandoff({
                                    targetModule: 'content-refresh',
                                    title: `Refresh: ${al.title}`,
                                    description: 'Open Content Refresh Automation to update this declining URL.',
                                    url: al.targetPage || undefined,
                                    keyword: al.targetQuery || undefined,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300"
                              >
                                <RefreshCw className="h-3 w-3" />
                                <span>Refresh</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

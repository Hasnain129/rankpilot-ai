import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  ExternalLink,
  FileEdit,
  FileText,
  GitMerge,
  Globe,
  HelpCircle,
  Layers,
  LayoutGrid,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  ShieldAlert,
  Sparkles,
  Table as TableIcon,
  Trash2,
  X,
} from 'lucide-react';
import { EmptyState, ErrorBanner, StatusText, TableSkeleton } from '../components/ui/DataState';
import { useToast } from '../context/ToastContext';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import {
  CONTENT_GAP_SCORE_DISCLAIMER,
  CONTENT_GAP_SCORE_LABEL,
  buildContentGapCsv,
  buildContentStrategyMarkdown,
  detectDuplicatesAndOverlaps,
} from '../lib/contentGap';
import type {
  ContentCalendarItem,
  ContentGapAnalysis,
  ContentGapCoverageState,
  ContentGapDashboardPrefill,
  ContentGapItem,
  ContentGapPriorityTier,
  ContentGapRecommendation,
  ContentGapRecommendationStatus,
  ContentGapStrategyHorizon,
  ContentGapType,
  ContentRefreshTask,
  InternalLinkGraphAnalysis,
  KeywordProject,
  NavSection,
  SeoArticle,
  SiteCrawl,
  TopicCluster,
  TopicClusterSupportingPage,
  TrackedKeyword,
  Website,
  WpEntity,
} from '../types';

export interface ContentGapViewProps {
  websites: Website[];
  analyses: ContentGapAnalysis[];
  clusters: TopicCluster[];
  recommendations: ContentGapRecommendation[];
  wpEntities?: WpEntity[];
  siteCrawls?: SiteCrawl[];
  keywordProjects?: KeywordProject[];
  trackedKeywords?: TrackedKeyword[];
  articles?: SeoArticle[];
  calendarItems?: ContentCalendarItem[];
  refreshTasks?: ContentRefreshTask[];
  internalLinkGraphs?: InternalLinkGraphAnalysis[];
  selectedWebsiteId: string;
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  onRetryLoad: () => void;
  onAnalysisSynced: (analysis: ContentGapAnalysis) => void;
  onClusterSynced: (cluster: TopicCluster) => void;
  onClusterRemoved: (clusterId: string) => void;
  onRecommendationSynced: (rec: ContentGapRecommendation) => void;
  onCalendarItemSynced?: (item: ContentCalendarItem) => void;
  onAddWebsitePrompt: () => void;
  prefill?: ContentGapDashboardPrefill | null;
  onClearPrefill?: () => void;
  onHandoffToModule: (params: {
    targetModule: NavSection;
    websiteId: string;
    targetUrl?: string;
    keyword?: string;
    title?: string;
    contentType?: string;
    duplicateWarnings?: string[];
    recommendation?: ContentGapRecommendation;
  }) => void;
}

type ContentGapTab = 'overview' | 'authority-map' | 'strategy' | 'competitors';
type AuthorityViewMode = 'map' | 'table';
type GapSortOption = 'priority_desc' | 'impressions_desc' | 'topic_asc';

interface StagedAiClusterDraft {
  tempId: string;
  clusterKey: string;
  name: string;
  pillarTopic: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  searchIntent: TopicCluster['searchIntent'];
  pillarPageUrl: string | null;
  pillarPageTitle: string;
  pillarPageStatus: TopicCluster['pillarPageStatus'];
  supportingPages: TopicClusterSupportingPage[];
  duplicateWarnings: string[];
  evidenceSources: string[];
}

interface StagedStrategyItem {
  tempId: string;
  recommendationKey: string;
  horizon: ContentGapStrategyHorizon;
  phaseLabel: string;
  clusterId: string | null;
  clusterName: string;
  recommendedTitle: string;
  targetTopic: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  searchIntent: ContentGapRecommendation['searchIntent'];
  contentRole: ContentGapRecommendation['contentRole'];
  contentType: ContentGapRecommendation['contentType'];
  contentAngles: string[];
  priorityTier: ContentGapPriorityTier;
  priorityScore: number;
  supportingEvidence: string[];
  suggestedPillarUrl: string | null;
  suggestedInternalLinks: ContentGapRecommendation['suggestedInternalLinks'];
  estimatedEffort: ContentGapRecommendation['estimatedEffort'];
  suggestedDeadline: string;
  duplicateWarnings: string[];
  limitationNote: string;
  selected: boolean;
  reviewDecision: 'accepted' | 'rejected';
}

interface PendingHandoffConfirm {
  targetModule: NavSection;
  label: string;
  websiteId: string;
  targetUrl?: string;
  keyword?: string;
  title?: string;
  contentType?: string;
  duplicateWarnings: string[];
  recommendation?: ContentGapRecommendation;
  isCalendarServerHandoff?: boolean;
}

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function coverageBadgeClasses(state: ContentGapCoverageState): string {
  if (state === 'covered') {
    return 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300';
  }
  if (state === 'partially_covered') {
    return 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300';
  }
  if (state === 'missing') {
    return 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300';
  }
  return 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300';
}

function coverageLabel(state: ContentGapCoverageState): string {
  if (state === 'covered') return 'Covered';
  if (state === 'partially_covered') return 'Partially Covered';
  if (state === 'missing') return 'Missing';
  return 'Unknown Coverage';
}

function priorityColorClass(tier: ContentGapPriorityTier): string {
  if (tier === 'Critical') return 'text-red-700 dark:text-red-400';
  if (tier === 'High') return 'text-amber-700 dark:text-amber-400';
  if (tier === 'Medium') return 'text-indigo-700 dark:text-indigo-400';
  return 'text-slate-600 dark:text-slate-400';
}

function formatDateTime(val: unknown): string {
  if (!val) return '—';
  if (typeof val === 'string') {
    const ms = Date.parse(val);
    return Number.isNaN(ms) ? val : new Date(ms).toLocaleString();
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toLocaleString();
  }
  return '—';
}

export function ContentGapView({
  websites,
  analyses,
  clusters,
  recommendations,
  articles = [],
  calendarItems = [],
  selectedWebsiteId,
  loading,
  error,
  permissionDenied,
  onRetryLoad,
  onAnalysisSynced,
  onClusterSynced,
  onClusterRemoved,
  onRecommendationSynced,
  onCalendarItemSynced,
  onAddWebsitePrompt,
  prefill,
  onClearPrefill,
  onHandoffToModule,
}: ContentGapViewProps) {
  const { toast } = useToast();

  const [targetWebsiteId, setTargetWebsiteId] = useState<string>(() =>
    selectedWebsiteId !== 'all' ? selectedWebsiteId : websites[0]?.id || ''
  );
  const [activeTab, setActiveTab] = useState<ContentGapTab>('overview');
  const [authorityViewMode, setAuthorityViewMode] = useState<AuthorityViewMode>('map');

  // Analysis & competitor crawl controls
  const [competitorUrlsInput, setCompetitorUrlsInput] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [focusTopicInput, setFocusTopicInput] = useState('');
  const [generatingClusters, setGeneratingClusters] = useState(false);
  const [aiClusterDrafts, setAiClusterDrafts] = useState<StagedAiClusterDraft[]>([]);
  const [clusterNotice, setClusterNotice] = useState<string | null>(null);

  // Gaps filter & pagination
  const [gapSearch, setGapSearch] = useState('');
  const [gapCoverageFilter, setGapCoverageFilter] = useState<'all' | ContentGapCoverageState>('all');
  const [gapTypeFilter, setGapTypeFilter] = useState<'all' | ContentGapType>('all');
  const [gapPriorityFilter, setGapPriorityFilter] = useState<'all' | ContentGapPriorityTier>('all');
  const [gapSort, setGapSort] = useState<GapSortOption>('priority_desc');
  const [gapPage, setGapPage] = useState(1);
  const [gapPageSize] = useState(8);

  // Topical Authority Map & Cluster CRUD state
  const [selectedClusterId, setSelectedClusterId] = useState<string>('');
  const [expandedClusterIds, setExpandedClusterIds] = useState<Record<string, boolean>>({});
  const [clusterSearch, setClusterSearch] = useState('');
  const [editingClusterId, setEditingClusterId] = useState<string | null>(null);
  const [editClusterName, setEditClusterName] = useState('');
  const [editClusterKeyword, setEditClusterKeyword] = useState('');
  const [selectedSplitSupportingIds, setSelectedSplitSupportingIds] = useState<Record<string, boolean>>({});
  const [splitNewName, setSplitNewName] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [mergeNewName, setMergeNewName] = useState('');
  const [clusterActionBusy, setClusterActionBusy] = useState(false);

  // Manual cluster modal/form
  const [showNewClusterForm, setShowNewClusterForm] = useState(false);
  const [newClusterName, setNewClusterName] = useState('');
  const [newClusterKeyword, setNewClusterKeyword] = useState('');
  const [newClusterSubtopics, setNewClusterSubtopics] = useState('');

  // Strategy generator & backlog
  const [strategyHorizon, setStrategyHorizon] = useState<ContentGapStrategyHorizon>('30d');
  const [strategyGoals, setStrategyGoals] = useState('');
  const [generatingStrategy, setGeneratingStrategy] = useState(false);
  const [stagedStrategyItems, setStagedStrategyItems] = useState<StagedStrategyItem[]>([]);
  const [strategyNotice, setStrategyNotice] = useState<string | null>(null);
  const [savingStrategy, setSavingStrategy] = useState(false);
  const [recHorizonFilter, setRecHorizonFilter] = useState<'all' | ContentGapStrategyHorizon>('all');
  const [recStatusFilter, setRecStatusFilter] = useState<'all' | ContentGapRecommendationStatus>('all');
  const [recSearch, setRecSearch] = useState('');
  const [recPage, setRecPage] = useState(1);
  const [editingRecId, setEditingRecId] = useState<string | null>(null);
  const [editRecTitle, setEditRecTitle] = useState('');
  const [editRecKeyword, setEditRecKeyword] = useState('');
  const [editRecDeadline, setEditRecDeadline] = useState('');
  const [editRecHorizon, setEditRecHorizon] = useState<ContentGapStrategyHorizon>('30d');
  const [recBusyId, setRecBusyId] = useState<string | null>(null);

  // Confirmation modal for external handoffs
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoffConfirm | null>(null);
  const [confirmingHandoff, setConfirmingHandoff] = useState(false);

  useEffect(() => {
    if (prefill?.websiteId) {
      setTargetWebsiteId(prefill.websiteId);
    } else if (selectedWebsiteId !== 'all') {
      setTargetWebsiteId(selectedWebsiteId);
    } else if (!targetWebsiteId && websites[0]) {
      setTargetWebsiteId(websites[0].id);
    }
  }, [selectedWebsiteId, websites, targetWebsiteId, prefill?.websiteId]);

  useEffect(() => {
    if (!prefill) return;
    if (prefill.topic || prefill.keyword) {
      setGapSearch(prefill.keyword || prefill.topic || '');
      setFocusTopicInput(prefill.topic || prefill.keyword || '');
    }
    if (prefill.clusterId) {
      setSelectedClusterId(prefill.clusterId);
      setActiveTab('authority-map');
    }
    onClearPrefill?.();
  }, [prefill, onClearPrefill]);

  const activeWebsite = useMemo(
    () => websites.find((w) => w.id === targetWebsiteId) || websites[0] || null,
    [websites, targetWebsiteId]
  );

  const siteAnalyses = useMemo(
    () => (activeWebsite ? analyses.filter((a) => a.websiteId === activeWebsite.id) : []),
    [analyses, activeWebsite]
  );
  const latestAnalysis = siteAnalyses[0] || null;

  const siteClusters = useMemo(
    () => (activeWebsite ? clusters.filter((c) => c.websiteId === activeWebsite.id) : []),
    [clusters, activeWebsite]
  );

  const siteRecs = useMemo(
    () => (activeWebsite ? recommendations.filter((r) => r.websiteId === activeWebsite.id) : []),
    [recommendations, activeWebsite]
  );

  useEffect(() => {
    if (siteClusters.length > 0 && !siteClusters.some((c) => c.id === selectedClusterId)) {
      setSelectedClusterId(siteClusters[0].id);
    }
  }, [siteClusters, selectedClusterId]);

  const selectedCluster = useMemo(
    () => siteClusters.find((c) => c.id === selectedClusterId) || siteClusters[0] || null,
    [siteClusters, selectedClusterId]
  );

  const filteredGaps = useMemo(() => {
    const raw = latestAnalysis?.gaps || [];
    const needle = gapSearch.trim().toLowerCase();
    const list = raw.filter((g) => {
      if (gapCoverageFilter !== 'all' && g.coverageState !== gapCoverageFilter) return false;
      if (gapTypeFilter !== 'all' && g.gapType !== gapTypeFilter) return false;
      if (gapPriorityFilter !== 'all' && g.priorityTier !== gapPriorityFilter) return false;
      if (
        needle &&
        !g.topic.toLowerCase().includes(needle) &&
        !g.primaryKeyword.toLowerCase().includes(needle) &&
        !g.suggestedClusterName.toLowerCase().includes(needle)
      ) {
        return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (gapSort === 'impressions_desc') {
        return (b.gscImpressions ?? -1) - (a.gscImpressions ?? -1) || b.priorityScore - a.priorityScore;
      }
      if (gapSort === 'topic_asc') {
        return a.topic.localeCompare(b.topic);
      }
      return b.priorityScore - a.priorityScore;
    });
  }, [latestAnalysis, gapSearch, gapCoverageFilter, gapTypeFilter, gapPriorityFilter, gapSort]);

  const totalGapPages = Math.max(1, Math.ceil(filteredGaps.length / gapPageSize));
  const pagedGaps = useMemo(() => {
    const safePage = Math.min(gapPage, totalGapPages);
    const start = (safePage - 1) * gapPageSize;
    return filteredGaps.slice(start, start + gapPageSize);
  }, [filteredGaps, gapPage, gapPageSize, totalGapPages]);

  const filteredClusters = useMemo(() => {
    const needle = clusterSearch.trim().toLowerCase();
    if (!needle) return siteClusters;
    return siteClusters.filter(
      (c) =>
        c.name.toLowerCase().includes(needle) ||
        c.primaryKeyword.toLowerCase().includes(needle) ||
        c.pillarTopic.toLowerCase().includes(needle) ||
        c.supportingPages.some((sp) => sp.topic.toLowerCase().includes(needle))
    );
  }, [siteClusters, clusterSearch]);

  const filteredRecommendations = useMemo(() => {
    const needle = recSearch.trim().toLowerCase();
    return siteRecs.filter((r) => {
      if (recHorizonFilter !== 'all' && r.horizon !== recHorizonFilter) return false;
      if (recStatusFilter !== 'all' && r.status !== recStatusFilter) return false;
      if (
        needle &&
        !r.recommendedTitle.toLowerCase().includes(needle) &&
        !r.primaryKeyword.toLowerCase().includes(needle) &&
        !r.clusterName.toLowerCase().includes(needle)
      ) {
        return false;
      }
      return true;
    });
  }, [siteRecs, recHorizonFilter, recStatusFilter, recSearch]);

  const recPageSize = 8;
  const totalRecPages = Math.max(1, Math.ceil(filteredRecommendations.length / recPageSize));
  const pagedRecs = useMemo(() => {
    const safePage = Math.min(recPage, totalRecPages);
    const start = (safePage - 1) * recPageSize;
    return filteredRecommendations.slice(start, start + recPageSize);
  }, [filteredRecommendations, recPage, totalRecPages]);

  // Derived coverage stats directly from saved authorized records
  const stats = useMemo(() => {
    const coveredClusters = siteClusters.filter((c) => c.coverageState === 'covered').length;
    const partialClusters = siteClusters.filter((c) => c.coverageState === 'partially_covered').length;
    const missingClusters = siteClusters.filter((c) => c.coverageState === 'missing').length;
    const unknownClusters = siteClusters.filter((c) => c.coverageState === 'unknown').length;
    const approvedClusters = siteClusters.filter((c) => c.humanApproved).length;
    const missingGaps = (latestAnalysis?.gaps || []).filter((g) => g.coverageState === 'missing').length;
    const partialGaps = (latestAnalysis?.gaps || []).filter((g) => g.coverageState === 'partially_covered').length;
    return {
      verifiedPages: latestAnalysis?.summary.totalVerifiedPages ?? 0,
      clustersCount: siteClusters.length,
      coveredClusters,
      partialClusters,
      missingClusters,
      unknownClusters,
      approvedClusters,
      totalGaps: latestAnalysis?.gaps.length ?? 0,
      missingGaps,
      partialGaps,
      savedStrategyCount: siteRecs.length,
      scheduledStrategyCount: siteRecs.filter((r) => r.status === 'scheduled' || r.linkedCalendarItemId).length,
    };
  }, [latestAnalysis, siteClusters, siteRecs]);

  const computeDuplicateWarningsForTopic = (topic: string, keyword: string): string[] => {
    return detectDuplicatesAndOverlaps({
      topic,
      primaryKeyword: keyword,
      existingPages: latestAnalysis?.existingPages || [],
      articles: activeWebsite ? articles.filter((a) => a.websiteId === activeWebsite.id) : [],
      calendarItems: activeWebsite ? calendarItems.filter((c) => c.websiteId === activeWebsite.id) : [],
      otherClusters: siteClusters,
    });
  };

  const handleRunAnalysis = async () => {
    if (!activeWebsite) return;
    setAnalyzing(true);
    try {
      const competitorUrls = competitorUrlsInput
        .split(/[\n,]+/)
        .map((u) => u.trim())
        .filter(Boolean)
        .slice(0, 3);

      const resp = await apiFetch<{
        analysis: ContentGapAnalysis;
        clusters: TopicCluster[];
        seededClustersCount: number;
        deduplicated: boolean;
      }>('/api/content-gap/analyze', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          competitorUrls,
          syncClusters: true,
        }),
      });

      onAnalysisSynced(resp.analysis);
      for (const cl of resp.clusters) {
        onClusterSynced(cl);
      }
      toast({
        title: 'Content Gap Analysis updated',
        description: `${resp.analysis.summary.totalVerifiedPages} verified pages, ${resp.analysis.gaps.length} gaps, ${resp.clusters.length} topic clusters.`,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Analysis failed',
        description:
          err instanceof ApiRequestError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Unable to run content gap analysis.',
        variant: 'error',
      });
    } finally {
      setAnalyzing(false);
    }
  };

  const handleGenerateAiClusters = async () => {
    if (!activeWebsite) return;
    setGeneratingClusters(true);
    try {
      const resp = await apiFetch<{
        draftClusters: Array<Omit<StagedAiClusterDraft, 'tempId'>>;
        modelUsed: string;
        requiresApprovalNotice: string;
      }>('/api/content-gap/clusters/generate', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          focusTopic: focusTopicInput.trim() || undefined,
        }),
      });

      setAiClusterDrafts(
        resp.draftClusters.map((dc, idx) => ({
          ...dc,
          tempId: `draft_cl_${Date.now()}_${idx}`,
        }))
      );
      setClusterNotice(resp.requiresApprovalNotice);
      setActiveTab('authority-map');
      toast({
        title: `${resp.draftClusters.length} AI cluster drafts ready for review`,
        description: 'Inspect, edit, or approve clusters before saving them.',
        variant: 'info',
      });
    } catch (err) {
      toast({
        title: 'AI cluster suggestion failed',
        description:
          err instanceof ApiRequestError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Could not suggest topic clusters.',
        variant: 'error',
      });
    } finally {
      setGeneratingClusters(false);
    }
  };

  const handleSaveDraftCluster = async (draft: StagedAiClusterDraft) => {
    if (!activeWebsite) return;
    setClusterActionBusy(true);
    try {
      const resp = await apiFetch<{ cluster: TopicCluster; deduplicated: boolean }>(
        '/api/content-gap/clusters',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: activeWebsite.id,
            analysisId: latestAnalysis?.id || null,
            name: draft.name,
            pillarTopic: draft.pillarTopic,
            primaryKeyword: draft.primaryKeyword,
            secondaryKeywords: draft.secondaryKeywords,
            searchIntent: draft.searchIntent,
            pillarPageUrl: draft.pillarPageUrl,
            pillarPageTitle: draft.pillarPageTitle,
            pillarPageStatus: draft.pillarPageStatus,
            supportingPages: draft.supportingPages,
            evidenceSources: draft.evidenceSources,
            origin: 'ai_approved',
            humanApproved: true,
          }),
        }
      );
      onClusterSynced(resp.cluster);
      setSelectedClusterId(resp.cluster.id);
      setAiClusterDrafts((prev) => prev.filter((d) => d.tempId !== draft.tempId));
      toast({
        title: `Approved & saved cluster "${resp.cluster.name}"`,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Could not save topic cluster',
        description:
          err instanceof ApiRequestError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Save failed.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleCreateManualCluster = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWebsite || !newClusterName.trim() || !newClusterKeyword.trim()) return;
    setClusterActionBusy(true);
    try {
      const subtopics = newClusterSubtopics
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s, idx) => ({
          id: `sp_manual_${idx + 1}`,
          topic: s,
          primaryKeyword: s,
        }));

      const resp = await apiFetch<{ cluster: TopicCluster }>('/api/content-gap/clusters', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          analysisId: latestAnalysis?.id || null,
          name: newClusterName.trim(),
          pillarTopic: newClusterName.trim(),
          primaryKeyword: newClusterKeyword.trim(),
          supportingPages: subtopics,
          origin: 'manual',
          humanApproved: true,
        }),
      });
      onClusterSynced(resp.cluster);
      setSelectedClusterId(resp.cluster.id);
      setNewClusterName('');
      setNewClusterKeyword('');
      setNewClusterSubtopics('');
      setShowNewClusterForm(false);
      toast({ title: `Created topic cluster "${resp.cluster.name}"`, variant: 'success' });
    } catch (err) {
      toast({
        title: 'Cluster creation failed',
        description: err instanceof Error ? err.message : 'Unable to create cluster.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleApproveCluster = async (cluster: TopicCluster) => {
    setClusterActionBusy(true);
    try {
      const resp = await apiFetch<{ cluster: TopicCluster }>(
        `/api/content-gap/clusters/${encodeURIComponent(cluster.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: 'approve',
            confirmApproval: true,
            expectedRevision: cluster.revision,
          }),
        }
      );
      onClusterSynced(resp.cluster);
      toast({ title: `Cluster "${resp.cluster.name}" approved`, variant: 'success' });
    } catch (err) {
      toast({
        title: 'Approval failed',
        description: err instanceof Error ? err.message : 'Unable to approve cluster.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleSaveClusterEdit = async (cluster: TopicCluster) => {
    if (!editClusterName.trim() || !editClusterKeyword.trim()) return;
    setClusterActionBusy(true);
    try {
      const resp = await apiFetch<{ cluster: TopicCluster }>(
        `/api/content-gap/clusters/${encodeURIComponent(cluster.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: 'update',
            name: editClusterName.trim(),
            primaryKeyword: editClusterKeyword.trim(),
            expectedRevision: cluster.revision,
          }),
        }
      );
      onClusterSynced(resp.cluster);
      setEditingClusterId(null);
      toast({
        title: 'Cluster updated',
        description: 'Material cluster edits require fresh approval.',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Could not update cluster.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleSplitCluster = async (cluster: TopicCluster) => {
    const ids = Object.entries(selectedSplitSupportingIds)
      .filter(([, checked]) => checked)
      .map(([id]) => id);
    if (ids.length === 0) return;
    setClusterActionBusy(true);
    try {
      const resp = await apiFetch<{ cluster: TopicCluster; splitCluster?: TopicCluster }>(
        `/api/content-gap/clusters/${encodeURIComponent(cluster.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: 'split',
            supportingIdsToSplit: ids,
            newClusterName: splitNewName.trim() || undefined,
            expectedRevision: cluster.revision,
          }),
        }
      );
      onClusterSynced(resp.cluster);
      if (resp.splitCluster) {
        onClusterSynced(resp.splitCluster);
      }
      setSelectedSplitSupportingIds({});
      setSplitNewName('');
      toast({
        title: 'Cluster split complete',
        description: resp.splitCluster
          ? `Created "${resp.splitCluster.name}" from selected subtopics.`
          : 'Updated cluster hierarchy.',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Split failed',
        description: err instanceof Error ? err.message : 'Unable to split cluster.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleMergeClusters = async () => {
    if (!mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId) return;
    setClusterActionBusy(true);
    try {
      const resp = await apiFetch<{ mergedCluster: TopicCluster; removedClusterId: string }>(
        '/api/content-gap/clusters/merge',
        {
          method: 'POST',
          body: JSON.stringify({
            sourceClusterId: mergeSourceId,
            targetClusterId: mergeTargetId,
            mergedName: mergeNewName.trim() || undefined,
          }),
        }
      );
      onClusterSynced(resp.mergedCluster);
      onClusterRemoved(resp.removedClusterId);
      setSelectedClusterId(resp.mergedCluster.id);
      setMergeSourceId('');
      setMergeTargetId('');
      setMergeNewName('');
      toast({
        title: `Merged into "${resp.mergedCluster.name}"`,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Merge failed',
        description: err instanceof Error ? err.message : 'Unable to merge clusters.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleDeleteCluster = async (clusterId: string) => {
    setClusterActionBusy(true);
    try {
      await apiFetch<{ deletedClusterId: string }>(
        `/api/content-gap/clusters/${encodeURIComponent(clusterId)}`,
        { method: 'DELETE' }
      );
      onClusterRemoved(clusterId);
      toast({ title: 'Topic cluster deleted', variant: 'info' });
    } catch (err) {
      toast({
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Could not delete cluster.',
        variant: 'error',
      });
    } finally {
      setClusterActionBusy(false);
    }
  };

  const handleGenerateStrategy = async () => {
    if (!activeWebsite) return;
    setGeneratingStrategy(true);
    try {
      const resp = await apiFetch<{
        strategyItems: Array<Omit<StagedStrategyItem, 'tempId' | 'selected' | 'reviewDecision'>>;
        modelUsed: string;
        dataNotice: string;
      }>('/api/content-gap/strategy/generate', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          horizon: strategyHorizon,
          goals: strategyGoals.trim() || undefined,
        }),
      });
      setStagedStrategyItems(
        resp.strategyItems.map((it, idx) => ({
          ...it,
          tempId: `stg_${Date.now()}_${idx}`,
          selected: true,
          reviewDecision: 'accepted',
        }))
      );
      setStrategyNotice(resp.dataNotice);
      setActiveTab('strategy');
      toast({
        title: `Generated ${resp.strategyItems.length} ${strategyHorizon} strategy recommendations`,
        description: 'Review, edit, or reject items before saving to your strategy backlog.',
        variant: 'info',
      });
    } catch (err) {
      toast({
        title: 'Strategy generation failed',
        description: err instanceof Error ? err.message : 'Could not generate roadmap.',
        variant: 'error',
      });
    } finally {
      setGeneratingStrategy(false);
    }
  };

  const handleSaveSelectedStrategy = async () => {
    if (!activeWebsite) return;
    const toSave = stagedStrategyItems.filter(
      (i) => i.selected && i.reviewDecision === 'accepted'
    );
    if (toSave.length === 0) {
      toast({
        title: 'No accepted items selected',
        description: 'Select and accept at least one recommendation before saving.',
        variant: 'info',
      });
      return;
    }
    setSavingStrategy(true);
    try {
      const resp = await apiFetch<{
        recommendations: ContentGapRecommendation[];
        deduplicatedCount: number;
      }>('/api/content-gap/recommendations/save', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          recommendations: toSave.map((item) => ({
            ...item,
            analysisId: latestAnalysis?.id || null,
            status: 'accepted',
          })),
        }),
      });
      for (const rec of resp.recommendations) {
        onRecommendationSynced(rec);
      }
      const savedKeys = new Set(toSave.map((i) => i.tempId));
      setStagedStrategyItems((prev) => prev.filter((i) => !savedKeys.has(i.tempId)));
      toast({
        title: `Saved ${resp.recommendations.length} strategy recommendations`,
        description:
          resp.deduplicatedCount > 0
            ? `${resp.deduplicatedCount} existing matching recommendations were deduplicated.`
            : undefined,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Save failed',
        description: err instanceof Error ? err.message : 'Could not save recommendations.',
        variant: 'error',
      });
    } finally {
      setSavingStrategy(false);
    }
  };

  const handleUpdateSavedRec = async (
    rec: ContentGapRecommendation,
    patch: {
      status?: ContentGapRecommendationStatus;
      recommendedTitle?: string;
      primaryKeyword?: string;
      suggestedDeadline?: string;
      horizon?: ContentGapStrategyHorizon;
    }
  ) => {
    setRecBusyId(rec.id);
    try {
      const resp = await apiFetch<{ recommendation: ContentGapRecommendation }>(
        `/api/content-gap/recommendations/${encodeURIComponent(rec.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            expectedRevision: rec.revision,
            ...patch,
          }),
        }
      );
      onRecommendationSynced(resp.recommendation);
      setEditingRecId(null);
      toast({ title: 'Strategy recommendation updated', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Could not update recommendation.',
        variant: 'error',
      });
    } finally {
      setRecBusyId(null);
    }
  };

  const openHandoffDialog = (params: Omit<PendingHandoffConfirm, 'duplicateWarnings'> & { duplicateWarnings?: string[] }) => {
    const computedDup =
      params.duplicateWarnings && params.duplicateWarnings.length > 0
        ? params.duplicateWarnings
        : computeDuplicateWarningsForTopic(
            params.title || params.keyword || '',
            params.keyword || params.title || ''
          );
    setPendingHandoff({
      ...params,
      duplicateWarnings: computedDup,
    });
  };

  const handleConfirmHandoff = async () => {
    if (!pendingHandoff) return;
    if (pendingHandoff.isCalendarServerHandoff && pendingHandoff.recommendation) {
      setConfirmingHandoff(true);
      try {
        const resp = await apiFetch<{
          recommendation: ContentGapRecommendation;
          calendarItem: ContentCalendarItem;
          deduplicated: boolean;
        }>(
          `/api/content-gap/recommendations/${encodeURIComponent(pendingHandoff.recommendation.id)}/handoff`,
          {
            method: 'POST',
            body: JSON.stringify({
              confirmCreate: true,
              targetModule: 'content-calendar',
            }),
          }
        );
        onRecommendationSynced(resp.recommendation);
        onCalendarItemSynced?.(resp.calendarItem);
        toast({
          title: resp.deduplicated
            ? 'Linked to existing calendar item (duplicate prevented)'
            : 'Scheduled in SEO Content Calendar',
          description: resp.calendarItem.title,
          variant: 'success',
        });
        setPendingHandoff(null);
      } catch (err) {
        toast({
          title: 'Calendar scheduling failed',
          description: err instanceof Error ? err.message : 'Could not add item to calendar.',
          variant: 'error',
        });
      } finally {
        setConfirmingHandoff(false);
      }
      return;
    }

    onHandoffToModule({
      targetModule: pendingHandoff.targetModule,
      websiteId: pendingHandoff.websiteId,
      targetUrl: pendingHandoff.targetUrl,
      keyword: pendingHandoff.keyword,
      title: pendingHandoff.title,
      contentType: pendingHandoff.contentType,
      duplicateWarnings: pendingHandoff.duplicateWarnings,
      recommendation: pendingHandoff.recommendation,
    });
    setPendingHandoff(null);
  };

  const handleExportCsv = () => {
    const csv = buildContentGapCsv({
      analysis: latestAnalysis,
      clusters: siteClusters,
      recommendations: siteRecs,
    });
    downloadTextFile(
      `rankpilot-content-gap-${activeWebsite?.domain || 'workspace'}-${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
      'text/csv;charset=utf-8;'
    );
  };

  const handleExportMarkdown = () => {
    const md = buildContentStrategyMarkdown({
      websiteName: activeWebsite?.name || activeWebsite?.domain || 'Website',
      analysis: latestAnalysis,
      clusters: siteClusters,
      recommendations: siteRecs,
    });
    downloadTextFile(
      `rankpilot-content-strategy-${activeWebsite?.domain || 'workspace'}-${new Date().toISOString().slice(0, 10)}.md`,
      md,
      'text/markdown;charset=utf-8;'
    );
  };

  if (websites.length === 0) {
    return (
      <EmptyState
        title="Add a website to analyze Content Gaps & Topical Authority"
        description="Connect a website, crawl your site, or sync WordPress, Keyword Research, and Search Console data to build topic clusters and a 30/60/90-day content roadmap."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Toolbar & Analysis Controls */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
                Content Gap &amp; Topical Authority
              </h2>
              {latestAnalysis && (
                <StatusText
                  label={`Coverage: ${latestAnalysis.coverageStatus} · ${latestAnalysis.dataFreshness}`}
                  tone={
                    latestAnalysis.coverageStatus === 'complete'
                      ? 'success'
                      : latestAnalysis.coverageStatus === 'not_crawled'
                        ? 'warning'
                        : 'info'
                  }
                />
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Synthesizes website crawls, audits, Search Console, Keyword Research, WordPress catalog, Articles, Content Calendar, Content Refresh, and Internal Linking into actionable topic clusters and roadmaps.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={handleExportMarkdown}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>Export Strategy MD</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <div className="lg:col-span-4">
            <label
              htmlFor="cg-website-select"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
            >
              Target Website
            </label>
            <select
              id="cg-website-select"
              value={activeWebsite?.id || ''}
              onChange={(e) => setTargetWebsiteId(e.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {websites.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.domain})
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-5">
            <label
              htmlFor="cg-competitor-urls"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1"
            >
              Optional Competitor Page URLs (up to 3 public URLs, comma-separated)
            </label>
            <input
              id="cg-competitor-urls"
              type="text"
              value={competitorUrlsInput}
              onChange={(e) => setCompetitorUrlsInput(e.target.value)}
              placeholder="https://competitor.com/topic-guide"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <div className="lg:col-span-3 flex items-end gap-2">
            <button
              type="button"
              onClick={handleRunAnalysis}
              disabled={analyzing || !activeWebsite}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-60"
            >
              {analyzing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{analyzing ? 'Analyzing...' : 'Run Content Gap Analysis'}</span>
            </button>
          </div>
        </div>

        {/* Permission Denied / Error Isolation Banner */}
        {(permissionDenied || error) && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 flex flex-wrap items-center justify-between gap-3 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
            <div className="flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error || 'Unable to load Content Gap data.'}</span>
            </div>
            <button
              type="button"
              onClick={onRetryLoad}
              className="rounded-md border border-red-300 bg-white px-2.5 py-1 font-medium text-red-800 hover:bg-red-100 dark:border-red-800 dark:bg-slate-900 dark:text-red-200"
            >
              Retry
            </button>
          </div>
        )}

        {/* Incomplete / Stale Data Transparency Banner */}
        {latestAnalysis &&
          (latestAnalysis.coverageStatus !== 'complete' ||
            latestAnalysis.dataFreshness === 'stale' ||
            latestAnalysis.limitations.length > 0) && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/90 p-3 text-xs text-amber-900 space-y-1 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Coverage &amp; Data Scope Notice ({latestAnalysis.coverageStatus} · freshness: {latestAnalysis.dataFreshness})
                </span>
              </div>
              <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                {latestAnalysis.limitations.slice(0, 4).map((lim, idx) => (
                  <li key={idx}>{lim}</li>
                ))}
              </ul>
            </div>
          )}
      </div>

      {/* KPI Summary & Transparent Internal Coverage Indicator */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="lg:col-span-5 rounded-xl border border-slate-200 bg-white p-5 space-y-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                {CONTENT_GAP_SCORE_LABEL}
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-3xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
                  {latestAnalysis ? latestAnalysis.coverageScore.overallScore : '—'}
                </span>
                <span className="text-xs text-slate-500">/ 100</span>
              </div>
            </div>
            <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
              <HelpCircle className="h-3 w-3" />
              Internal Metric
            </span>
          </div>

          {latestAnalysis ? (
            <div className="space-y-2">
              {latestAnalysis.coverageScore.dimensions.map((dim) => (
                <div key={dim.key} className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-slate-700 dark:text-slate-300">{dim.label}</span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {dim.score}/{dim.maxScore}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                    <div
                      className="h-full rounded-full bg-indigo-600 dark:bg-indigo-400"
                      style={{
                        width: `${Math.min(100, Math.round((dim.score / Math.max(1, dim.maxScore)) * 100))}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              Run Content Gap Analysis to compute your internal topic coverage breakdown across saved workspace records.
            </p>
          )}

          <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400 border-t border-slate-100 pt-2 dark:border-slate-800">
            {latestAnalysis?.coverageScore.disclaimer || CONTENT_GAP_SCORE_DISCLAIMER}
          </p>
        </div>

        <div className="lg:col-span-7 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="text-xs text-slate-500 dark:text-slate-400">Verified Pages</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {stats.verifiedPages}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {latestAnalysis ? `Updated ${formatDateTime(latestAnalysis.analyzedAt)}` : 'Run analysis'}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="text-xs text-slate-500 dark:text-slate-400">Topic Clusters</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {stats.clustersCount}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {stats.coveredClusters} covered · {stats.partialClusters} partial · {stats.approvedClusters} approved
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="text-xs text-slate-500 dark:text-slate-400">Content Gaps</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {stats.totalGaps}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {stats.missingGaps} missing · {stats.partialGaps} partial
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="text-xs text-slate-500 dark:text-slate-400">Strategy Roadmap</div>
            <div className="mt-1 font-mono text-2xl font-bold tabular-nums">
              {stats.savedStrategyCount}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {stats.scheduledStrategyCount} scheduled to calendar
            </div>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
        {(
          [
            { id: 'overview', label: `Content Gaps (${stats.totalGaps})`, icon: Layers },
            { id: 'authority-map', label: `Topical Authority Map & Clusters (${stats.clustersCount})`, icon: LayoutGrid },
            { id: 'strategy', label: `30/60/90-Day Strategy (${stats.savedStrategyCount})`, icon: Sparkles },
            {
              id: 'competitors',
              label: `Competitor Opportunities (${latestAnalysis?.competitorEvidence.length ?? 0})`,
              icon: Globe,
            },
          ] as Array<{ id: ContentGapTab; label: string; icon: React.ComponentType<{ className?: string }> }>
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                active
                  ? 'bg-indigo-600 text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {loading && !latestAnalysis && siteClusters.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <TableSkeleton rows={5} />
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* TAB 1: Content Gaps & Opportunities Overview                          */}
      {/* ===================================================================== */}
      {activeTab === 'overview' && (
        <div className="space-y-4">
          {!latestAnalysis ? (
            <EmptyState
              title="No Content Gap Analysis saved for this website yet"
              description="Click Run Content Gap Analysis above to synthesize your website crawl, audits, Search Console, Keyword Research, WordPress catalog, and existing articles."
              actionLabel={analyzing ? 'Analyzing...' : 'Run Content Gap Analysis'}
              onAction={handleRunAnalysis}
            />
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
              {/* Filters */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <div className="lg:col-span-2 relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="text"
                    value={gapSearch}
                    onChange={(e) => {
                      setGapSearch(e.target.value);
                      setGapPage(1);
                    }}
                    placeholder="Filter gaps by topic, keyword, or cluster..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-3 py-2 text-xs outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>
                <select
                  value={gapCoverageFilter}
                  onChange={(e) => {
                    setGapCoverageFilter(e.target.value as 'all' | ContentGapCoverageState);
                    setGapPage(1);
                  }}
                  aria-label="Filter by coverage state"
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="all">All Coverage States</option>
                  <option value="missing">Missing</option>
                  <option value="partially_covered">Partially Covered</option>
                  <option value="covered">Covered</option>
                  <option value="unknown">Unknown</option>
                </select>
                <select
                  value={gapTypeFilter}
                  onChange={(e) => {
                    setGapTypeFilter(e.target.value as 'all' | ContentGapType);
                    setGapPage(1);
                  }}
                  aria-label="Filter by gap type"
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="all">All Gap Types</option>
                  <option value="missing_topic">Missing Topic</option>
                  <option value="partial_coverage">Partial Coverage</option>
                  <option value="keyword_opportunity">Keyword Opportunity</option>
                  <option value="competitor_gap">Competitor Gap</option>
                  <option value="thin_or_stale_overlap">Thin / Stale Overlap</option>
                </select>
                <div className="flex gap-2">
                  <select
                    value={gapPriorityFilter}
                    onChange={(e) => {
                      setGapPriorityFilter(e.target.value as 'all' | ContentGapPriorityTier);
                      setGapPage(1);
                    }}
                    aria-label="Filter by priority"
                    className="w-1/2 rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="all">All Priority</option>
                    <option value="Critical">Critical</option>
                    <option value="High">High</option>
                    <option value="Medium">Medium</option>
                    <option value="Low">Low</option>
                  </select>
                  <select
                    value={gapSort}
                    onChange={(e) => setGapSort(e.target.value as GapSortOption)}
                    aria-label="Sort gaps"
                    className="w-1/2 rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
                  >
                    <option value="priority_desc">Sort: Priority</option>
                    <option value="impressions_desc">Sort: GSC Impr</option>
                    <option value="topic_asc">Sort: Topic A-Z</option>
                  </select>
                </div>
              </div>

              {pagedGaps.length === 0 ? (
                <p className="py-8 text-center text-xs text-slate-500">
                  No content gap opportunities match the active filters.
                </p>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800">
                  {pagedGaps.map((gap) => (
                    <div key={gap.id} className="py-4 space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                              {gap.topic}
                            </span>
                            <span
                              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${coverageBadgeClasses(
                                gap.coverageState
                              )}`}
                            >
                              {coverageLabel(gap.coverageState)}
                            </span>
                            <span className={`font-mono text-[11px] font-semibold ${priorityColorClass(gap.priorityTier)}`}>
                              {gap.priorityTier} ({gap.priorityScore}/100)
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                              {gap.searchIntent} · {gap.recommendedAssetType.replace(/_/g, ' ')}
                            </span>
                          </div>
                          <div className="text-xs text-slate-600 dark:text-slate-400">
                            Keyword: <strong className="text-slate-800 dark:text-slate-200">{gap.primaryKeyword}</strong> · Cluster:{' '}
                            <span>{gap.suggestedClusterName}</span> · Evidence: <span className="font-mono text-[11px]">{gap.evidenceBasis}</span>
                            {gap.gscImpressions !== null && (
                              <span> · GSC: {gap.gscImpressions.toLocaleString()} impr (#{gap.gscPosition?.toFixed(1) || '—'})</span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'article-writer',
                                label: 'Write Article in AI Article Writer',
                                websiteId: activeWebsite!.id,
                                keyword: gap.primaryKeyword,
                                title: gap.topic,
                                contentType: gap.recommendedAssetType,
                                duplicateWarnings: gap.duplicateWarnings,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-700"
                          >
                            <FileEdit className="h-3 w-3" />
                            <span>Write Article</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'content-calendar',
                                label: 'Schedule in SEO Content Calendar',
                                websiteId: activeWebsite!.id,
                                keyword: gap.primaryKeyword,
                                title: gap.topic,
                                contentType: gap.recommendedAssetType,
                                duplicateWarnings: gap.duplicateWarnings,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            <CalendarPlus className="h-3 w-3" />
                            <span>Add to Calendar</span>
                          </button>
                          {gap.existingUrls[0] && (
                            <button
                              type="button"
                              onClick={() =>
                                openHandoffDialog({
                                  targetModule: 'content-refresh',
                                  label: 'Open in Content Refresh Automation',
                                  websiteId: activeWebsite!.id,
                                  targetUrl: gap.existingUrls[0],
                                  keyword: gap.primaryKeyword,
                                  title: gap.topic,
                                  duplicateWarnings: gap.duplicateWarnings,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                            >
                              <RefreshCw className="h-3 w-3" />
                              <span>Content Refresh</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'internal-linking',
                                label: 'Review Internal Links',
                                websiteId: activeWebsite!.id,
                                targetUrl: gap.existingUrls[0],
                                keyword: gap.primaryKeyword,
                                title: gap.topic,
                                duplicateWarnings: [],
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            <Link2 className="h-3 w-3" />
                            <span>Internal Links</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'keyword-research',
                                label: 'Inspect in Keyword Research',
                                websiteId: activeWebsite!.id,
                                keyword: gap.primaryKeyword,
                                duplicateWarnings: [],
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            <span>Keywords</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'search-console',
                                label: 'Inspect in Google Search Console',
                                websiteId: activeWebsite!.id,
                                keyword: gap.primaryKeyword,
                                targetUrl: gap.existingUrls[0],
                                duplicateWarnings: [],
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            <span>GSC</span>
                          </button>
                        </div>
                      </div>

                      {gap.evidenceNotes.length > 0 && (
                        <div className="text-[11px] text-slate-600 dark:text-slate-400">
                          Evidence: {gap.evidenceNotes.join(' · ')}
                        </div>
                      )}
                      {gap.existingUrls.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <span className="text-slate-500">Verified Own URLs:</span>
                          {gap.existingUrls.map((u) => (
                            <span key={u} className="font-mono text-indigo-600 dark:text-indigo-400">
                              {u}
                            </span>
                          ))}
                        </div>
                      )}
                      {gap.duplicateWarnings.length > 0 && (
                        <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                          Overlap notice: {gap.duplicateWarnings.join(' · ')}
                        </div>
                      )}
                      <div className="text-[11px] text-slate-400 dark:text-slate-500">
                        {gap.limitationNote}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Pagination */}
              {totalGapPages > 1 && (
                <div className="flex items-center justify-between pt-3 border-t border-slate-200 text-xs dark:border-slate-800">
                  <span className="text-slate-500">
                    Page {Math.min(gapPage, totalGapPages)} of {totalGapPages} ({filteredGaps.length} gaps)
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={gapPage <= 1}
                      onClick={() => setGapPage((p) => Math.max(1, p - 1))}
                      className="rounded-md border border-slate-200 px-3 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={gapPage >= totalGapPages}
                      onClick={() => setGapPage((p) => Math.min(totalGapPages, p + 1))}
                      className="rounded-md border border-slate-200 px-3 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: Topical Authority Map & Editable Topic Clusters                */}
      {/* ===================================================================== */}
      {activeTab === 'authority-map' && (
        <div className="space-y-5">
          {/* Cluster Toolbar: AI Cluster Suggestions, Manual Create, Merge, View Mode */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={focusTopicInput}
                  onChange={(e) => setFocusTopicInput(e.target.value)}
                  placeholder="Optional focus topic for AI clusters..."
                  className="w-60 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800"
                />
                <button
                  type="button"
                  onClick={handleGenerateAiClusters}
                  disabled={generatingClusters || !activeWebsite}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {generatingClusters ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>{generatingClusters ? 'Suggesting...' : 'Suggest AI Topic Clusters'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowNewClusterForm((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Cluster</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setAuthorityViewMode('map')}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium ${
                    authorityViewMode === 'map'
                      ? 'bg-slate-900 text-white dark:bg-indigo-600'
                      : 'border border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300'
                  }`}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                  <span>Visual Authority Map</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAuthorityViewMode('table')}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium ${
                    authorityViewMode === 'table'
                      ? 'bg-slate-900 text-white dark:bg-indigo-600'
                      : 'border border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300'
                  }`}
                >
                  <TableIcon className="h-3.5 w-3.5" />
                  <span>Accessible List / Table</span>
                </button>
              </div>
            </div>

            {/* Color-coded Coverage Legend */}
            <div className="flex flex-wrap items-center gap-3 text-[11px] pt-1">
              <span className="font-semibold text-slate-500">Map Coverage Legend:</span>
              <span className={`rounded border px-2 py-0.5 font-medium ${coverageBadgeClasses('covered')}`}>
                Covered
              </span>
              <span className={`rounded border px-2 py-0.5 font-medium ${coverageBadgeClasses('partially_covered')}`}>
                Partially Covered
              </span>
              <span className={`rounded border px-2 py-0.5 font-medium ${coverageBadgeClasses('missing')}`}>
                Missing
              </span>
              <span className={`rounded border px-2 py-0.5 font-medium ${coverageBadgeClasses('unknown')}`}>
                Unknown Coverage
              </span>
            </div>

            {/* Manual Cluster Form */}
            {showNewClusterForm && (
              <form
                onSubmit={handleCreateManualCluster}
                className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3 dark:border-slate-700 dark:bg-slate-800/50"
              >
                <div className="text-xs font-semibold">Create Manual Topic Cluster</div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <input
                    type="text"
                    required
                    value={newClusterName}
                    onChange={(e) => setNewClusterName(e.target.value)}
                    placeholder="Cluster / Pillar Name"
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                  <input
                    type="text"
                    required
                    value={newClusterKeyword}
                    onChange={(e) => setNewClusterKeyword(e.target.value)}
                    placeholder="Primary Pillar Keyword"
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                  <input
                    type="text"
                    value={newClusterSubtopics}
                    onChange={(e) => setNewClusterSubtopics(e.target.value)}
                    placeholder="Supporting topics (comma-separated)"
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={clusterActionBusy}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                  >
                    Save Topic Cluster
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowNewClusterForm(false)}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs dark:border-slate-700"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {/* Staged AI Cluster Drafts (Must Review & Approve Before Saving) */}
            {aiClusterDrafts.length > 0 && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-4 space-y-3 dark:border-indigo-900/60 dark:bg-indigo-950/20">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                      Staged AI Topic Cluster Suggestions ({aiClusterDrafts.length})
                    </div>
                    <p className="text-[11px] text-indigo-700 dark:text-indigo-300">
                      {clusterNotice ||
                        'Review, edit, or discard AI-suggested clusters before approving and saving them.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAiClusterDrafts([])}
                    className="text-[11px] text-slate-600 hover:underline dark:text-slate-400"
                  >
                    Dismiss All Drafts
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {aiClusterDrafts.map((draft) => (
                    <div
                      key={draft.tempId}
                      className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-2.5 dark:border-slate-700 dark:bg-slate-900"
                    >
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          value={draft.name}
                          onChange={(e) =>
                            setAiClusterDrafts((prev) =>
                              prev.map((d) =>
                                d.tempId === draft.tempId ? { ...d, name: e.target.value } : d
                              )
                            )
                          }
                          aria-label="Draft cluster name"
                          className="rounded border border-slate-200 px-2.5 py-1 text-xs font-semibold dark:border-slate-700 dark:bg-slate-800"
                        />
                        <input
                          type="text"
                          value={draft.primaryKeyword}
                          onChange={(e) =>
                            setAiClusterDrafts((prev) =>
                              prev.map((d) =>
                                d.tempId === draft.tempId
                                  ? { ...d, primaryKeyword: e.target.value }
                                  : d
                              )
                            )
                          }
                          aria-label="Draft primary keyword"
                          className="rounded border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                        />
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Pillar URL: {draft.pillarPageUrl || 'None verified yet'} · Supporting topics:{' '}
                        {draft.supportingPages.map((s) => s.topic).join(', ') || 'None'}
                      </div>
                      {draft.duplicateWarnings.length > 0 && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-300">
                          Overlap: {draft.duplicateWarnings.join(' · ')}
                        </div>
                      )}
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={clusterActionBusy}
                          onClick={() => handleSaveDraftCluster(draft)}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                        >
                          <Check className="h-3 w-3" />
                          <span>Approve &amp; Save Cluster</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setAiClusterDrafts((prev) =>
                              prev.filter((d) => d.tempId !== draft.tempId)
                            )
                          }
                          className="rounded-md border border-slate-200 px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {siteClusters.length === 0 ? (
            <EmptyState
              title="No topic clusters saved yet"
              description="Run Content Gap Analysis to auto-seed topic clusters from your workspace data, or generate AI cluster suggestions to review and approve."
              actionLabel="Run Content Gap Analysis"
              onAction={handleRunAnalysis}
            />
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Left: Visual Map OR Accessible Table */}
              <div className="lg:col-span-7 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <input
                    type="text"
                    value={clusterSearch}
                    onChange={(e) => setClusterSearch(e.target.value)}
                    placeholder="Search topic clusters or subtopics..."
                    className="w-64 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-900"
                  />
                  {siteClusters.length >= 2 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <select
                        value={mergeSourceId}
                        onChange={(e) => setMergeSourceId(e.target.value)}
                        aria-label="Merge source cluster"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-900"
                      >
                        <option value="">Merge from...</option>
                        {siteClusters.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <span className="text-slate-400">→</span>
                      <select
                        value={mergeTargetId}
                        onChange={(e) => setMergeTargetId(e.target.value)}
                        aria-label="Merge target cluster"
                        className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-900"
                      >
                        <option value="">Into cluster...</option>
                        {siteClusters.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={
                          clusterActionBusy ||
                          !mergeSourceId ||
                          !mergeTargetId ||
                          mergeSourceId === mergeTargetId
                        }
                        onClick={handleMergeClusters}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900"
                      >
                        <GitMerge className="h-3 w-3" />
                        <span>Merge</span>
                      </button>
                    </div>
                  )}
                </div>

                {authorityViewMode === 'map' ? (
                  <div className="space-y-3" role="tree" aria-label="Topical Authority Visual Map">
                    {filteredClusters.map((cluster) => {
                      const isExpanded = expandedClusterIds[cluster.id] ?? true;
                      const isSelected = selectedCluster?.id === cluster.id;
                      return (
                        <div
                          key={cluster.id}
                          role="treeitem"
                          aria-expanded={isExpanded}
                          aria-selected={isSelected}
                          className={`rounded-xl border p-4 transition-colors ${
                            isSelected
                              ? 'border-indigo-500 bg-indigo-50/30 dark:border-indigo-500 dark:bg-indigo-950/20'
                              : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedClusterIds((prev) => ({
                                    ...prev,
                                    [cluster.id]: !isExpanded,
                                  }))
                                }
                                aria-label={isExpanded ? 'Collapse cluster' : 'Expand cluster'}
                                className="rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-4 w-4" />
                                ) : (
                                  <ChevronRight className="h-4 w-4" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => setSelectedClusterId(cluster.id)}
                                className="text-left min-w-0"
                              >
                                <div className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                                  {cluster.name}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  Pillar: <strong>{cluster.primaryKeyword}</strong> · Coverage{' '}
                                  {cluster.coverageRatio}% · Internal link gaps:{' '}
                                  {cluster.internalLinkStatus.missingInternalLinksCount}
                                </div>
                              </button>
                            </div>

                            <div className="flex items-center gap-2">
                              <span
                                className={`rounded border px-2 py-0.5 text-[11px] font-medium ${coverageBadgeClasses(
                                  cluster.coverageState
                                )}`}
                              >
                                {coverageLabel(cluster.coverageState)}
                              </span>
                              {cluster.humanApproved ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                                  <CheckCircle2 className="h-3 w-3" />
                                  Approved
                                </span>
                              ) : (
                                <span className="text-[11px] text-amber-600 dark:text-amber-400">
                                  Unapproved
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Visual Tree Branches for Supporting Topics */}
                          {isExpanded && (
                            <div className="mt-3 pl-6 border-l-2 border-indigo-200 dark:border-indigo-900 space-y-2">
                              <div className="text-[11px] font-medium text-slate-500">
                                Pillar Page:{' '}
                                {cluster.pillarPageUrl ? (
                                  <span className="font-mono text-indigo-600 dark:text-indigo-400">
                                    {cluster.pillarPageUrl}
                                  </span>
                                ) : (
                                  <span className="text-amber-700 dark:text-amber-400">
                                    Not mapped yet ({cluster.pillarPageStatus})
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {cluster.supportingPages.map((sp) => (
                                  <button
                                    key={sp.id}
                                    type="button"
                                    onClick={() => setSelectedClusterId(cluster.id)}
                                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium text-left transition-colors ${coverageBadgeClasses(
                                      sp.coverageState
                                    )}`}
                                  >
                                    <span>{sp.topic}</span>
                                    {sp.existingUrl && (
                                      <Check className="h-3 w-3 shrink-0" />
                                    )}
                                  </button>
                                ))}
                                {cluster.supportingPages.length === 0 && (
                                  <span className="text-[11px] text-slate-400">
                                    No supporting pages mapped in this cluster yet.
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-800 dark:bg-slate-800/40">
                        <tr>
                          <th className="px-4 py-2.5 font-medium">Cluster</th>
                          <th className="px-4 py-2.5 font-medium">Pillar Keyword</th>
                          <th className="px-4 py-2.5 font-medium">Coverage</th>
                          <th className="px-4 py-2.5 font-medium">Supporting</th>
                          <th className="px-4 py-2.5 font-medium">Link Gaps</th>
                          <th className="px-4 py-2.5 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {filteredClusters.map((c) => (
                          <tr
                            key={c.id}
                            onClick={() => setSelectedClusterId(c.id)}
                            className={`cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 ${
                              selectedCluster?.id === c.id ? 'bg-indigo-50/40 dark:bg-indigo-950/20' : ''
                            }`}
                          >
                            <td className="px-4 py-2.5 font-medium">{c.name}</td>
                            <td className="px-4 py-2.5">{c.primaryKeyword}</td>
                            <td className="px-4 py-2.5">
                              <span
                                className={`rounded border px-2 py-0.5 text-[11px] ${coverageBadgeClasses(
                                  c.coverageState
                                )}`}
                              >
                                {coverageLabel(c.coverageState)} ({c.coverageRatio}%)
                              </span>
                            </td>
                            <td className="px-4 py-2.5 font-mono">{c.supportingPages.length}</td>
                            <td className="px-4 py-2.5 font-mono">
                              {c.internalLinkStatus.missingInternalLinksCount}
                            </td>
                            <td className="px-4 py-2.5">
                              {c.humanApproved ? 'Approved' : 'Review'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Right: Cluster Inspector, Edit/Approve, Split & Module Handoffs */}
              <div className="lg:col-span-5">
                {selectedCluster ? (
                  <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 sticky top-20 dark:border-slate-800 dark:bg-slate-900">
                    <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                          Cluster Inspector ({selectedCluster.origin})
                        </div>
                        <h3 className="font-display text-base font-bold truncate">
                          {selectedCluster.name}
                        </h3>
                        <div className="text-xs text-slate-500">
                          Primary Keyword: <strong>{selectedCluster.primaryKeyword}</strong> · rev #{selectedCluster.revision}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingClusterId(selectedCluster.id);
                            setEditClusterName(selectedCluster.name);
                            setEditClusterKeyword(selectedCluster.primaryKeyword);
                          }}
                          aria-label="Edit topic cluster"
                          className="rounded border border-slate-200 p-1.5 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={clusterActionBusy}
                          onClick={() => handleDeleteCluster(selectedCluster.id)}
                          aria-label="Delete topic cluster"
                          className="rounded border border-slate-200 p-1.5 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:hover:bg-red-950/30"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {editingClusterId === selectedCluster.id && (
                      <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 space-y-2 dark:border-indigo-900/50 dark:bg-indigo-950/20">
                        <input
                          type="text"
                          value={editClusterName}
                          onChange={(e) => setEditClusterName(e.target.value)}
                          placeholder="Cluster Name"
                          className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                        <input
                          type="text"
                          value={editClusterKeyword}
                          onChange={(e) => setEditClusterKeyword(e.target.value)}
                          placeholder="Primary Keyword"
                          className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={clusterActionBusy}
                            onClick={() => handleSaveClusterEdit(selectedCluster)}
                            className="rounded bg-indigo-600 px-3 py-1 text-xs font-medium text-white"
                          >
                            Save Changes
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingClusterId(null)}
                            className="rounded border border-slate-200 px-3 py-1 text-xs dark:border-slate-700"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      {!selectedCluster.humanApproved && (
                        <button
                          type="button"
                          disabled={clusterActionBusy}
                          onClick={() => handleApproveCluster(selectedCluster)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Approve Cluster</span>
                        </button>
                      )}
                      {!selectedCluster.pillarPageUrl && (
                        <button
                          type="button"
                          onClick={() =>
                            openHandoffDialog({
                              targetModule: 'article-writer',
                              label: 'Create Pillar Page in AI Article Writer',
                              websiteId: activeWebsite!.id,
                              keyword: selectedCluster.primaryKeyword,
                              title: selectedCluster.pillarTopic,
                              contentType: 'pillar_content',
                              duplicateWarnings: selectedCluster.duplicateWarnings,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                        >
                          <FileEdit className="h-3.5 w-3.5" />
                          <span>Write Pillar Page</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          openHandoffDialog({
                            targetModule: 'internal-linking',
                            label: 'Review Cluster Internal Links',
                            websiteId: activeWebsite!.id,
                            targetUrl: selectedCluster.pillarPageUrl || undefined,
                            keyword: selectedCluster.primaryKeyword,
                            duplicateWarnings: [],
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        <span>Check Internal Links</span>
                      </button>
                    </div>

                    {selectedCluster.duplicateWarnings.length > 0 && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                        Overlap Warning: {selectedCluster.duplicateWarnings.join(' · ')}
                      </div>
                    )}

                    {/* Supporting Pages + Split Selection */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs font-semibold">
                        <span>Supporting Topics &amp; Articles ({selectedCluster.supportingPages.length})</span>
                        <span className="text-[11px] font-normal text-slate-500">
                          {selectedCluster.internalLinkStatus.linkedToPillarCount}/
                          {selectedCluster.internalLinkStatus.totalSupporting} linked
                        </span>
                      </div>

                      <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                        {selectedCluster.supportingPages.map((sp) => (
                          <div key={sp.id} className="p-2.5 flex items-start justify-between gap-2 text-xs">
                            <label className="flex items-start gap-2 min-w-0 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(selectedSplitSupportingIds[sp.id])}
                                onChange={(e) =>
                                  setSelectedSplitSupportingIds((prev) => ({
                                    ...prev,
                                    [sp.id]: e.target.checked,
                                  }))
                                }
                                className="mt-0.5"
                              />
                              <div className="min-w-0">
                                <div className="font-medium truncate">{sp.topic}</div>
                                <div className="text-[11px] text-slate-500 truncate">
                                  {sp.existingUrl || sp.recommendedAction}
                                </div>
                              </div>
                            </label>
                            <div className="flex items-center gap-1 shrink-0">
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] ${coverageBadgeClasses(
                                  sp.coverageState
                                )}`}
                              >
                                {coverageLabel(sp.coverageState)}
                              </span>
                              {!sp.existingUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openHandoffDialog({
                                      targetModule: 'article-writer',
                                      label: 'Draft Supporting Article',
                                      websiteId: activeWebsite!.id,
                                      keyword: sp.primaryKeyword,
                                      title: sp.topic,
                                    })
                                  }
                                  className="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] hover:bg-slate-50 dark:border-slate-700"
                                >
                                  Write
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>

                      {Object.values(selectedSplitSupportingIds).some(Boolean) && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <input
                            type="text"
                            value={splitNewName}
                            onChange={(e) => setSplitNewName(e.target.value)}
                            placeholder="New split cluster name (optional)"
                            className="flex-1 rounded border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                          />
                          <button
                            type="button"
                            disabled={clusterActionBusy}
                            onClick={() => handleSplitCluster(selectedCluster)}
                            className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white dark:bg-indigo-600"
                          >
                            <Scissors className="h-3 w-3" />
                            <span>Split Selected</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 3: 30/60/90-Day Content Strategy Generator & Backlog              */}
      {/* ===================================================================== */}
      {activeTab === 'strategy' && (
        <div className="space-y-5">
          {/* Generator Controls */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
              <div className="md:col-span-3">
                <label className="block text-[11px] font-medium text-slate-500 mb-1">
                  Strategy Horizon
                </label>
                <select
                  value={strategyHorizon}
                  onChange={(e) => setStrategyHorizon(e.target.value as ContentGapStrategyHorizon)}
                  aria-label="Strategy Horizon"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="30d">30-Day Quick Wins</option>
                  <option value="60d">60-Day Cluster Depth</option>
                  <option value="90d">90-Day Authority Roadmap</option>
                </select>
              </div>
              <div className="md:col-span-6">
                <label className="block text-[11px] font-medium text-slate-500 mb-1">
                  Strategic Goals (optional)
                </label>
                <input
                  type="text"
                  value={strategyGoals}
                  onChange={(e) => setStrategyGoals(e.target.value)}
                  placeholder="e.g., Complete SaaS billing cluster, fill comparison gaps..."
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
              <div className="md:col-span-3 flex items-end">
                <button
                  type="button"
                  disabled={generatingStrategy || !activeWebsite}
                  onClick={handleGenerateStrategy}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {generatingStrategy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>{generatingStrategy ? 'Generating...' : 'Generate Content Strategy'}</span>
                </button>
              </div>
            </div>

            {/* Staged Strategy Review Queue */}
            {stagedStrategyItems.length > 0 && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 space-y-3 dark:border-indigo-900/60 dark:bg-indigo-950/20">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                      Review Staged {strategyHorizon} Strategy Recommendations ({stagedStrategyItems.length})
                    </div>
                    <p className="text-[11px] text-indigo-700 dark:text-indigo-300">
                      {strategyNotice ||
                        'Edit titles, keywords, deadlines, or reject recommendations before saving. Recommendations never guarantee search rankings.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={savingStrategy}
                      onClick={handleSaveSelectedStrategy}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{savingStrategy ? 'Saving...' : 'Save Selected to Backlog'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setStagedStrategyItems([])}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                    >
                      Discard
                    </button>
                  </div>
                </div>

                <div className="space-y-2.5">
                  {stagedStrategyItems.map((item) => (
                    <div
                      key={item.tempId}
                      className={`rounded-lg border p-3 space-y-2 ${
                        item.reviewDecision === 'rejected'
                          ? 'border-slate-200 bg-slate-100/80 opacity-60 dark:border-slate-800 dark:bg-slate-900/50'
                          : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                          <input
                            type="checkbox"
                            checked={item.selected}
                            onChange={(e) =>
                              setStagedStrategyItems((prev) =>
                                prev.map((x) =>
                                  x.tempId === item.tempId ? { ...x, selected: e.target.checked } : x
                                )
                              )
                            }
                          />
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                            {item.horizon} · {item.contentRole}
                          </span>
                          <span className={`font-mono text-[11px] ${priorityColorClass(item.priorityTier)}`}>
                            {item.priorityTier} · Effort: {item.estimatedEffort}
                          </span>
                        </label>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setStagedStrategyItems((prev) =>
                                prev.map((x) =>
                                  x.tempId === item.tempId
                                    ? { ...x, reviewDecision: 'accepted', selected: true }
                                    : x
                                )
                              )
                            }
                            className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                              item.reviewDecision === 'accepted'
                                ? 'bg-emerald-600 text-white'
                                : 'border border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setStagedStrategyItems((prev) =>
                                prev.map((x) =>
                                  x.tempId === item.tempId
                                    ? { ...x, reviewDecision: 'rejected', selected: false }
                                    : x
                                )
                              )
                            }
                            className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                              item.reviewDecision === 'rejected'
                                ? 'bg-red-600 text-white'
                                : 'border border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            Reject
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                        <input
                          type="text"
                          value={item.recommendedTitle}
                          onChange={(e) =>
                            setStagedStrategyItems((prev) =>
                              prev.map((x) =>
                                x.tempId === item.tempId
                                  ? { ...x, recommendedTitle: e.target.value }
                                  : x
                              )
                            )
                          }
                          aria-label="Staged title"
                          className="sm:col-span-5 rounded border border-slate-200 px-2.5 py-1 text-xs font-semibold dark:border-slate-700 dark:bg-slate-800"
                        />
                        <input
                          type="text"
                          value={item.primaryKeyword}
                          onChange={(e) =>
                            setStagedStrategyItems((prev) =>
                              prev.map((x) =>
                                x.tempId === item.tempId
                                  ? { ...x, primaryKeyword: e.target.value }
                                  : x
                              )
                            )
                          }
                          aria-label="Staged keyword"
                          className="sm:col-span-4 rounded border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                        />
                        <input
                          type="date"
                          value={item.suggestedDeadline}
                          onChange={(e) =>
                            setStagedStrategyItems((prev) =>
                              prev.map((x) =>
                                x.tempId === item.tempId
                                  ? { ...x, suggestedDeadline: e.target.value }
                                  : x
                              )
                            )
                          }
                          aria-label="Staged deadline"
                          className="sm:col-span-3 rounded border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                        />
                      </div>

                      <div className="text-[11px] text-slate-500">
                        Angles: {item.contentAngles.join(' · ') || item.targetTopic} · Evidence:{' '}
                        {item.supportingEvidence.join('; ')}
                      </div>
                      {item.duplicateWarnings.length > 0 && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-300">
                          Duplicate warning: {item.duplicateWarnings.join(' · ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Saved Strategy Backlog */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="font-display text-sm font-semibold">
                Saved Content Strategy Backlog ({filteredRecommendations.length})
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={recSearch}
                  onChange={(e) => {
                    setRecSearch(e.target.value);
                    setRecPage(1);
                  }}
                  placeholder="Search saved roadmap..."
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none dark:border-slate-700 dark:bg-slate-800"
                />
                <select
                  value={recHorizonFilter}
                  onChange={(e) => {
                    setRecHorizonFilter(e.target.value as 'all' | ContentGapStrategyHorizon);
                    setRecPage(1);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="all">All Horizons</option>
                  <option value="30d">30d</option>
                  <option value="60d">60d</option>
                  <option value="90d">90d</option>
                </select>
                <select
                  value={recStatusFilter}
                  onChange={(e) => {
                    setRecStatusFilter(e.target.value as 'all' | ContentGapRecommendationStatus);
                    setRecPage(1);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="all">All Statuses</option>
                  <option value="accepted">Accepted</option>
                  <option value="scheduled">Scheduled</option>
                  <option value="drafted">Drafted</option>
                  <option value="rejected">Rejected</option>
                  <option value="dismissed">Dismissed</option>
                </select>
              </div>
            </div>

            {pagedRecs.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500">
                No saved strategy recommendations yet. Generate a 30/60/90-day roadmap above and save selected items.
              </p>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800">
                {pagedRecs.map((rec) => (
                  <div key={rec.id} className="py-4 space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                            {rec.horizon}
                          </span>
                          <span className="font-semibold text-sm">{rec.recommendedTitle}</span>
                          <span className="rounded border border-slate-200 px-2 py-0.5 text-[10px] uppercase font-mono dark:border-slate-700">
                            {rec.status}
                          </span>
                          <span className={`text-[11px] font-mono ${priorityColorClass(rec.priorityTier)}`}>
                            {rec.priorityTier} · Due {rec.suggestedDeadline}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500">
                          Keyword: <strong>{rec.primaryKeyword}</strong> · Intent: {rec.searchIntent} · Role:{' '}
                          {rec.contentRole} · Effort: {rec.estimatedEffort}
                          {rec.clusterName ? ` · Cluster: ${rec.clusterName}` : ''}
                        </div>
                        {rec.suggestedInternalLinks.length > 0 && (
                          <div className="text-[11px] text-slate-500">
                            Suggested links:{' '}
                            {rec.suggestedInternalLinks
                              .map((l) => `${l.anchorText} (${l.url})`)
                              .join(' · ')}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingRecId(rec.id);
                            setEditRecTitle(rec.recommendedTitle);
                            setEditRecKeyword(rec.primaryKeyword);
                            setEditRecDeadline(rec.suggestedDeadline);
                            setEditRecHorizon(rec.horizon);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <Edit3 className="h-3 w-3" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          disabled={recBusyId === rec.id}
                          onClick={() =>
                            openHandoffDialog({
                              targetModule: 'content-calendar',
                              label: 'Schedule Recommendation in SEO Content Calendar',
                              websiteId: activeWebsite!.id,
                              keyword: rec.primaryKeyword,
                              title: rec.recommendedTitle,
                              contentType: rec.contentType,
                              duplicateWarnings: rec.duplicateWarnings,
                              recommendation: rec,
                              isCalendarServerHandoff: true,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
                        >
                          <CalendarPlus className="h-3 w-3" />
                          <span>{rec.linkedCalendarItemId ? 'Calendar Linked' : 'Add to Calendar'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openHandoffDialog({
                              targetModule: 'article-writer',
                              label: 'Draft in AI Article Writer',
                              websiteId: activeWebsite!.id,
                              keyword: rec.primaryKeyword,
                              title: rec.recommendedTitle,
                              contentType: rec.contentType,
                              duplicateWarnings: rec.duplicateWarnings,
                              recommendation: rec,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <FileEdit className="h-3 w-3" />
                          <span>Write Article</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openHandoffDialog({
                              targetModule: 'content-management',
                              label: 'Open Content Management Dashboard',
                              websiteId: activeWebsite!.id,
                              duplicateWarnings: [],
                            })
                          }
                          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                        >
                          <span>Content Mgmt</span>
                        </button>
                        {rec.status !== 'rejected' && (
                          <button
                            type="button"
                            disabled={recBusyId === rec.id}
                            onClick={() => handleUpdateSavedRec(rec, { status: 'rejected' })}
                            className="rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-500 hover:text-red-600 dark:border-slate-700"
                          >
                            Reject
                          </button>
                        )}
                      </div>
                    </div>

                    {editingRecId === rec.id && (
                      <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 grid grid-cols-1 gap-2 sm:grid-cols-12 dark:border-indigo-900/50 dark:bg-indigo-950/20">
                        <input
                          type="text"
                          value={editRecTitle}
                          onChange={(e) => setEditRecTitle(e.target.value)}
                          className="sm:col-span-5 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                        <input
                          type="text"
                          value={editRecKeyword}
                          onChange={(e) => setEditRecKeyword(e.target.value)}
                          className="sm:col-span-3 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                        <select
                          value={editRecHorizon}
                          onChange={(e) => setEditRecHorizon(e.target.value as ContentGapStrategyHorizon)}
                          className="sm:col-span-2 rounded border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                        >
                          <option value="30d">30d</option>
                          <option value="60d">60d</option>
                          <option value="90d">90d</option>
                        </select>
                        <input
                          type="date"
                          value={editRecDeadline}
                          onChange={(e) => setEditRecDeadline(e.target.value)}
                          className="sm:col-span-2 rounded border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                        <div className="sm:col-span-12 flex gap-2">
                          <button
                            type="button"
                            disabled={recBusyId === rec.id}
                            onClick={() =>
                              handleUpdateSavedRec(rec, {
                                recommendedTitle: editRecTitle,
                                primaryKeyword: editRecKeyword,
                                suggestedDeadline: editRecDeadline,
                                horizon: editRecHorizon,
                              })
                            }
                            className="rounded bg-indigo-600 px-3 py-1 text-xs font-medium text-white"
                          >
                            Save Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingRecId(null)}
                            className="rounded border border-slate-200 px-3 py-1 text-xs dark:border-slate-700"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {totalRecPages > 1 && (
              <div className="flex items-center justify-between pt-3 border-t border-slate-200 text-xs dark:border-slate-800">
                <span className="text-slate-500">
                  Page {Math.min(recPage, totalRecPages)} of {totalRecPages}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={recPage <= 1}
                    onClick={() => setRecPage((p) => Math.max(1, p - 1))}
                    className="rounded border border-slate-200 px-3 py-1 disabled:opacity-40 dark:border-slate-700"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={recPage >= totalRecPages}
                    onClick={() => setRecPage((p) => Math.min(totalRecPages, p + 1))}
                    className="rounded border border-slate-200 px-3 py-1 disabled:opacity-40 dark:border-slate-700"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 4: Competitor Content Opportunities                               */}
      {/* ===================================================================== */}
      {activeTab === 'competitors' && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
          {!latestAnalysis || latestAnalysis.competitorEvidence.length === 0 ? (
            <EmptyState
              title="No competitor page evidence collected yet"
              description="Enter up to 3 public competitor URLs in the toolbar above and run Content Gap Analysis to inspect verified competitor topic coverage without fabricated traffic or ranking estimates."
              actionLabel="Run Content Gap Analysis"
              onAction={handleRunAnalysis}
            />
          ) : (
            <div className="space-y-4">
              {latestAnalysis.competitorEvidence.map((comp, idx) => (
                <div
                  key={`${comp.competitorUrl}_${idx}`}
                  className="rounded-lg border border-slate-200 p-4 space-y-2.5 dark:border-slate-800"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-sm">{comp.competitorDomain}</div>
                      <div className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                        {comp.competitorUrl}
                      </div>
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {comp.sourceType} · {comp.pagesCrawled} page(s) · Collected{' '}
                      {formatDateTime(comp.collectedAt)}
                    </div>
                  </div>

                  {comp.topicsDiscovered.length > 0 ? (
                    <div className="space-y-1">
                      <div className="text-xs font-medium">
                        Observed Competitor Topics ({comp.topicsDiscovered.length})
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {comp.topicsDiscovered.map((t) => (
                          <span
                            key={t}
                            className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                          >
                            {t}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-amber-700 dark:text-amber-300">
                      Insufficient competitor evidence returned for this URL.
                    </div>
                  )}

                  {comp.missingOnOwnSite.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-red-700 dark:text-red-400">
                        Topics Missing / Unverified on {activeWebsite?.domain}:
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {comp.missingOnOwnSite.map((mt) => (
                          <button
                            key={mt}
                            type="button"
                            onClick={() =>
                              openHandoffDialog({
                                targetModule: 'article-writer',
                                label: 'Write Article for Competitor Gap Topic',
                                websiteId: activeWebsite!.id,
                                keyword: mt,
                                title: mt,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300"
                          >
                            <span>{mt}</span>
                            <ArrowRight className="h-3 w-3" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {comp.limitations.length > 0 && (
                    <div className="text-[11px] text-slate-500">
                      Limitation: {comp.limitations.join(' ')}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* Confirmation Modal for Module Handoffs & Duplicate Warnings           */}
      {/* ===================================================================== */}
      {pendingHandoff && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cg-handoff-title"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-xl dark:border-slate-700 dark:bg-slate-900">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 id="cg-handoff-title" className="font-display text-sm font-bold">
                  Confirm Action: {pendingHandoff.label}
                </h3>
                <p className="mt-1 text-xs text-slate-500">
                  {pendingHandoff.title || pendingHandoff.keyword || pendingHandoff.targetUrl || 'Workspace workflow'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPendingHandoff(null)}
                aria-label="Close confirmation dialog"
                className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {pendingHandoff.duplicateWarnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5" />
                  <span>Duplicate / Cannibalization Check</span>
                </div>
                <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                  {pendingHandoff.duplicateWarnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingHandoff(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmingHandoff}
                onClick={handleConfirmHandoff}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {confirmingHandoff && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Confirm &amp; Proceed</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

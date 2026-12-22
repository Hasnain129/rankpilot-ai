import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Columns,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  FileText,
  GitCompare,
  History,
  Info,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { EmptyState, ErrorBanner, StatusText } from '../components/ui/DataState';
import { useToast } from '../context/ToastContext';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import { markdownToSafeHtml, sanitizeArticleHtml } from '../lib/articleWriter';
import {
  INTERNAL_LINK_STATUS_META,
  buildInternalLinkWordPressDraftPreview,
  buildInternalLinksCsv,
  buildOpportunityCandidateKey,
  computeInternalLinkApprovalHash,
  computeInternalLinkDiffSummary,
  detectInternalLinkOpportunities,
  normalizeInternalUrl,
} from '../lib/internalLinking';
import type {
  InternalLinkCandidateOpportunity,
  InternalLinkEdge,
  InternalLinkGraphAnalysis,
  InternalLinkIssueRecord,
  InternalLinkNode,
  InternalLinkPriorityTier,
  InternalLinkRecommendation,
  InternalLinkRevision,
  InternalLinkStatus,
  KeywordProject,
  NavSection,
  SiteCrawl,
  Website,
  WpConnection,
  WpEntity,
} from '../types';

export interface InternalLinkingPrefill {
  websiteId?: string;
  targetUrl?: string;
  keyword?: string;
  focusFilter?: 'all' | 'orphan_candidate' | 'low_inbound' | 'low_outbound' | 'broken' | 'redirecting';
}

export interface InternalLinkingViewProps {
  websites: Website[];
  graphs: InternalLinkGraphAnalysis[];
  recommendations: InternalLinkRecommendation[];
  revisionsByRec: Record<string, InternalLinkRevision[]>;
  wpConnections?: WpConnection[];
  wpEntities?: WpEntity[];
  siteCrawls?: SiteCrawl[];
  keywordProjects?: KeywordProject[];
  selectedWebsiteId: string;
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  onRetryLoad: () => void;
  onGraphSynced: (graph: InternalLinkGraphAnalysis) => void;
  onRecommendationSynced: (rec: InternalLinkRecommendation) => void;
  onRevisionSynced?: (rev: InternalLinkRevision) => void;
  onAddWebsitePrompt: () => void;
  onHandoffToModule: (params: {
    targetModule: NavSection;
    websiteId: string;
    targetUrl?: string;
    keyword?: string;
    title?: string;
  }) => void;
  prefill?: InternalLinkingPrefill | null;
  onClearPrefill?: () => void;
}

type LinkingTab = 'graph' | 'issues' | 'opportunities' | 'workspace';
type NodeFilter =
  | 'all'
  | 'orphan_candidate'
  | 'low_inbound'
  | 'low_outbound'
  | 'broken'
  | 'redirecting';
type NodeSort = 'inbound_asc' | 'inbound_desc' | 'outbound_desc' | 'depth_desc' | 'impressions_desc';
type IssueSeverityFilter = 'All' | InternalLinkPriorityTier;
type CompareMode = 'side-by-side' | 'diff' | 'html';

interface PendingHandoff {
  targetModule: NavSection;
  label: string;
  description: string;
  websiteId: string;
  targetUrl?: string;
  keyword?: string;
  title?: string;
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

function formatShortDate(val: unknown): string {
  if (!val) return 'Just now';
  try {
    if (typeof val === 'string') {
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? val : d.toLocaleString();
    }
    if (
      typeof val === 'object' &&
      val !== null &&
      'toDate' in val &&
      typeof (val as { toDate: () => Date }).toDate === 'function'
    ) {
      return (val as { toDate: () => Date }).toDate().toLocaleString();
    }
  } catch {
    // ignore
  }
  return '—';
}

function isGraphStale(analyzedAt?: string): boolean {
  if (!analyzedAt) return false;
  const ms = Date.parse(analyzedAt);
  if (!ms) return false;
  return Date.now() - ms > 7 * 24 * 60 * 60 * 1000;
}

function priorityTextColor(tier: InternalLinkPriorityTier): string {
  if (tier === 'Critical') return 'text-red-700 dark:text-red-400';
  if (tier === 'High') return 'text-amber-700 dark:text-amber-400';
  if (tier === 'Medium') return 'text-indigo-700 dark:text-indigo-400';
  return 'text-slate-600 dark:text-slate-400';
}

function statusToneFromMeta(tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'): 'neutral' | 'info' | 'warning' | 'success' | 'danger' {
  return tone;
}

export function InternalLinkingView({
  websites,
  graphs,
  recommendations,
  revisionsByRec,
  wpConnections = [],
  wpEntities = [],
  siteCrawls = [],
  keywordProjects = [],
  selectedWebsiteId,
  loading,
  error,
  permissionDenied,
  onRetryLoad,
  onGraphSynced,
  onRecommendationSynced,
  onRevisionSynced,
  onAddWebsitePrompt,
  onHandoffToModule,
  prefill,
  onClearPrefill,
}: InternalLinkingViewProps) {
  const { toast } = useToast();

  const [targetWebsiteId, setTargetWebsiteId] = useState<string>(() =>
    selectedWebsiteId !== 'all' ? selectedWebsiteId : websites[0]?.id || ''
  );
  const [activeTab, setActiveTab] = useState<LinkingTab>('graph');
  const [runLiveCrawl, setRunLiveCrawl] = useState(true);
  const [crawlPageLimit, setCrawlPageLimit] = useState(12);
  const [scanningGraph, setScanningGraph] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [serverCandidates, setServerCandidates] = useState<InternalLinkCandidateOpportunity[]>([]);

  // Graph Explorer state
  const [nodeSearch, setNodeSearch] = useState('');
  const [nodeFilter, setNodeFilter] = useState<NodeFilter>('all');
  const [nodeSort, setNodeSort] = useState<NodeSort>('inbound_asc');
  const [nodePage, setNodePage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [inspectedNodeUrl, setInspectedNodeUrl] = useState<string | null>(null);

  // Issues filter
  const [issueSeverityFilter, setIssueSeverityFilter] = useState<IssueSeverityFilter>('All');
  const [issueTypeFilter, setIssueTypeFilter] = useState<string>('all');

  // Recommendations Queue filter
  const [recSearch, setRecSearch] = useState('');
  const [recStatusFilter, setRecStatusFilter] = useState<'all' | InternalLinkStatus>('all');
  const [recPriorityFilter, setRecPriorityFilter] = useState<'All' | InternalLinkPriorityTier>('All');

  // Manual creation modal
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualSourceUrl, setManualSourceUrl] = useState('');
  const [manualDestUrl, setManualDestUrl] = useState('');
  const [manualAnchor, setManualAnchor] = useState('');
  const [manualPlacement, setManualPlacement] = useState('Contextual body paragraph');
  const [manualReason, setManualReason] = useState('');
  const [creatingManual, setCreatingManual] = useState(false);

  // Editorial Split Workspace state
  const [selectedRecId, setSelectedRecId] = useState<string>('');
  const [compareMode, setCompareMode] = useState<CompareMode>('side-by-side');
  const [editAnchorText, setEditAnchorText] = useState('');
  const [editDestUrl, setEditDestUrl] = useState('');
  const [editPlacement, setEditPlacement] = useState('');
  const [editSnippet, setEditSnippet] = useState('');
  const [editMarkdown, setEditMarkdown] = useState('');
  const [confirmHumanApproval, setConfirmHumanApproval] = useState(false);
  const [savingAction, setSavingAction] = useState(false);
  const [wpPreviewData, setWpPreviewData] = useState<ReturnType<
    typeof buildInternalLinkWordPressDraftPreview
  > | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoff | null>(null);

  // Keep target website synced with workspace filter & prefill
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
    if (prefill.targetUrl) {
      setNodeSearch(prefill.targetUrl);
      setInspectedNodeUrl(normalizeInternalUrl(prefill.targetUrl) || prefill.targetUrl);
    } else if (prefill.keyword) {
      setNodeSearch(prefill.keyword);
    }
    if (prefill.focusFilter) {
      setNodeFilter(prefill.focusFilter);
    }
    setActiveTab('graph');
    onClearPrefill?.();
  }, [prefill, onClearPrefill]);

  const activeWebsite = useMemo(
    () => websites.find((w) => w.id === targetWebsiteId) || websites[0] || null,
    [websites, targetWebsiteId]
  );

  const activeGraph = useMemo(() => {
    if (!activeWebsite) return null;
    return graphs.find((g) => g.websiteId === activeWebsite.id) || null;
  }, [graphs, activeWebsite]);

  const siteRecommendations = useMemo(() => {
    if (!activeWebsite) return [];
    return recommendations.filter((r) => r.websiteId === activeWebsite.id);
  }, [recommendations, activeWebsite]);

  const selectedRec = useMemo(
    () =>
      siteRecommendations.find((r) => r.id === selectedRecId) ||
      siteRecommendations[0] ||
      null,
    [siteRecommendations, selectedRecId]
  );

  // Verified catalog URLs strictly for the selected website
  const verifiedCatalogPages = useMemo(() => {
    if (!activeWebsite) return [];
    const map = new Map<string, { url: string; title: string }>();
    const add = (url?: string, title?: string) => {
      if (!url) return;
      const norm = normalizeInternalUrl(url, activeWebsite.url);
      if (!norm) return;
      if (!map.has(norm)) {
        map.set(norm, { url: norm, title: title || norm });
      }
    };
    for (const n of activeGraph?.nodes || []) {
      if (!n.isBroken) add(n.normalizedUrl, n.title);
    }
    for (const e of wpEntities.filter((item) => item.websiteId === activeWebsite.id)) {
      add(e.url, e.seoTitle || e.title);
    }
    for (const c of siteCrawls.filter((item) => item.websiteId === activeWebsite.id)) {
      for (const p of c.pages || []) {
        if (p.httpStatus < 400) add(p.url, p.title || p.h1);
      }
    }
    return Array.from(map.values());
  }, [activeWebsite, activeGraph, wpEntities, siteCrawls]);

  // Populate editor fields when selectedRec changes
  useEffect(() => {
    if (!selectedRec) {
      setEditAnchorText('');
      setEditDestUrl('');
      setEditPlacement('');
      setEditSnippet('');
      setEditMarkdown('');
      setConfirmHumanApproval(false);
      setWpPreviewData(null);
      return;
    }
    setEditAnchorText(selectedRec.anchorText);
    setEditDestUrl(selectedRec.destinationUrl);
    setEditPlacement(selectedRec.suggestedPlacement);
    setEditSnippet(selectedRec.contextSnippet);
    setEditMarkdown(selectedRec.proposedContentMarkdown);
    setConfirmHumanApproval(false);
    setWpPreviewData(null);
  }, [
    selectedRec?.id,
    selectedRec?.revision,
    selectedRec?.anchorText,
    selectedRec?.destinationUrl,
    selectedRec?.suggestedPlacement,
    selectedRec?.contextSnippet,
    selectedRec?.proposedContentMarkdown,
  ]);

  // Compute deterministic opportunities from current graph if server candidates not loaded
  const candidateOpportunities = useMemo(() => {
    if (!activeGraph) return [];
    const base =
      serverCandidates.length > 0 && serverCandidates[0]?.websiteId === activeGraph.websiteId
        ? serverCandidates
        : detectInternalLinkOpportunities({
            graph: activeGraph,
            keywordProjects,
            existingRecommendations: siteRecommendations,
            limit: 30,
          });
    const recKeys = new Set(
      siteRecommendations.map((r) =>
        buildOpportunityCandidateKey(r.websiteId, r.sourceUrl, r.destinationUrl)
      )
    );
    return base.map((c) => {
      const matchedRec = recKeys.has(c.candidateKey)
        ? siteRecommendations.find(
            (r) =>
              buildOpportunityCandidateKey(r.websiteId, r.sourceUrl, r.destinationUrl) ===
              c.candidateKey
          )
        : null;
      return {
        ...c,
        existingRecommendationId: matchedRec?.id ?? c.existingRecommendationId,
        existingStatus: matchedRec?.status ?? c.existingStatus,
      };
    });
  }, [activeGraph, serverCandidates, keywordProjects, siteRecommendations]);

  // Filtered + Sorted Graph Nodes
  const filteredNodes = useMemo(() => {
    if (!activeGraph) return [];
    const q = nodeSearch.trim().toLowerCase();
    const rows = activeGraph.nodes.filter((n) => {
      if (nodeFilter === 'orphan_candidate' && !n.isOrphanCandidate) return false;
      if (nodeFilter === 'low_inbound' && !n.insufficientInbound) return false;
      if (nodeFilter === 'low_outbound' && !n.insufficientOutbound) return false;
      if (nodeFilter === 'broken' && !n.isBroken) return false;
      if (nodeFilter === 'redirecting' && !n.isRedirecting) return false;
      if (!q) return true;
      return (
        n.normalizedUrl.toLowerCase().includes(q) ||
        n.title.toLowerCase().includes(q) ||
        n.entityType.toLowerCase().includes(q)
      );
    });
    rows.sort((a, b) => {
      if (nodeSort === 'inbound_asc') return a.inboundCount - b.inboundCount;
      if (nodeSort === 'inbound_desc') return b.inboundCount - a.inboundCount;
      if (nodeSort === 'outbound_desc') return b.outboundCount - a.outboundCount;
      if (nodeSort === 'depth_desc') return (b.clickDepth ?? 99) - (a.clickDepth ?? 99);
      return (b.gscImpressions ?? 0) - (a.gscImpressions ?? 0);
    });
    return rows;
  }, [activeGraph, nodeSearch, nodeFilter, nodeSort]);

  const totalNodePages = Math.max(1, Math.ceil(filteredNodes.length / pageSize));
  const safeNodePage = Math.min(nodePage, totalNodePages);
  const pagedNodes = useMemo(
    () => filteredNodes.slice((safeNodePage - 1) * pageSize, safeNodePage * pageSize),
    [filteredNodes, safeNodePage, pageSize]
  );

  // Inspected Node incoming & outgoing edges
  const inspectedNode = useMemo(() => {
    if (!activeGraph || !inspectedNodeUrl) return null;
    const norm = normalizeInternalUrl(inspectedNodeUrl, activeGraph.rootUrl) || inspectedNodeUrl;
    return activeGraph.nodes.find((n) => n.normalizedUrl === norm) || null;
  }, [activeGraph, inspectedNodeUrl]);

  const inspectedEdges = useMemo(() => {
    if (!activeGraph || !inspectedNode) {
      return { incoming: [] as InternalLinkEdge[], outgoing: [] as InternalLinkEdge[] };
    }
    return {
      incoming: activeGraph.edges.filter(
        (e) => e.destinationUrl === inspectedNode.normalizedUrl && !e.isSelfLink
      ),
      outgoing: activeGraph.edges.filter((e) => e.sourceUrl === inspectedNode.normalizedUrl),
    };
  }, [activeGraph, inspectedNode]);

  // Filtered Issues
  const filteredIssues = useMemo(() => {
    if (!activeGraph) return [];
    return activeGraph.issues.filter((issue) => {
      if (issueSeverityFilter !== 'All' && issue.severity !== issueSeverityFilter) return false;
      if (issueTypeFilter !== 'all' && issue.type !== issueTypeFilter) return false;
      return true;
    });
  }, [activeGraph, issueSeverityFilter, issueTypeFilter]);

  // Filtered Recommendations
  const filteredRecommendations = useMemo(() => {
    const q = recSearch.trim().toLowerCase();
    return siteRecommendations.filter((r) => {
      if (recStatusFilter !== 'all' && r.status !== recStatusFilter) return false;
      if (recPriorityFilter !== 'All' && r.priorityTier !== recPriorityFilter) return false;
      if (!q) return true;
      return (
        r.sourceUrl.toLowerCase().includes(q) ||
        r.destinationUrl.toLowerCase().includes(q) ||
        r.anchorText.toLowerCase().includes(q) ||
        r.destinationTitle.toLowerCase().includes(q)
      );
    });
  }, [siteRecommendations, recSearch, recStatusFilter, recPriorityFilter]);

  // Detect unsaved material edits in Workspace
  const hasUnsavedMaterialChanges = useMemo(() => {
    if (!selectedRec) return false;
    const savedHash = computeInternalLinkApprovalHash({
      destinationUrl: selectedRec.destinationUrl,
      anchorText: selectedRec.anchorText,
      contextSnippet: selectedRec.contextSnippet,
      proposedContentMarkdown: selectedRec.proposedContentMarkdown,
    });
    const draftHash = computeInternalLinkApprovalHash({
      destinationUrl: editDestUrl,
      anchorText: editAnchorText,
      contextSnippet: editSnippet,
      proposedContentMarkdown: editMarkdown,
    });
    return savedHash !== draftHash;
  }, [selectedRec, editDestUrl, editAnchorText, editSnippet, editMarkdown]);

  const diffLines = useMemo(() => {
    if (!selectedRec) return [];
    return computeInternalLinkDiffSummary(
      selectedRec.originalContentSnapshot,
      editMarkdown || selectedRec.proposedContentMarkdown
    ).lines;
  }, [selectedRec, editMarkdown]);

  const safeDraftHtmlPreview = useMemo(() => {
    if (!selectedRec) return '';
    return sanitizeArticleHtml(
      markdownToSafeHtml(editMarkdown || selectedRec.proposedContentMarkdown)
    );
  }, [selectedRec, editMarkdown]);

  // Handlers
  const handleRunGraphScan = async () => {
    if (!activeWebsite || scanningGraph) return;
    setScanningGraph(true);
    try {
      const resp = await apiFetch<{
        graph: InternalLinkGraphAnalysis;
        candidates?: InternalLinkCandidateOpportunity[];
      }>('/api/internal-linking/analyze-graph', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          runLiveCrawl,
          crawlPageLimit,
          idempotencyKey: `scan_${activeWebsite.id}_${Date.now().toString(36)}`,
        }),
      });
      if (resp.graph) {
        onGraphSynced(resp.graph);
      }
      if (Array.isArray(resp.candidates)) {
        setServerCandidates(resp.candidates);
      }
      toast({
        title: 'Internal link graph analyzed',
        description: `Scanned ${resp.graph.crawlPagesScanned} page(s) across ${resp.graph.summary.totalCatalogPages} known URL(s) (${resp.graph.coverageStatus} coverage).`,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Link graph scan failed',
        description: err instanceof ApiRequestError ? err.message : 'Unable to analyze link graph.',
        variant: 'error',
      });
    } finally {
      setScanningGraph(false);
    }
  };

  const handleGenerateAiRecommendations = async () => {
    if (!activeWebsite || generatingAi) return;
    setGeneratingAi(true);
    try {
      const resp = await apiFetch<{
        recommendations: InternalLinkRecommendation[];
        createdCount: number;
        rejectedHallucinations: number;
      }>('/api/internal-linking/recommendations/generate', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: activeWebsite.id,
          maxRecommendations: 5,
          idempotencyKey: `gen_${activeWebsite.id}_${Date.now().toString(36)}`,
        }),
      });
      for (const rec of resp.recommendations || []) {
        onRecommendationSynced(rec);
      }
      if (resp.recommendations && resp.recommendations[0]) {
        setSelectedRecId(resp.recommendations[0].id);
        setActiveTab('workspace');
      } else {
        setActiveTab('opportunities');
      }
      toast({
        title: `Generated ${resp.createdCount} internal link suggestion(s)`,
        description:
          resp.rejectedHallucinations > 0
            ? `${resp.rejectedHallucinations} unverified/cross-domain URL(s) were filtered automatically.`
            : 'All suggestions verified against your website catalog.',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Could not generate suggestions',
        description: err instanceof ApiRequestError ? err.message : 'Gemini request failed.',
        variant: 'error',
      });
    } finally {
      setGeneratingAi(false);
    }
  };

  const handleCreateRecommendationFromCandidate = async (cand: InternalLinkCandidateOpportunity) => {
    if (!activeWebsite) return;
    try {
      const resp = await apiFetch<{ recommendation: InternalLinkRecommendation }>(
        '/api/internal-linking/recommendations',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: activeWebsite.id,
            sourceUrl: cand.sourceUrl,
            destinationUrl: cand.destinationUrl,
            anchorText: cand.suggestedAnchor,
            suggestedPlacement: cand.placementSummary,
            topicalRelevanceReason: cand.topicalRelevanceReason,
            idempotencyKey: `cand_${Date.now().toString(36)}`,
          }),
        }
      );
      if (resp.recommendation) {
        onRecommendationSynced(resp.recommendation);
        setSelectedRecId(resp.recommendation.id);
        setActiveTab('workspace');
      }
      toast({ title: 'Recommendation opened for editorial review', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Could not create recommendation',
        description: err instanceof Error ? err.message : 'Request failed.',
        variant: 'error',
      });
    }
  };

  const handleCreateManualRecommendation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWebsite || creatingManual) return;
    setCreatingManual(true);
    try {
      const resp = await apiFetch<{ recommendation: InternalLinkRecommendation }>(
        '/api/internal-linking/recommendations',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: activeWebsite.id,
            sourceUrl: manualSourceUrl,
            destinationUrl: manualDestUrl,
            anchorText: manualAnchor,
            suggestedPlacement: manualPlacement,
            topicalRelevanceReason: manualReason || 'Added manually from editorial team.',
            idempotencyKey: `manual_${Date.now().toString(36)}`,
          }),
        }
      );
      if (resp.recommendation) {
        onRecommendationSynced(resp.recommendation);
        setSelectedRecId(resp.recommendation.id);
        setShowManualModal(false);
        setManualAnchor('');
        setManualReason('');
        setActiveTab('workspace');
      }
      toast({ title: 'Internal link draft created', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Could not create link draft',
        description: err instanceof Error ? err.message : 'Verify both URLs belong to this site.',
        variant: 'error',
      });
    } finally {
      setCreatingManual(false);
    }
  };

  const handlePatchRecommendation = async (
    action:
      | 'edit_draft'
      | 'edit_anchor'
      | 'accept'
      | 'reject'
      | 'dismiss'
      | 'reopen'
      | 'approve'
      | 'prepare'
      | 'restore_revision',
    extraBody: Record<string, unknown> = {}
  ) => {
    if (!selectedRec || savingAction) return;
    setSavingAction(true);
    try {
      const resp = await apiFetch<{
        recommendation: InternalLinkRecommendation;
        revisionCreated?: InternalLinkRevision | null;
        wpDraftPreview?: ReturnType<typeof buildInternalLinkWordPressDraftPreview>;
      }>(`/api/internal-linking/recommendations/${encodeURIComponent(selectedRec.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action,
          expectedRevision: selectedRec.revision,
          ...(selectedRec.updateTime ? { expectedUpdateTime: selectedRec.updateTime } : {}),
          ...extraBody,
        }),
      });
      if (resp.recommendation) {
        onRecommendationSynced(resp.recommendation);
      }
      if (resp.revisionCreated && onRevisionSynced) {
        onRevisionSynced(resp.revisionCreated);
      }
      if (action === 'prepare' && resp.wpDraftPreview) {
        setWpPreviewData(resp.wpDraftPreview);
      }
      if (action === 'approve') {
        setConfirmHumanApproval(false);
      }
      toast({
        title:
          action === 'approve'
            ? 'Internal link approved by reviewer'
            : action === 'prepare'
              ? 'Draft export package prepared (manual publish)'
              : action === 'restore_revision'
                ? 'Revision restored with pre-restore backup'
                : 'Changes saved',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Action failed',
        description: err instanceof ApiRequestError ? err.message : 'Unable to update draft.',
        variant: 'error',
      });
    } finally {
      setSavingAction(false);
    }
  };

  if (websites.length === 0) {
    return (
      <EmptyState
        title="Add a website to start Internal Linking Automation"
        description="Connect a website to map incoming/outgoing internal links, spot orphan candidates and broken links, and draft verified contextual links."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  const activeWpConn = activeWebsite
    ? wpConnections.find((c) => c.websiteId === activeWebsite.id) || null
    : null;
  const staleWarning = isGraphStale(activeGraph?.analyzedAt);
  const approvedCount = siteRecommendations.filter(
    (r) => r.status === 'approved' || r.status === 'prepared'
  ).length;
  const liveVerifiedCount = siteRecommendations.filter((r) => r.isAppliedOnLiveSite).length;
  const recRevisions = selectedRec ? revisionsByRec[selectedRec.id] || [] : [];

  return (
    <div className="space-y-6">
      {/* Isolated Module Permission / Fetch Error State */}
      {(permissionDenied || error) && (
        <div className="space-y-2">
          <ErrorBanner
            message={
              permissionDenied
                ? error ||
                  'Internal Linking persistence is unavailable under current Firestore rules. Deploy updated security rules or verify your email; other RankPilot SEO modules continue operating normally.'
                : error || 'Unable to load Internal Linking data.'
            }
          />
          <div>
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry</span>
            </button>
          </div>
        </div>
      )}

      {/* Header Controls Card */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Link2 className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Internal Linking Automation
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
              Analyze verified same-site link topology, find orphan candidates and broken links, and prepare reviewed contextual link placements.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Select website for internal linking"
              value={activeWebsite?.id || ''}
              onChange={(e) => {
                setTargetWebsiteId(e.target.value);
                setInspectedNodeUrl(null);
                setNodePage(1);
              }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {websites.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.domain})
                </option>
              ))}
            </select>

            <select
              aria-label="Crawl page limit"
              value={crawlPageLimit}
              onChange={(e) => setCrawlPageLimit(Number(e.target.value))}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value={5}>Scan up to 5 pages</option>
              <option value={12}>Scan up to 12 pages</option>
              <option value={20}>Scan up to 20 pages</option>
            </select>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={runLiveCrawl}
                onChange={(e) => setRunLiveCrawl(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 dark:border-slate-600 dark:bg-slate-800"
              />
              <span>Live HTML crawl</span>
            </label>

            <button
              type="button"
              onClick={handleRunGraphScan}
              disabled={scanningGraph || !activeWebsite}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50"
            >
              {scanningGraph ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{scanningGraph ? 'Scanning...' : 'Scan Link Graph'}</span>
            </button>

            <button
              type="button"
              onClick={handleGenerateAiRecommendations}
              disabled={generatingAi || !activeWebsite}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
            >
              {generatingAi ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{generatingAi ? 'Generating...' : 'AI Link Suggestions'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setManualSourceUrl(verifiedCatalogPages[0]?.url || '');
                setManualDestUrl(verifiedCatalogPages[1]?.url || '');
                setShowManualModal(true);
              }}
              disabled={verifiedCatalogPages.length < 2}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Manual Link</span>
            </button>

            {siteRecommendations.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const csv = buildInternalLinksCsv(siteRecommendations);
                  downloadTextFile(
                    `rankpilot-internal-links-${activeWebsite?.domain || 'site'}.csv`,
                    csv,
                    'text/csv;charset=utf-8;'
                  );
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Download className="h-3.5 w-3.5" />
                <span>CSV</span>
              </button>
            )}
          </div>
        </div>

        {/* Coverage & Freshness Transparency Bar */}
        {activeGraph ? (
          <div className="mt-4 flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusText
                  label={
                    activeGraph.coverageStatus === 'complete'
                      ? 'Complete Crawl Coverage'
                      : activeGraph.coverageStatus === 'partial'
                        ? 'Partial Bounded Coverage'
                        : activeGraph.coverageStatus === 'catalog_only'
                          ? 'Catalog Only (Not Crawled)'
                          : 'Not Yet Crawled'
                  }
                  tone={
                    activeGraph.coverageStatus === 'complete'
                      ? 'success'
                      : activeGraph.coverageStatus === 'partial'
                        ? 'warning'
                        : 'info'
                  }
                />
                <span className="text-slate-400">·</span>
                <span className="tabular-nums text-slate-700 dark:text-slate-300">
                  {activeGraph.summary.crawledPagesCount} / {activeGraph.summary.totalCatalogPages}{' '}
                  pages crawled
                </span>
                <span className="text-slate-400">·</span>
                <span className="text-slate-600 dark:text-slate-400">
                  Analyzed {formatShortDate(activeGraph.analyzedAt)}
                </span>
                {staleWarning && (
                  <>
                    <span className="text-slate-400">·</span>
                    <StatusText label="Stale (>7d) — re-scan recommended" tone="warning" />
                  </>
                )}
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Sources: {activeGraph.summary.sourceModulesUsed.join(', ') || 'workspace'}
              </span>
            </div>
            <p className="text-slate-600 dark:text-slate-400">{activeGraph.summary.coverageNote}</p>
            {activeGraph.summary.partialWarnings.length > 0 && (
              <p className="text-amber-700 dark:text-amber-400">
                {activeGraph.summary.partialWarnings.join(' ')}
              </p>
            )}
          </div>
        ) : (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-400">
            <div className="flex items-center gap-2">
              <Info className="h-4 w-4 text-indigo-500 shrink-0" />
              <span>
                No saved link graph snapshot yet for <strong>{activeWebsite?.domain}</strong>. Click{' '}
                <strong>Scan Link Graph</strong> to inspect internal edges, click depth, and orphan candidates.
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Loading Indicator */}
      {loading && (
        <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
          <span>Syncing saved Internal Linking graphs, recommendations, and revision history...</span>
        </div>
      )}

      {/* KPI Strip from Actual Saved Records */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Catalog Pages</p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
            {activeGraph ? activeGraph.summary.totalCatalogPages : verifiedCatalogPages.length}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {activeGraph ? `${activeGraph.summary.crawledPagesCount} crawled` : 'Not crawled yet'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Internal Links</p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
            {activeGraph ? activeGraph.summary.totalInternalLinks : 0}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {activeGraph ? `${activeGraph.summary.uniqueInternalEdges} unique pairs` : '—'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Avg Click Depth</p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-slate-900 dark:text-slate-100">
            {activeGraph?.summary.averageClickDepth !== null &&
            activeGraph?.summary.averageClickDepth !== undefined
              ? activeGraph.summary.averageClickDepth
              : 'N/A'}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            Max depth: {activeGraph?.summary.maxClickDepth ?? 'N/A'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Orphan Candidates
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-amber-700 dark:text-amber-400">
            {activeGraph ? activeGraph.summary.orphanCandidatesCount : 0}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            Low inbound: {activeGraph?.summary.lowInboundCount ?? 0}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Broken / Redirects
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-red-700 dark:text-red-400">
            {activeGraph ? activeGraph.summary.brokenLinksCount : 0}
            <span className="ml-1.5 text-sm font-semibold text-amber-600 dark:text-amber-400">
              / {activeGraph ? activeGraph.summary.redirectingLinksCount : 0}
            </span>
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            HTTP status verified
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Saved Drafts / Approved
          </p>
          <p className="mt-1 font-display text-xl font-bold tabular-nums text-indigo-700 dark:text-indigo-400">
            {siteRecommendations.length}
            <span className="ml-1.5 text-sm font-semibold text-emerald-700 dark:text-emerald-400">
              / {approvedCount}
            </span>
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {liveVerifiedCount} crawl-verified live
          </p>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 dark:border-slate-800">
        {(
          [
            {
              id: 'graph',
              label: `Link Graph & Pages (${activeGraph?.nodes.length ?? 0})`,
            },
            {
              id: 'issues',
              label: `Detected Issues (${activeGraph?.issues.length ?? 0})`,
            },
            {
              id: 'opportunities',
              label: `Opportunities & Queue (${siteRecommendations.length})`,
            },
            {
              id: 'workspace',
              label: 'Editorial Review Workspace',
            },
          ] as Array<{ id: LinkingTab; label: string }>
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`border-b-2 px-4 py-2.5 text-xs font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'border-indigo-600 text-indigo-700 dark:border-indigo-400 dark:text-indigo-300'
                  : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: Link Graph & Pages */}
      {activeTab === 'graph' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          <div className={`${inspectedNode ? 'lg:col-span-2' : 'lg:col-span-3'} space-y-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="search"
                  value={nodeSearch}
                  onChange={(e) => {
                    setNodeSearch(e.target.value);
                    setNodePage(1);
                  }}
                  placeholder="Filter pages by URL, title, or type..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>

              <select
                aria-label="Filter pages by linking issue"
                value={nodeFilter}
                onChange={(e) => {
                  setNodeFilter(e.target.value as NodeFilter);
                  setNodePage(1);
                }}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="all">All Pages</option>
                <option value="orphan_candidate">Orphan Candidates</option>
                <option value="low_inbound">Low Inbound (&le;1)</option>
                <option value="low_outbound">Low Outbound (&le;1)</option>
                <option value="broken">Broken Pages (4xx/5xx)</option>
                <option value="redirecting">Redirecting URLs</option>
              </select>

              <select
                aria-label="Sort pages"
                value={nodeSort}
                onChange={(e) => setNodeSort(e.target.value as NodeSort)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="inbound_asc">Lowest Inbound First</option>
                <option value="inbound_desc">Highest Inbound First</option>
                <option value="outbound_desc">Highest Outbound First</option>
                <option value="depth_desc">Deepest Click Depth</option>
                <option value="impressions_desc">Highest GSC Impressions</option>
              </select>
            </div>

            {!activeGraph || filteredNodes.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                {activeGraph
                  ? 'No pages match your current search or filter.'
                  : 'Click "Scan Link Graph" above to analyze internal links across your website.'}
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                      <tr>
                        <th className="px-4 py-2.5">Page URL & Title</th>
                        <th className="px-3 py-2.5 text-right">Inbound</th>
                        <th className="px-3 py-2.5 text-right">Outbound</th>
                        <th className="px-3 py-2.5 text-right">Depth</th>
                        <th className="px-3 py-2.5">Signal / Status</th>
                        <th className="px-4 py-2.5 text-right">Inspect</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {pagedNodes.map((node: InternalLinkNode) => (
                        <tr
                          key={node.normalizedUrl}
                          className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 ${
                            inspectedNode?.normalizedUrl === node.normalizedUrl
                              ? 'bg-indigo-50/50 dark:bg-indigo-950/30'
                              : ''
                          }`}
                        >
                          <td className="px-4 py-2.5 max-w-[300px]">
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                              {node.title}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {node.normalizedUrl} · {node.entityType}
                              {node.gscImpressions !== null
                                ? ` · ${node.gscImpressions.toLocaleString()} imp`
                                : ''}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums font-medium">
                            {node.inboundCount}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums font-medium">
                            {node.outboundCount}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            {node.clickDepth !== null ? node.clickDepth : '—'}
                          </td>
                          <td className="px-3 py-2.5">
                            {node.isBroken ? (
                              <StatusText label={`HTTP ${node.httpStatus || 'Error'}`} tone="danger" />
                            ) : node.isOrphanCandidate ? (
                              <StatusText
                                label={
                                  node.orphanConfidence === 'high_observed'
                                    ? 'Orphan (full scan)'
                                    : 'Orphan candidate'
                                }
                                tone="warning"
                              />
                            ) : node.isRedirecting ? (
                              <StatusText label="Redirecting" tone="warning" />
                            ) : node.insufficientInbound ? (
                              <StatusText label="Low inbound" tone="info" />
                            ) : (
                              <StatusText label="Healthy" tone="success" />
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setInspectedNodeUrl(node.normalizedUrl)}
                              className="text-xs font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
                            >
                              Links
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
                  <span>
                    Showing {(safeNodePage - 1) * pageSize + 1}–
                    {Math.min(safeNodePage * pageSize, filteredNodes.length)} of{' '}
                    {filteredNodes.length}
                  </span>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Rows per page"
                      value={pageSize}
                      onChange={(e) => {
                        setPageSize(Number(e.target.value));
                        setNodePage(1);
                      }}
                      className="rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value={10}>10 / page</option>
                      <option value={25}>25 / page</option>
                    </select>
                    <button
                      type="button"
                      disabled={safeNodePage <= 1}
                      onClick={() => setNodePage((p) => Math.max(1, p - 1))}
                      className="rounded border border-slate-200 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Prev
                    </button>
                    <span className="tabular-nums">
                      {safeNodePage} / {totalNodePages}
                    </span>
                    <button
                      type="button"
                      disabled={safeNodePage >= totalNodePages}
                      onClick={() => setNodePage((p) => Math.min(totalNodePages, p + 1))}
                      className="rounded border border-slate-200 px-2.5 py-1 disabled:opacity-40 dark:border-slate-700"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Incoming / Outgoing Edge Inspector Panel */}
          {inspectedNode && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    {inspectedNode.title}
                  </h3>
                  <p className="mt-0.5 break-all text-[11px] text-slate-500 dark:text-slate-400">
                    {inspectedNode.normalizedUrl}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedNodeUrl(null)}
                  className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                  aria-label="Close link details"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setManualDestUrl(inspectedNode.normalizedUrl);
                    setManualSourceUrl(
                      verifiedCatalogPages.find((p) => p.url !== inspectedNode.normalizedUrl)?.url ||
                        ''
                    );
                    setShowManualModal(true);
                  }}
                  className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300"
                >
                  + Add Inbound Link Here
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'on-page-seo',
                      label: 'Optimize in On-Page SEO',
                      description: `Open ${inspectedNode.normalizedUrl} in On-Page SEO to edit page metadata or copy.`,
                      websiteId: activeWebsite!.id,
                      targetUrl: inspectedNode.normalizedUrl,
                      title: inspectedNode.title,
                    })
                  }
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Open in On-Page SEO
                </button>
              </div>

              <div>
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Incoming Internal Links ({inspectedEdges.incoming.length})
                </h4>
                {inspectedEdges.incoming.length === 0 ? (
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                    No incoming internal links observed across scanned pages.
                  </p>
                ) : (
                  <ul className="mt-2 max-h-48 space-y-1.5 overflow-y-auto text-xs">
                    {inspectedEdges.incoming.slice(0, 25).map((e) => (
                      <li
                        key={e.id}
                        className="rounded border border-slate-100 p-2 dark:border-slate-800"
                      >
                        <div className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          Anchor: "{e.anchorText}"
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          From: {e.sourceUrl} · {e.positionContext}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Outgoing Internal Links ({inspectedEdges.outgoing.length})
                </h4>
                {inspectedEdges.outgoing.length === 0 ? (
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                    No outgoing internal links observed on this page.
                  </p>
                ) : (
                  <ul className="mt-2 max-h-48 space-y-1.5 overflow-y-auto text-xs">
                    {inspectedEdges.outgoing.slice(0, 25).map((e) => (
                      <li
                        key={e.id}
                        className="rounded border border-slate-100 p-2 dark:border-slate-800"
                      >
                        <div className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          "{e.anchorText}" {e.isBroken ? '· BROKEN' : e.isRedirecting ? '· REDIRECT' : ''}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          To: {e.destinationUrl} · {e.positionContext}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Detected Issues */}
      {activeTab === 'issues' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
            <select
              aria-label="Filter issues by severity"
              value={issueSeverityFilter}
              onChange={(e) => setIssueSeverityFilter(e.target.value as IssueSeverityFilter)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="All">All Severities</option>
              <option value="Critical">Critical</option>
              <option value="High">High</option>
              <option value="Medium">Medium</option>
              <option value="Low">Low</option>
            </select>

            <select
              aria-label="Filter issues by type"
              value={issueTypeFilter}
              onChange={(e) => setIssueTypeFilter(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="all">All Issue Types</option>
              <option value="broken_link">Broken Internal Links</option>
              <option value="redirect_link">Redirecting Links</option>
              <option value="redirect_chain">Redirect Chains</option>
              <option value="orphan_candidate">Orphan Candidates</option>
              <option value="low_inbound">Low Inbound Links</option>
              <option value="low_outbound">Low Outbound Links</option>
              <option value="non_canonical_target">Non-Canonical Targets</option>
              <option value="excessive_exact_anchor">Repetitive Anchors</option>
              <option value="self_link">Self Links</option>
            </select>
          </div>

          {filteredIssues.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              No internal linking issues matching these filters.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredIssues.map((issue: InternalLinkIssueRecord) => (
                <div
                  key={issue.id}
                  className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className={`font-semibold ${priorityTextColor(issue.severity)}`}>
                          {issue.severity}
                        </span>
                        <span className="text-slate-400">·</span>
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {issue.type.replace(/_/g, ' ')}
                        </span>
                      </div>
                      <p className="text-xs font-medium text-slate-800 dark:text-slate-200">
                        {issue.detail}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 break-all">
                        Source: {issue.sourceUrl} → Destination: {issue.destinationUrl}
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400">
                        <strong>Fix:</strong> {issue.recommendedFix}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {issue.observedEvidence} · {issue.limitationNote}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setPendingHandoff({
                            targetModule: 'website-audit',
                            label: 'Inspect in Website Audit',
                            description: `Open Website Audit for ${issue.destinationUrl} to verify HTTP status and metadata.`,
                            websiteId: activeWebsite!.id,
                            targetUrl: issue.destinationUrl,
                          })
                        }
                        className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        Audit URL
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Opportunities & Recommendation Queue */}
      {activeTab === 'opportunities' && (
        <div className="space-y-6">
          {/* Deterministic Opportunities Detected from Graph */}
          {candidateOpportunities.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                Detected Contextual Opportunities ({candidateOpportunities.length})
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Deterministic candidates ranked by topical overlap, orphan/inbound gap, GSC impressions, and anchor diversity.
              </p>
              <div className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
                {candidateOpportunities.slice(0, 12).map((cand) => (
                  <div
                    key={cand.candidateKey}
                    className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className={`font-semibold ${priorityTextColor(cand.priority.priorityTier)}`}>
                          {cand.priority.priorityTier} ({cand.priority.totalScore}/100)
                        </span>
                        <span className="text-slate-400">·</span>
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          Anchor: "{cand.suggestedAnchor}"
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-400 break-all">
                        {cand.sourceUrl} → {cand.destinationUrl}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {cand.priority.rationale}
                      </div>
                    </div>

                    <div className="shrink-0">
                      {cand.existingRecommendationId ? (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRecId(cand.existingRecommendationId!);
                            setActiveTab('workspace');
                          }}
                          className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300"
                        >
                          Open Draft ({cand.existingStatus})
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleCreateRecommendationFromCandidate(cand)}
                          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                        >
                          Create Review Draft
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Saved Recommendations Queue */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="search"
                  value={recSearch}
                  onChange={(e) => setRecSearch(e.target.value)}
                  placeholder="Search recommendations by anchor or URL..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>

              <select
                aria-label="Filter recommendations by status"
                value={recStatusFilter}
                onChange={(e) => setRecStatusFilter(e.target.value as 'all' | InternalLinkStatus)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="all">All Statuses</option>
                <option value="identified">Identified</option>
                <option value="suggested">AI Suggested</option>
                <option value="in_review">In Review</option>
                <option value="approved">Approved</option>
                <option value="prepared">Prepared</option>
                <option value="rejected">Rejected</option>
                <option value="dismissed">Dismissed</option>
              </select>

              <select
                aria-label="Filter recommendations by priority"
                value={recPriorityFilter}
                onChange={(e) =>
                  setRecPriorityFilter(e.target.value as 'All' | InternalLinkPriorityTier)
                }
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="All">All Priorities</option>
                <option value="Critical">Critical</option>
                <option value="High">High</option>
                <option value="Medium">Medium</option>
                <option value="Low">Low</option>
              </select>
            </div>

            {filteredRecommendations.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                No saved internal linking recommendations yet. Generate AI suggestions or create a draft from detected opportunities above.
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredRecommendations.map((rec) => {
                  const meta = INTERNAL_LINK_STATUS_META[rec.status];
                  return (
                    <div
                      key={rec.id}
                      className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800 dark:bg-slate-900"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className={`font-semibold ${priorityTextColor(rec.priorityTier)}`}>
                            {rec.priorityTier} ({rec.opportunityScore}/100)
                          </span>
                          <span className="text-slate-400">·</span>
                          <StatusText
                            label={meta?.label || rec.status}
                            tone={statusToneFromMeta(meta?.tone || 'neutral')}
                          />
                          {rec.humanApproved && (
                            <>
                              <span className="text-slate-400">·</span>
                              <StatusText label="Human Approved" tone="success" />
                            </>
                          )}
                          {rec.isAppliedOnLiveSite && (
                            <>
                              <span className="text-slate-400">·</span>
                              <StatusText label="Verified Live" tone="success" />
                            </>
                          )}
                        </div>
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          Anchor: "{rec.anchorText}"
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-400 break-all">
                          {rec.sourceUrl} → {rec.destinationUrl}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRecId(rec.id);
                            setActiveTab('workspace');
                          }}
                          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                        >
                          Review Draft
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: Editorial Split Review & Approval Workspace */}
      {activeTab === 'workspace' && (
        <div className="space-y-5">
          {!selectedRec ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              Select or generate an internal link recommendation first to inspect before/after snippets and approve drafts.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Main Split Review Column */}
              <div className="lg:col-span-8 space-y-4">
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4 dark:border-slate-800 dark:bg-slate-900">
                  {/* Recommendation Selector + Status Header */}
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
                    <div className="flex-1 min-w-0">
                      <select
                        aria-label="Select recommendation to review"
                        value={selectedRec.id}
                        onChange={(e) => setSelectedRecId(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {siteRecommendations.map((r) => (
                          <option key={r.id} value={r.id}>
                            [{r.status}] "{r.anchorText}" → {r.destinationUrl}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <StatusText
                        label={INTERNAL_LINK_STATUS_META[selectedRec.status]?.label || selectedRec.status}
                        tone={statusToneFromMeta(
                          INTERNAL_LINK_STATUS_META[selectedRec.status]?.tone || 'neutral'
                        )}
                      />
                      <span className="text-slate-400">·</span>
                      <span className="tabular-nums font-semibold">
                        Score {selectedRec.opportunityScore}/100 ({selectedRec.priorityTier})
                      </span>
                    </div>
                  </div>

                  {/* Invalidation Alert if approved & currently modified */}
                  {selectedRec.humanApproved && hasUnsavedMaterialChanges && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                      <div>
                        <strong>Approval invalidation notice:</strong> You modified anchor text, destination URL, or content on an already approved link. Saving this edit will automatically reset approval to{' '}
                        <strong>In Review</strong> and require fresh reviewer approval.
                      </div>
                    </div>
                  )}

                  {/* Source (Read-Only) -> Editable Verified Destination + Anchor */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Source Page (Verified)
                      </label>
                      <div className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 break-all dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                        {selectedRec.sourceUrl}
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="edit-dest-select"
                        className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
                      >
                        Verified Catalog Destination URL
                      </label>
                      <select
                        id="edit-dest-select"
                        value={editDestUrl}
                        onChange={(e) => setEditDestUrl(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        {!verifiedCatalogPages.some(
                          (p) =>
                            normalizeInternalUrl(p.url) === normalizeInternalUrl(editDestUrl)
                        ) && <option value={editDestUrl}>{editDestUrl}</option>}
                        {verifiedCatalogPages
                          .filter(
                            (p) =>
                              normalizeInternalUrl(p.url) !==
                              normalizeInternalUrl(selectedRec.sourceUrl)
                          )
                          .map((p) => (
                            <option key={p.url} value={p.url}>
                              {p.title} ({p.url})
                            </option>
                          ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="edit-anchor-input"
                        className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
                      >
                        Anchor Text
                      </label>
                      <input
                        id="edit-anchor-input"
                        type="text"
                        value={editAnchorText}
                        onChange={(e) => setEditAnchorText(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="edit-placement-input"
                        className="block text-[11px] font-medium text-slate-500 dark:text-slate-400"
                      >
                        Suggested Placement
                      </label>
                      <input
                        id="edit-placement-input"
                        type="text"
                        value={editPlacement}
                        onChange={(e) => setEditPlacement(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {/* Comparison Mode Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                      <button
                        type="button"
                        onClick={() => setCompareMode('side-by-side')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                          compareMode === 'side-by-side'
                            ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-900 dark:text-indigo-300'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <Columns className="h-3.5 w-3.5" />
                        <span>Side-by-Side</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setCompareMode('diff')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                          compareMode === 'diff'
                            ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-900 dark:text-indigo-300'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <GitCompare className="h-3.5 w-3.5" />
                        <span>Diff View</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setCompareMode('html')}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                          compareMode === 'html'
                            ? 'bg-white text-indigo-700 shadow-xs dark:bg-slate-900 dark:text-indigo-300'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <FileCode className="h-3.5 w-3.5" />
                        <span>Sanitized HTML</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={savingAction || !editAnchorText.trim()}
                      onClick={() =>
                        handlePatchRecommendation('edit_draft', {
                          anchorText: editAnchorText,
                          destinationUrl: editDestUrl,
                          suggestedPlacement: editPlacement,
                          contextSnippet: editSnippet,
                          proposedContentMarkdown: editMarkdown,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300"
                    >
                      {savingAction ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      <span>Save Draft Edits</span>
                    </button>
                  </div>

                  {/* Comparison Views */}
                  {compareMode === 'side-by-side' && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <div>
                        <p className="mb-1 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                          Original Content Snapshot
                        </p>
                        <pre className="h-56 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
                          {selectedRec.originalContentSnapshot}
                        </pre>
                      </div>
                      <div>
                        <label
                          htmlFor="proposed-md-textarea"
                          className="mb-1 block text-[11px] font-semibold text-slate-500 dark:text-slate-400"
                        >
                          Proposed Content With Internal Link (Markdown)
                        </label>
                        <textarea
                          id="proposed-md-textarea"
                          value={editMarkdown}
                          onChange={(e) => setEditMarkdown(e.target.value)}
                          className="h-56 w-full rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                      </div>
                    </div>
                  )}

                  {compareMode === 'diff' && (
                    <div className="h-60 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs dark:border-slate-700 dark:bg-slate-950">
                      {diffLines.map((d, i) => (
                        <div
                          key={i}
                          className={
                            d.type === 'added'
                              ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 px-1.5 py-0.5'
                              : d.type === 'removed'
                                ? 'bg-red-500/15 text-red-800 dark:text-red-300 px-1.5 py-0.5'
                                : 'text-slate-600 dark:text-slate-400 px-1.5 py-0.5'
                          }
                        >
                          {d.type === 'added' ? '+ ' : d.type === 'removed' ? '- ' : '  '}
                          {d.text}
                        </div>
                      ))}
                    </div>
                  )}

                  {compareMode === 'html' && (
                    <div
                      className="h-60 overflow-y-auto rounded-lg border border-slate-200 bg-white p-4 text-xs prose prose-slate dark:prose-invert max-w-none dark:border-slate-700 dark:bg-slate-950"
                      dangerouslySetInnerHTML={{ __html: safeDraftHtmlPreview }}
                    />
                  )}

                  {/* Human Approval Gate & Publishing Safeguards */}
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-3 dark:border-slate-700 dark:bg-slate-950/60">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                        <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        <span>Editorial Approval & Export Gate</span>
                      </div>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        {selectedRec.humanApproved
                          ? `Approved by ${selectedRec.approvedByEmail || 'Reviewer'} on ${formatShortDate(selectedRec.approvedAt)}`
                          : 'Awaiting explicit human approval'}
                      </span>
                    </div>

                    <label className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={confirmHumanApproval}
                        onChange={(e) => setConfirmHumanApproval(e.target.checked)}
                        className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span>
                        I confirm I reviewed the source/destination URLs, anchor text, and proposed placement. Live WordPress mutation remains disabled until manual export/publish.
                      </span>
                    </label>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={
                          savingAction || !confirmHumanApproval || hasUnsavedMaterialChanges
                        }
                        onClick={() =>
                          handlePatchRecommendation('approve', { confirmApproval: true })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Approve Link</span>
                      </button>

                      <button
                        type="button"
                        disabled={
                          savingAction ||
                          !selectedRec.humanApproved ||
                          hasUnsavedMaterialChanges
                        }
                        onClick={() => handlePatchRecommendation('prepare')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        <span>Prepare WordPress Draft Package</span>
                      </button>

                      <button
                        type="button"
                        disabled={savingAction}
                        onClick={() => handlePatchRecommendation('reject')}
                        className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/40"
                      >
                        Reject
                      </button>

                      {hasUnsavedMaterialChanges && (
                        <span className="text-[11px] text-amber-700 dark:text-amber-400">
                          Save draft edits before approving or preparing.
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Prepared Draft Package / WordPress Fail-Closed Preview */}
                  {(wpPreviewData || selectedRec.status === 'prepared') && (
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 p-3.5 space-y-2 text-xs dark:border-indigo-900 dark:bg-indigo-950/30">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-indigo-900 dark:text-indigo-200">
                          WordPress Draft Export Package (Manual Apply Only)
                        </span>
                        <StatusText label="Live Publishing Disabled" tone="info" />
                      </div>
                      <p className="text-indigo-800 dark:text-indigo-300">
                        {(
                          wpPreviewData ||
                          buildInternalLinkWordPressDraftPreview({
                            recommendation: selectedRec,
                            website: activeWebsite,
                            wpConnection: activeWpConn,
                          })
                        ).notice}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(selectedRec.proposedContentHtml);
                            toast({ title: 'Sanitized HTML copied', variant: 'success' });
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-white px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 dark:border-indigo-700 dark:bg-slate-900 dark:text-indigo-300"
                        >
                          <Copy className="h-3 w-3" />
                          <span>Copy HTML Snippet</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadTextFile(
                              `internal-link-${selectedRec.id}.html`,
                              selectedRec.proposedContentHtml,
                              'text/html;charset=utf-8;'
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-white px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 dark:border-indigo-700 dark:bg-slate-900 dark:text-indigo-300"
                        >
                          <Download className="h-3 w-3" />
                          <span>Download HTML</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Right Context Column: Evidence, Breakdown, Revisions, Handoffs */}
              <div className="lg:col-span-4 space-y-4">
                {/* Priority Breakdown & Evidence */}
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 text-xs dark:border-slate-800 dark:bg-slate-900">
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                    Evidence & Scoring
                  </h3>
                  <div className="space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                    <div className="flex justify-between">
                      <span>Topical Overlap (max 30)</span>
                      <span className="font-semibold tabular-nums">
                        {selectedRec.opportunityBreakdown.topicalRelevanceScore}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Coverage / Orphan Gap (max 25)</span>
                      <span className="font-semibold tabular-nums">
                        {selectedRec.opportunityBreakdown.coverageGapScore}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Destination Role (max 20)</span>
                      <span className="font-semibold tabular-nums">
                        {selectedRec.opportunityBreakdown.destinationImportanceScore}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Verified GSC Evidence (max 15)</span>
                      <span className="font-semibold tabular-nums">
                        {selectedRec.opportunityBreakdown.gscEvidenceScore}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Anchor Diversity (max 10)</span>
                      <span className="font-semibold tabular-nums">
                        {selectedRec.opportunityBreakdown.anchorDiversityScore}
                      </span>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400 border-t border-slate-100 pt-2 dark:border-slate-800">
                    {selectedRec.topicalRelevanceReason}
                  </p>
                  {selectedRec.evidence.length > 0 && (
                    <ul className="list-disc pl-4 space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                      {selectedRec.evidence.map((ev, i) => (
                        <li key={i}>{ev}</li>
                      ))}
                    </ul>
                  )}
                  <div className="rounded bg-slate-50 p-2 text-[11px] text-slate-600 dark:bg-slate-800/60 dark:text-slate-400">
                    <strong>Live Verification:</strong> {selectedRec.liveVerificationNote}
                  </div>
                </div>

                {/* Cross-Module Handoffs */}
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5 text-xs dark:border-slate-800 dark:bg-slate-900">
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                    Continue in Connected Modules
                  </h3>
                  <div className="grid grid-cols-1 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setPendingHandoff({
                          targetModule: 'content-refresh',
                          label: 'Open in Content Refresh',
                          description: `Hand off ${selectedRec.sourceUrl} with anchor "${selectedRec.anchorText}" into Content Refresh Automation.`,
                          websiteId: selectedRec.websiteId,
                          targetUrl: selectedRec.sourceUrl,
                          keyword: selectedRec.anchorText,
                          title: selectedRec.sourceTitle,
                        })
                      }
                      className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <span>Content Refresh Automation</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPendingHandoff({
                          targetModule: 'article-writer',
                          label: 'Open in AI Article Writer',
                          description: `Create or update supporting article content targeting "${selectedRec.anchorText}" for ${selectedRec.destinationUrl}.`,
                          websiteId: selectedRec.websiteId,
                          targetUrl: selectedRec.sourceUrl,
                          keyword: selectedRec.anchorText,
                          title: selectedRec.destinationTitle,
                        })
                      }
                      className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <span>AI Article Writer</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPendingHandoff({
                          targetModule: 'on-page-seo',
                          label: 'Open in On-Page SEO',
                          description: `Inspect and optimize metadata or body copy for ${selectedRec.sourceUrl}.`,
                          websiteId: selectedRec.websiteId,
                          targetUrl: selectedRec.sourceUrl,
                          keyword: selectedRec.anchorText,
                          title: selectedRec.sourceTitle,
                        })
                      }
                      className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <span>On-Page SEO Optimizer</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Revision History & Pre-Restore Backup */}
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5 text-xs dark:border-slate-800 dark:bg-slate-900">
                  <div className="flex items-center gap-1.5">
                    <History className="h-4 w-4 text-slate-500" />
                    <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                      Revision History ({recRevisions.length})
                    </h3>
                  </div>
                  {recRevisions.length === 0 ? (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      No revision snapshots recorded yet.
                    </p>
                  ) : (
                    <ul className="max-h-56 space-y-2 overflow-y-auto">
                      {recRevisions.map((rev) => (
                        <li
                          key={rev.id}
                          className="flex items-start justify-between gap-2 rounded-lg border border-slate-100 p-2 text-[11px] dark:border-slate-800"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-800 dark:text-slate-200">
                              Rev #{rev.revisionNumber} · {rev.changeType}
                            </div>
                            <div className="text-slate-600 dark:text-slate-400">
                              {rev.changeSummary}
                            </div>
                            <div className="text-slate-400">{formatShortDate(rev.createdAt)}</div>
                          </div>
                          <button
                            type="button"
                            disabled={savingAction}
                            onClick={() =>
                              handlePatchRecommendation('restore_revision', { revisionId: rev.id })
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>Restore</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Manual Link Modal */}
      {showManualModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form
            onSubmit={handleCreateManualRecommendation}
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                Add Verified Internal Link Recommendation
              </h3>
              <button
                type="button"
                onClick={() => setShowManualModal(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Source Page URL
                </label>
                <select
                  required
                  value={manualSourceUrl}
                  onChange={(e) => setManualSourceUrl(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                >
                  {verifiedCatalogPages.map((p) => (
                    <option key={p.url} value={p.url}>
                      {p.title} ({p.url})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Verified Destination URL
                </label>
                <select
                  required
                  value={manualDestUrl}
                  onChange={(e) => setManualDestUrl(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                >
                  {verifiedCatalogPages
                    .filter((p) => p.url !== manualSourceUrl)
                    .map((p) => (
                      <option key={p.url} value={p.url}>
                        {p.title} ({p.url})
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Anchor Text
                </label>
                <input
                  required
                  type="text"
                  value={manualAnchor}
                  onChange={(e) => setManualAnchor(e.target.value)}
                  placeholder="Descriptive contextual anchor text..."
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Placement Note
                </label>
                <input
                  type="text"
                  value={manualPlacement}
                  onChange={(e) => setManualPlacement(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowManualModal(false)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingManual || !manualAnchor.trim()}
                className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {creatingManual ? 'Creating...' : 'Create Draft'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Explicit Confirmation Modal Before Navigating Across Modules */}
      {pendingHandoff && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 space-y-4 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
              {pendingHandoff.label}
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              {pendingHandoff.description}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingHandoff(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = pendingHandoff;
                  setPendingHandoff(null);
                  onHandoffToModule({
                    targetModule: target.targetModule,
                    websiteId: target.websiteId,
                    targetUrl: target.targetUrl,
                    keyword: target.keyword,
                    title: target.title,
                  });
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <span>Confirm & Open</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

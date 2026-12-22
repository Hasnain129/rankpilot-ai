import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Columns,
  Download,
  ExternalLink,
  FileCode,
  FileText,
  Filter,
  GitCompare,
  History,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { EmptyState, ErrorBanner, StatusText } from '../components/ui/DataState';
import { useToast } from '../context/ToastContext';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import {
  CONTENT_REFRESH_STATUS_META,
  DEFAULT_CONTENT_DECAY_THRESHOLDS,
  buildRefreshWordPressDraftPreview,
  computeContentDiffLines,
  computeRefreshContentHash,
  exportRefreshTaskCleanHtml,
  exportRefreshTaskFullHtml,
  exportRefreshTaskMarkdown,
  normalizeComparableUrl,
  normalizeContentDecayThresholds,
  scoreContentRefreshDraft,
} from '../lib/contentRefresh';
import type {
  ContentDecayThresholds,
  ContentRefreshCandidate,
  ContentRefreshDecaySignalType,
  ContentRefreshPriorityTier,
  ContentRefreshRevision,
  ContentRefreshSectionDecision,
  ContentRefreshStatus,
  ContentRefreshTask,
  NavSection,
  Website,
} from '../types';

export interface ContentRefreshPrefill {
  websiteId?: string;
  targetUrl?: string;
  keyword?: string;
  title?: string;
}

export interface ContentRefreshViewProps {
  websites: Website[];
  tasks: ContentRefreshTask[];
  revisionsByTask: Record<string, ContentRefreshRevision[]>;
  candidates: ContentRefreshCandidate[];
  globalNotices: string[];
  unavailableModules: string[];
  thresholds: ContentDecayThresholds;
  selectedWebsiteId: string;
  loading: boolean;
  candidatesLoading: boolean;
  error: string | null;
  candidatesError: string | null;
  permissionDenied: boolean;
  onRetryLoad: () => void;
  onFetchCandidates: (
    websiteId: string,
    customThresholds?: ContentDecayThresholds
  ) => Promise<void>;
  onTaskSynced: (task: ContentRefreshTask) => void;
  onAddWebsitePrompt: () => void;
  onHandoffToModule: (params: {
    targetModule: NavSection;
    websiteId: string;
    targetUrl?: string;
    keyword?: string;
    title?: string;
    task?: ContentRefreshTask;
  }) => void;
  prefill?: ContentRefreshPrefill | null;
  onClearPrefill?: () => void;
}

type RefreshTab = 'queue' | 'workspace';
type CompareMode = 'side-by-side' | 'diff';
type SortMode = 'priority' | 'clicks_lost' | 'impressions' | 'updated';

interface PendingHandoffConfirm {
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
  URL.revokeObjectURL(url);
}

function getTierTextColor(tier: ContentRefreshPriorityTier): string {
  switch (tier) {
    case 'Critical':
      return 'text-red-700 dark:text-red-400';
    case 'High':
      return 'text-amber-700 dark:text-amber-400';
    case 'Medium':
      return 'text-indigo-700 dark:text-indigo-400';
    default:
      return 'text-slate-600 dark:text-slate-400';
  }
}

export function ContentRefreshView({
  websites,
  tasks,
  revisionsByTask,
  candidates,
  globalNotices,
  unavailableModules,
  thresholds,
  selectedWebsiteId,
  loading,
  candidatesLoading,
  error,
  candidatesError,
  permissionDenied,
  onRetryLoad,
  onFetchCandidates,
  onTaskSynced,
  onAddWebsitePrompt,
  onHandoffToModule,
  prefill = null,
  onClearPrefill,
}: ContentRefreshViewProps) {
  const { toast } = useToast();

  const [activeTab, setActiveTab] = useState<RefreshTab>('queue');
  const [selectedTaskId, setSelectedTaskId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'all' | ContentRefreshPriorityTier>('all');
  const [signalFilter, setSignalFilter] = useState<'all' | ContentRefreshDecaySignalType>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'unstarted' | ContentRefreshStatus>('all');
  const [sortBy, setSortBy] = useState<SortMode>('priority');

  const [showThresholds, setShowThresholds] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState<ContentDecayThresholds>(thresholds);

  const [showManualCreate, setShowManualCreate] = useState(false);
  const [manualSiteId, setManualSiteId] = useState<string>(
    selectedWebsiteId !== 'all' ? selectedWebsiteId : websites[0]?.id || ''
  );
  const [manualTargetUrl, setManualTargetUrl] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualKeyword, setManualKeyword] = useState('');
  const [manualContent, setManualContent] = useState('');
  const [creatingTaskKey, setCreatingTaskKey] = useState<string | null>(null);

  // Workspace editing states
  const [compareMode, setCompareMode] = useState<CompareMode>('side-by-side');
  const [aiInstructions, setAiInstructions] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [updatingDecisions, setUpdatingDecisions] = useState(false);
  const [approving, setApproving] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [restoringRevId, setRestoringRevId] = useState<string | null>(null);
  const [checkingPostMetrics, setCheckingPostMetrics] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [showWpPreview, setShowWpPreview] = useState(false);
  const [wpPreviewData, setWpPreviewData] = useState<ReturnType<typeof buildRefreshWordPressDraftPreview> | null>(null);
  const [approvalChecked, setApprovalChecked] = useState(false);

  const [draftTitle, setDraftTitle] = useState('');
  const [draftSeoTitle, setDraftSeoTitle] = useState('');
  const [draftMeta, setDraftMeta] = useState('');
  const [draftSlug, setDraftSlug] = useState('');
  const [draftKeyword, setDraftKeyword] = useState('');
  const [draftSecondaryKeywords, setDraftSecondaryKeywords] = useState('');
  const [draftMarkdown, setDraftMarkdown] = useState('');

  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoffConfirm | null>(null);

  useEffect(() => {
    setThresholdDraft(thresholds);
  }, [thresholds]);

  useEffect(() => {
    if (selectedWebsiteId !== 'all') {
      setManualSiteId(selectedWebsiteId);
    } else if (!manualSiteId && websites[0]) {
      setManualSiteId(websites[0].id);
    }
  }, [selectedWebsiteId, websites, manualSiteId]);

  useEffect(() => {
    if (websites.length > 0 && !permissionDenied) {
      void onFetchCandidates(selectedWebsiteId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWebsiteId, websites.length]);

  useEffect(() => {
    if (!prefill) return;
    if (prefill.targetUrl) {
      const existing = tasks.find(
        (t) =>
          (!prefill.websiteId || t.websiteId === prefill.websiteId) &&
          normalizeComparableUrl(t.targetUrl) === normalizeComparableUrl(prefill.targetUrl)
      );
      if (existing) {
        setSelectedTaskId(existing.id);
        setActiveTab('workspace');
      } else {
        setShowManualCreate(true);
        if (prefill.websiteId) setManualSiteId(prefill.websiteId);
        setManualTargetUrl(prefill.targetUrl || '');
        setManualKeyword(prefill.keyword || '');
        setManualTitle(prefill.title || '');
        setActiveTab('queue');
      }
    } else if (prefill.keyword) {
      setSearchQuery(prefill.keyword);
      setActiveTab('queue');
    }
    onClearPrefill?.();
  }, [prefill, tasks, onClearPrefill]);

  const scopedTasks = useMemo(
    () =>
      selectedWebsiteId === 'all'
        ? tasks
        : tasks.filter((t) => t.websiteId === selectedWebsiteId),
    [tasks, selectedWebsiteId]
  );

  const selectedTask = useMemo(
    () =>
      scopedTasks.find((t) => t.id === selectedTaskId) ||
      tasks.find((t) => t.id === selectedTaskId) ||
      null,
    [scopedTasks, tasks, selectedTaskId]
  );

  // Sync draft editor fields whenever selectedTask changes or increments revision
  useEffect(() => {
    if (!selectedTask) return;
    const base = selectedTask.proposedRefresh || selectedTask.originalSnapshot;
    setDraftTitle(base.title || selectedTask.title || '');
    setDraftSeoTitle(base.seoTitle || '');
    setDraftMeta(base.metaDescription || '');
    setDraftSlug(base.slug || '');
    setDraftKeyword(selectedTask.primaryKeyword || '');
    setDraftSecondaryKeywords((selectedTask.secondaryKeywords || []).join(', '));
    setDraftMarkdown(base.contentMarkdown || '');
    setApprovalChecked(Boolean(selectedTask.humanApproved));
    setWpPreviewData(null);
    setShowWpPreview(false);
  }, [selectedTask?.id, selectedTask?.revision]);

  // Unified queue items combining saved tasks + unstarted candidates
  type QueueRow =
    | { kind: 'task'; task: ContentRefreshTask; candidate?: ContentRefreshCandidate }
    | { kind: 'candidate'; candidate: ContentRefreshCandidate };

  const queueRows = useMemo(() => {
    const taskByKey = new Map<string, ContentRefreshTask>();
    for (const t of scopedTasks) {
      taskByKey.set(t.candidateKey, t);
    }
    const candidateByKey = new Map<string, ContentRefreshCandidate>();
    for (const c of candidates) {
      if (selectedWebsiteId === 'all' || c.websiteId === selectedWebsiteId) {
        candidateByKey.set(c.candidateKey, c);
      }
    }

    const rows: QueueRow[] = [];
    for (const t of scopedTasks) {
      rows.push({ kind: 'task', task: t, candidate: candidateByKey.get(t.candidateKey) });
    }
    for (const c of candidateByKey.values()) {
      if (!taskByKey.has(c.candidateKey)) {
        rows.push({ kind: 'candidate', candidate: c });
      }
    }

    const q = searchQuery.trim().toLowerCase();
    const filtered = rows.filter((row) => {
      const title = row.kind === 'task' ? row.task.title : row.candidate.title;
      const url = row.kind === 'task' ? row.task.targetUrl : row.candidate.targetUrl;
      const kw = row.kind === 'task' ? row.task.primaryKeyword : row.candidate.primaryKeyword;
      const tier =
        row.kind === 'task' ? row.task.priority.priorityTier : row.candidate.priority.priorityTier;
      const signals = row.kind === 'task' ? row.task.signals : row.candidate.signals;
      const status = row.kind === 'task' ? row.task.status : 'unstarted';

      if (q) {
        const hay = `${title} ${url} ${kw}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (priorityFilter !== 'all' && tier !== priorityFilter) return false;
      if (signalFilter !== 'all' && !signals.some((s) => s.type === signalFilter)) return false;
      if (statusFilter !== 'all' && status !== statusFilter) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const pA = a.kind === 'task' ? a.task.priority.totalScore : a.candidate.priority.totalScore;
      const pB = b.kind === 'task' ? b.task.priority.totalScore : b.candidate.priority.totalScore;
      if (sortBy === 'priority') return pB - pA;
      if (sortBy === 'clicks_lost') {
        const cA =
          a.kind === 'task'
            ? a.candidate?.clickDeltaPct ?? 0
            : a.candidate.clickDeltaPct ?? 0;
        const cB =
          b.kind === 'task'
            ? b.candidate?.clickDeltaPct ?? 0
            : b.candidate.clickDeltaPct ?? 0;
        return cA - cB;
      }
      if (sortBy === 'impressions') {
        const iA = a.kind === 'task' ? a.candidate?.currentImpressions ?? 0 : a.candidate.currentImpressions ?? 0;
        const iB = b.kind === 'task' ? b.candidate?.currentImpressions ?? 0 : b.candidate.currentImpressions ?? 0;
        return iB - iA;
      }
      const uA = a.kind === 'task' ? Date.parse(String(a.task.updatedAt || a.task.createdAt || '')) || 0 : 0;
      const uB = b.kind === 'task' ? Date.parse(String(b.task.updatedAt || b.task.createdAt || '')) || 0 : 0;
      return uB - uA;
    });

    return filtered;
  }, [scopedTasks, candidates, selectedWebsiteId, searchQuery, priorityFilter, signalFilter, statusFilter, sortBy]);

  // Dashboard stats strictly computed from actual records
  const stats = useMemo(() => {
    const scopedCandidates =
      selectedWebsiteId === 'all'
        ? candidates
        : candidates.filter((c) => c.websiteId === selectedWebsiteId);
    const totalSignalsCount = new Set([
      ...scopedCandidates.map((c) => c.candidateKey),
      ...scopedTasks.filter((t) => t.status !== 'dismissed').map((t) => t.candidateKey),
    ]).size;
    const criticalOrHigh = scopedCandidates.filter(
      (c) => c.priority.priorityTier === 'Critical' || c.priority.priorityTier === 'High'
    ).length;
    const activeDrafts = scopedTasks.filter(
      (t) => t.status === 'planned' || t.status === 'in_progress' || t.status === 'ready_for_review'
    ).length;
    const approvedOrCompleted = scopedTasks.filter(
      (t) => t.status === 'approved' || t.status === 'completed'
    ).length;

    const scoredTasks = scopedTasks.filter((t) => Boolean(t.proposedRefresh));
    const avgBefore =
      scoredTasks.length > 0
        ? Math.round(
            scoredTasks.reduce((sum, t) => sum + (t.beforeSeoScore || 0), 0) / scoredTasks.length
          )
        : null;
    const avgAfter =
      scoredTasks.length > 0
        ? Math.round(
            scoredTasks.reduce((sum, t) => sum + (t.afterSeoScore || 0), 0) / scoredTasks.length
          )
        : null;

    return {
      totalSignalsCount,
      criticalOrHigh,
      activeDrafts,
      approvedOrCompleted,
      avgBefore,
      avgAfter,
    };
  }, [candidates, scopedTasks, selectedWebsiteId]);

  const liveScorePreview = useMemo(() => {
    if (!selectedTask) return null;
    const site = websites.find((w) => w.id === selectedTask.websiteId);
    return scoreContentRefreshDraft({
      title: draftTitle,
      seoTitle: draftSeoTitle,
      metaDescription: draftMeta,
      slug: draftSlug,
      primaryKeyword: draftKeyword,
      secondaryKeywords: draftSecondaryKeywords
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      contentMarkdown: draftMarkdown,
      websiteUrl: site?.url,
    });
  }, [
    selectedTask,
    websites,
    draftTitle,
    draftSeoTitle,
    draftMeta,
    draftSlug,
    draftKeyword,
    draftSecondaryKeywords,
    draftMarkdown,
  ]);

  const currentDraftHash = useMemo(
    () =>
      computeRefreshContentHash({
        title: draftTitle,
        seoTitle: draftSeoTitle,
        metaDescription: draftMeta,
        slug: draftSlug,
        contentMarkdown: draftMarkdown,
      }),
    [draftTitle, draftSeoTitle, draftMeta, draftSlug, draftMarkdown]
  );

  const hasUnsavedDraftChanges = useMemo(() => {
    if (!selectedTask) return false;
    const persisted = selectedTask.proposedRefresh || selectedTask.originalSnapshot;
    const persistedHash = computeRefreshContentHash({
      title: persisted.title,
      seoTitle: persisted.seoTitle,
      metaDescription: persisted.metaDescription,
      slug: persisted.slug,
      contentMarkdown: persisted.contentMarkdown,
    });
    return (
      persistedHash !== currentDraftHash ||
      draftKeyword.trim() !== (selectedTask.primaryKeyword || '').trim()
    );
  }, [selectedTask, currentDraftHash, draftKeyword]);

  const diffPreview = useMemo(() => {
    if (!selectedTask) return null;
    return computeContentDiffLines(selectedTask.originalSnapshot.contentMarkdown, draftMarkdown);
  }, [selectedTask, draftMarkdown]);

  const handleCreateTaskFromCandidate = async (candidate: ContentRefreshCandidate) => {
    setCreatingTaskKey(candidate.candidateKey);
    try {
      const res = await apiFetch<{ task: ContentRefreshTask; deduplicated?: boolean }>(
        '/api/content-refresh/tasks',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: candidate.websiteId,
            targetUrl: candidate.targetUrl,
            title: candidate.title,
            primaryKeyword: candidate.primaryKeyword,
            secondaryKeywords: candidate.secondaryKeywords,
            idempotencyKey: candidate.candidateKey,
          }),
        }
      );
      onTaskSynced(res.task);
      setSelectedTaskId(res.task.id);
      setActiveTab('workspace');
      toast({
        title: res.deduplicated ? 'Opened existing refresh task' : 'Content Refresh task created',
        description: candidate.targetUrl,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Unable to create refresh task',
        description:
          err instanceof ApiRequestError
            ? err.message
            : err instanceof Error
            ? err.message
            : 'Task creation failed.',
        variant: 'error',
      });
    } finally {
      setCreatingTaskKey(null);
    }
  };

  const handleCreateManualTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualSiteId || !manualTargetUrl.trim()) return;
    setCreatingTaskKey('manual');
    try {
      const res = await apiFetch<{ task: ContentRefreshTask; deduplicated?: boolean }>(
        '/api/content-refresh/tasks',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: manualSiteId,
            targetUrl: manualTargetUrl.trim(),
            title: manualTitle.trim() || undefined,
            primaryKeyword: manualKeyword.trim() || undefined,
            initialContentMarkdown: manualContent.trim() || undefined,
            fetchLiveSnapshot: !manualContent.trim(),
          }),
        }
      );
      onTaskSynced(res.task);
      setSelectedTaskId(res.task.id);
      setActiveTab('workspace');
      setShowManualCreate(false);
      setManualTargetUrl('');
      setManualTitle('');
      setManualKeyword('');
      setManualContent('');
      toast({
        title: res.deduplicated ? 'Opened existing refresh task' : 'Refresh task created',
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'Failed to create task',
        description: err instanceof Error ? err.message : 'Check URL domain ownership and retry.',
        variant: 'error',
      });
    } finally {
      setCreatingTaskKey(null);
    }
  };

  const handleAnalyzeTask = async () => {
    if (!selectedTask) return;
    setAnalyzing(true);
    try {
      const res = await apiFetch<{ task: ContentRefreshTask }>(
        `/api/content-refresh/tasks/${encodeURIComponent(selectedTask.id)}/analyze`,
        {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: selectedTask.revision,
            ...(selectedTask.updateTime ? { expectedUpdateTime: selectedTask.updateTime } : {}),
            additionalInstructions: aiInstructions.trim() || undefined,
          }),
        }
      );
      onTaskSynced(res.task);
      toast({
        title: 'AI Refresh Proposals Generated',
        description: `${res.task.sectionSuggestions.length} section suggestions ready for human review.`,
        variant: 'success',
      });
    } catch (err) {
      toast({
        title: 'AI analysis failed',
        description:
          err instanceof Error
            ? err.message
            : 'Unable to generate refresh analysis. Existing draft was preserved.',
        variant: 'error',
      });
    } finally {
      setAnalyzing(false);
    }
  };

  const handlePatchTask = async (
    payload: Record<string, unknown>,
    successMsg: string,
    targetTask: ContentRefreshTask | null = selectedTask
  ) => {
    if (!targetTask) return null;
    const res = await apiFetch<{ task: ContentRefreshTask }>(
      `/api/content-refresh/tasks/${encodeURIComponent(targetTask.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          ...payload,
          expectedRevision: targetTask.revision,
          ...(targetTask.updateTime ? { expectedUpdateTime: targetTask.updateTime } : {}),
        }),
      }
    );
    onTaskSynced(res.task);
    if (successMsg) {
      toast({ title: successMsg, variant: 'success' });
    }
    return res.task;
  };

  const handleSaveDraft = async () => {
    if (!selectedTask) return;
    setSavingDraft(true);
    try {
      const updated = await handlePatchTask(
        {
          action: 'save_draft',
          primaryKeyword: draftKeyword,
          secondaryKeywords: draftSecondaryKeywords
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          proposedDraft: {
            title: draftTitle,
            seoTitle: draftSeoTitle,
            metaDescription: draftMeta,
            slug: draftSlug,
            contentMarkdown: draftMarkdown,
          },
        },
        selectedTask.humanApproved
          ? 'Draft saved (prior approval invalidated — re-approve when ready)'
          : 'Refresh draft saved'
      );
      if (updated && !updated.humanApproved) {
        setApprovalChecked(false);
      }
    } catch (err) {
      toast({
        title: 'Save failed',
        description: err instanceof Error ? err.message : 'Unable to save draft.',
        variant: 'error',
      });
    } finally {
      setSavingDraft(false);
    }
  };

  const handleSectionDecision = async (
    suggestionId: string,
    decision: ContentRefreshSectionDecision
  ) => {
    if (!selectedTask) return;
    setUpdatingDecisions(true);
    try {
      await handlePatchTask(
        {
          action: 'update_section_decisions',
          sectionDecisions: [{ id: suggestionId, decision }],
          applyAcceptedToDraft: false,
        },
        `Suggestion marked ${decision}`
      );
    } catch (err) {
      toast({
        title: 'Decision update failed',
        description: err instanceof Error ? err.message : 'Try again.',
        variant: 'error',
      });
    } finally {
      setUpdatingDecisions(false);
    }
  };

  const handleApplyAcceptedSections = async () => {
    if (!selectedTask) return;
    setUpdatingDecisions(true);
    try {
      await handlePatchTask(
        {
          action: 'update_section_decisions',
          applyAcceptedToDraft: true,
        },
        'Accepted sections applied to refresh draft'
      );
    } catch (err) {
      toast({
        title: 'Apply failed',
        description: err instanceof Error ? err.message : 'Unable to apply sections.',
        variant: 'error',
      });
    } finally {
      setUpdatingDecisions(false);
    }
  };

  const handleApproveDraft = async () => {
    if (!selectedTask || !approvalChecked) return;
    if (hasUnsavedDraftChanges) {
      toast({
        title: 'Save your draft edits first',
        description: 'Save unsaved changes before recording human approval.',
        variant: 'info',
      });
      return;
    }
    setApproving(true);
    try {
      await handlePatchTask(
        { action: 'approve', confirmApproval: true },
        'Refresh draft approved by human reviewer'
      );
    } catch (err) {
      toast({
        title: 'Approval blocked',
        description: err instanceof Error ? err.message : 'Could not approve draft.',
        variant: 'error',
      });
    } finally {
      setApproving(false);
    }
  };

  const handleCompleteRefresh = async () => {
    if (!selectedTask) return;
    setCompleting(true);
    try {
      await handlePatchTask(
        { action: 'complete' },
        'Content Refresh marked Completed — post-refresh GSC monitoring started'
      );
    } catch (err) {
      toast({
        title: 'Cannot mark completed',
        description: err instanceof Error ? err.message : 'Ensure human approval is active first.',
        variant: 'error',
      });
    } finally {
      setCompleting(false);
    }
  };

  const handleRestoreRevision = async (rev: ContentRefreshRevision) => {
    if (!selectedTask) return;
    setRestoringRevId(rev.id);
    try {
      await handlePatchTask(
        { action: 'restore_revision', revisionId: rev.id },
        `Restored revision #${rev.revisionNumber} (pre-restore backup saved)`
      );
      setShowRevisions(false);
    } catch (err) {
      toast({
        title: 'Restore failed',
        description: err instanceof Error ? err.message : 'Unable to restore revision.',
        variant: 'error',
      });
    } finally {
      setRestoringRevId(null);
    }
  };

  const handleOpenWpPreview = async () => {
    if (!selectedTask) return;
    try {
      const res = await apiFetch<{
        preview: ReturnType<typeof buildRefreshWordPressDraftPreview>;
      }>(`/api/content-refresh/tasks/${encodeURIComponent(selectedTask.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'wordpress_draft_preview' }),
      });
      setWpPreviewData(res.preview);
      setShowWpPreview(true);
    } catch {
      setWpPreviewData(buildRefreshWordPressDraftPreview(selectedTask));
      setShowWpPreview(true);
    }
  };

  const handleComparePostRefresh = async () => {
    if (!selectedTask) return;
    setCheckingPostMetrics(true);
    try {
      const res = await apiFetch<{ task: ContentRefreshTask }>(
        `/api/content-refresh/tasks/${encodeURIComponent(selectedTask.id)}/compare-post-refresh`,
        {
          method: 'POST',
          body: JSON.stringify({ minPostRefreshDays: thresholdDraft.minPostRefreshDays }),
        }
      );
      onTaskSynced(res.task);
      toast({
        title: 'Post-refresh GSC evaluation updated',
        description: res.task.postRefreshMetrics?.comparisonNote || 'Evaluated latest snapshots.',
        variant: 'info',
      });
    } catch (err) {
      toast({
        title: 'Evaluation failed',
        description: err instanceof Error ? err.message : 'Unable to evaluate GSC metrics.',
        variant: 'error',
      });
    } finally {
      setCheckingPostMetrics(false);
    }
  };

  if (websites.length === 0) {
    return (
      <EmptyState
        title="Add a website to start Content Refresh Automation"
        description="Connect a website and sync Search Console, Analytics, Audits, or WordPress catalog data to detect content decay and generate SEO refresh proposals."
        actionLabel="Add Website"
        onAction={onAddWebsitePrompt}
      />
    );
  }

  const taskRevisions = selectedTask ? revisionsByTask[selectedTask.id] || [] : [];
  const acceptedCount = (selectedTask?.sectionSuggestions || []).filter(
    (s) => s.decision === 'accepted'
  ).length;
  const isApprovedCurrentDraft = Boolean(
    selectedTask?.humanApproved &&
      selectedTask?.approvedContentHash &&
      selectedTask.approvedContentHash === currentDraftHash &&
      !hasUnsavedDraftChanges
  );

  return (
    <div className="space-y-6">
      {/* Isolated Firestore Permission-Denied or Persistence Banner */}
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div>
              <div className="font-semibold">
                {permissionDenied
                  ? 'Content Refresh Persistence Unavailable (Firestore Rules Pending)'
                  : 'Content Refresh Load Warning'}
              </div>
              <p className="mt-0.5">{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onRetryLoad}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-200"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {candidatesError && <ErrorBanner message={candidatesError} />}

      {/* Summary KPI Bar */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Decay &amp; Refresh Queue</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
            {stats.totalSignalsCount}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium text-amber-700 dark:text-amber-400">
              {stats.criticalOrHigh} Critical/High
            </span>{' '}
            priority candidates
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Active Refresh Drafts</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
            {stats.activeDrafts}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Planned, in-progress, or awaiting review
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Approved &amp; Completed</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
            {stats.approvedOrCompleted}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Explicitly verified by human reviewer
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-xs font-medium text-slate-500">Avg On-Page SEO Shift</div>
          <div className="mt-1.5 font-mono text-2xl font-semibold tabular-nums">
            {stats.avgBefore !== null && stats.avgAfter !== null
              ? `${stats.avgBefore} → ${stats.avgAfter}`
              : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {stats.avgBefore !== null
              ? 'Deterministic draft scoring across active tasks'
              : 'Generate or edit a refresh draft to score'}
          </div>
        </div>
      </div>

      {/* Global Telemetry & Limitations Notices */}
      {(globalNotices.length > 0 || unavailableModules.length > 0) && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 space-y-1 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
          <div className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-100">
            <Info className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>Telemetry Coverage &amp; Limitations</span>
          </div>
          {unavailableModules.length > 0 && (
            <p className="text-amber-700 dark:text-amber-300">
              Unavailable persistence modules (permission pending): {unavailableModules.join(', ')}.
            </p>
          )}
          {globalNotices.map((notice, idx) => (
            <p key={idx}>• {notice}</p>
          ))}
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('queue')}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
              activeTab === 'queue'
                ? 'bg-indigo-600 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            Decay Queue &amp; Tasks ({queueRows.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('workspace')}
            disabled={!selectedTask}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
              activeTab === 'workspace'
                ? 'bg-indigo-600 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            Refresh Workspace{selectedTask ? `: ${selectedTask.title.slice(0, 28)}` : ''}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowThresholds((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-slate-800"
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span>Decay Thresholds</span>
          </button>
          <button
            type="button"
            onClick={() => setShowManualCreate((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add Target URL</span>
          </button>
          <button
            type="button"
            disabled={candidatesLoading}
            onClick={() => void onFetchCandidates(selectedWebsiteId, thresholdDraft)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {candidatesLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>Rescan Decay Signals</span>
          </button>
        </div>
      </div>

      {/* Configurable Thresholds Panel */}
      {showThresholds && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-sm font-semibold">
                Deterministic Decay Detection Thresholds
              </h3>
              <p className="text-xs text-slate-500">
                Customize sensitivity for click drops, impression drops, ranking declines, CTR gaps, stale age, and post-refresh wait window.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setThresholdDraft(DEFAULT_CONTENT_DECAY_THRESHOLDS);
                  void onFetchCandidates(selectedWebsiteId, DEFAULT_CONTENT_DECAY_THRESHOLDS);
                }}
                className="text-xs font-medium text-slate-600 hover:underline dark:text-slate-400"
              >
                Reset Defaults
              </button>
              <button
                type="button"
                onClick={() => {
                  const normalized = normalizeContentDecayThresholds(thresholdDraft);
                  setThresholdDraft(normalized);
                  void onFetchCandidates(selectedWebsiteId, normalized);
                }}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                Apply &amp; Rescan
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7 text-xs">
            <label className="space-y-1">
              <span className="text-slate-500">Min Prior Clicks</span>
              <input
                type="number"
                value={thresholdDraft.minPrevClicksForDrop}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, minPrevClicksForDrop: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">Click Drop %</span>
              <input
                type="number"
                value={thresholdDraft.clickDropPct}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, clickDropPct: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">Pos Drop Δ</span>
              <input
                type="number"
                step="0.5"
                value={thresholdDraft.positionDropDelta}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, positionDropDelta: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">CTR Gap Min Impr</span>
              <input
                type="number"
                value={thresholdDraft.minImpressionsForCtrGap}
                onChange={(e) =>
                  setThresholdDraft((d) => ({
                    ...d,
                    minImpressionsForCtrGap: Number(e.target.value),
                  }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">CTR Gap Max %</span>
              <input
                type="number"
                step="0.1"
                value={thresholdDraft.maxCtrPctForGap}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, maxCtrPctForGap: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">Stale Age (Days)</span>
              <input
                type="number"
                value={thresholdDraft.staleAgeDays}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, staleAgeDays: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">Post-Refresh Wait (d)</span>
              <input
                type="number"
                value={thresholdDraft.minPostRefreshDays}
                onChange={(e) =>
                  setThresholdDraft((d) => ({ ...d, minPostRefreshDays: Number(e.target.value) }))
                }
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
              />
            </label>
          </div>
        </div>
      )}

      {/* Manual Task Creation Form */}
      {showManualCreate && (
        <form
          onSubmit={handleCreateManualTask}
          className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-5 space-y-4 dark:border-indigo-900/60 dark:bg-indigo-950/20"
        >
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold">
              Create Content Refresh Task for Owned Page
            </h3>
            <button
              type="button"
              onClick={() => setShowManualCreate(false)}
              className="rounded p-1 text-slate-500 hover:bg-slate-200/60 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
            <label className="space-y-1">
              <span className="font-medium">Website</span>
              <select
                value={manualSiteId}
                onChange={(e) => setManualSiteId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              >
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.domain})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-medium">Target Page URL *</span>
              <input
                type="url"
                required
                value={manualTargetUrl}
                onChange={(e) => setManualTargetUrl(e.target.value)}
                placeholder="https://example.com/blog/target-post"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium">Primary Target Keyword</span>
              <input
                type="text"
                value={manualKeyword}
                onChange={(e) => setManualKeyword(e.target.value)}
                placeholder="e.g. technical seo checklist"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
            <label className="space-y-1">
              <span className="font-medium">Page Title (optional)</span>
              <input
                type="text"
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="Auto-filled from workspace audit/WP or live snapshot if omitted"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium">Existing Content Paste (optional)</span>
              <input
                type="text"
                value={manualContent}
                onChange={(e) => setManualContent(e.target.value)}
                placeholder="Leave blank to import from saved Article/WordPress/Live HTML"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowManualCreate(false)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium dark:border-slate-700 dark:bg-slate-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingTaskKey === 'manual'}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {creatingTaskKey === 'manual' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Create &amp; Capture Baseline</span>
            </button>
          </div>
        </form>
      )}

      {/* TAB 1: DECAY QUEUE & TASKS */}
      {activeTab === 'queue' && (
        <div className="space-y-4">
          {/* Filters */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter URL, title, keyword..."
                  className="w-56 rounded-lg border border-slate-300 bg-white pl-8 pr-3 py-1.5 text-xs outline-none focus:border-indigo-600 dark:border-slate-700 dark:bg-slate-800"
                />
              </div>

              <select
                aria-label="Filter priority"
                value={priorityFilter}
                onChange={(e) =>
                  setPriorityFilter(e.target.value as 'all' | ContentRefreshPriorityTier)
                }
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="all">All Priorities</option>
                <option value="Critical">Critical</option>
                <option value="High">High</option>
                <option value="Medium">Medium</option>
                <option value="Low">Low</option>
              </select>

              <select
                aria-label="Filter signal"
                value={signalFilter}
                onChange={(e) =>
                  setSignalFilter(e.target.value as 'all' | ContentRefreshDecaySignalType)
                }
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="all">All Decay Signals</option>
                <option value="click_drop">Click Drop</option>
                <option value="impression_drop">Impression Drop</option>
                <option value="position_drop">Ranking Drop</option>
                <option value="low_ctr_high_impressions">Low CTR / High Impressions</option>
                <option value="former_winner_decline">Former Top Winner Decline</option>
                <option value="ga4_low_conversion_traffic">GA4 Traffic / Low Conversion</option>
                <option value="stale_content">Stale Content Age</option>
                <option value="keyword_gap_opportunity">Keyword Gap / Declining Rank</option>
                <option value="audit_or_thin_content">Thin / Low-Score Page</option>
              </select>

              <select
                aria-label="Filter status"
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | 'unstarted' | ContentRefreshStatus)
                }
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="all">All Statuses</option>
                <option value="unstarted">Detected (Not Started)</option>
                <option value="planned">Planned</option>
                <option value="in_progress">In Progress</option>
                <option value="ready_for_review">Ready for Review</option>
                <option value="approved">Approved</option>
                <option value="completed">Completed</option>
                <option value="dismissed">Dismissed</option>
              </select>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <Filter className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Sort refresh queue"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortMode)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                <option value="priority">Sort: Priority Score</option>
                <option value="clicks_lost">Sort: Largest Click Drop</option>
                <option value="impressions">Sort: Impressions</option>
                <option value="updated">Sort: Recently Updated</option>
              </select>
            </div>
          </div>

          {loading && tasks.length === 0 && candidates.length === 0 ? (
            <div className="space-y-3">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-28 animate-pulse rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
                />
              ))}
            </div>
          ) : queueRows.length === 0 ? (
            <EmptyState
              title="No content decay candidates or refresh tasks match current filters"
              description="Sync Google Search Console historical performance, GA4 landing pages, or Site Crawls — or click Add Target URL above to start refreshing a specific page."
              actionLabel="Add Target URL"
              onAction={() => setShowManualCreate(true)}
            />
          ) : (
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
              {queueRows.map((row) => {
                const isTask = row.kind === 'task';
                const title = isTask ? row.task.title : row.candidate.title;
                const url = isTask ? row.task.targetUrl : row.candidate.targetUrl;
                const domain = isTask ? row.task.websiteDomain : row.candidate.websiteDomain;
                const primaryKw = isTask ? row.task.primaryKeyword : row.candidate.primaryKeyword;
                const priority = isTask ? row.task.priority : row.candidate.priority;
                const signals = isTask ? row.task.signals : row.candidate.signals;
                const limitations = isTask ? row.task.limitations : row.candidate.limitations;
                const dataQuality = isTask ? row.task.dataQuality : row.candidate.dataQuality;
                const cand = row.candidate;

                return (
                  <div
                    key={isTask ? row.task.id : row.candidate.candidateKey}
                    className="p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className={`font-semibold ${getTierTextColor(priority.priorityTier)}`}>
                            {priority.priorityTier} ({priority.totalScore}/100)
                          </span>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                            ·
                          </span>
                          <span className="text-slate-500">Effort: {priority.effortLevel}</span>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                            ·
                          </span>
                          {isTask ? (
                            <StatusText
                              label={CONTENT_REFRESH_STATUS_META[row.task.status].label}
                              tone={CONTENT_REFRESH_STATUS_META[row.task.status].tone}
                            />
                          ) : (
                            <StatusText label="Detected Opportunity" tone="warning" />
                          )}
                          {isTask && row.task.humanApproved && (
                            <>
                              <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                                ·
                              </span>
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                Human Approved
                              </span>
                            </>
                          )}
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                            ·
                          </span>
                          <span className="font-mono text-slate-500">{domain}</span>
                        </div>

                        <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {title}
                        </h3>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                          <span className="truncate font-mono">{url}</span>
                          {primaryKw && (
                            <span>
                              Keyword: <strong className="text-slate-700 dark:text-slate-200">{primaryKw}</strong>
                            </span>
                          )}
                          {isTask && row.task.proposedRefresh && (
                            <span className="font-mono tabular-nums text-indigo-700 dark:text-indigo-300">
                              On-Page SEO: {row.task.beforeSeoScore} → {row.task.afterSeoScore}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {isTask ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedTaskId(row.task.id);
                                setActiveTab('workspace');
                              }}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                            >
                              <span>Open Workspace</span>
                              <ArrowRight className="h-3.5 w-3.5" />
                            </button>
                            {row.task.status !== 'dismissed' ? (
                              <button
                                type="button"
                                onClick={() =>
                                  void handlePatchTask(
                                    { action: 'dismiss' },
                                    'Task dismissed from active queue',
                                    row.task
                                  )
                                }
                                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
                              >
                                Dismiss
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  void handlePatchTask(
                                    { action: 'reopen' },
                                    'Task reopened',
                                    row.task
                                  )
                                }
                                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                              >
                                Reopen
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={creatingTaskKey === row.candidate.candidateKey}
                            onClick={() => void handleCreateTaskFromCandidate(row.candidate)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                          >
                            {creatingTaskKey === row.candidate.candidateKey ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5" />
                            )}
                            <span>Start Refresh Task</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Verified Signals & Metrics */}
                    {signals.length > 0 && (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {signals.slice(0, 3).map((sig, idx) => (
                          <div
                            key={`${sig.type}:${idx}`}
                            className="rounded-lg border border-slate-200 bg-slate-50/80 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-800/40"
                          >
                            <div className="flex items-center justify-between gap-2 font-medium text-slate-800 dark:text-slate-200">
                              <span className="truncate">{sig.label}</span>
                              <span className="font-mono text-[11px] text-slate-500">
                                {sig.severity}
                              </span>
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-600 dark:text-slate-400">
                              {sig.metricObserved} ({sig.comparisonPeriod})
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Telemetry Snapshot Strip + Limitations */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                        {cand && (
                          <>
                            <span>
                              GSC Clicks: {cand.currentClicks !== null ? cand.currentClicks : '—'}
                              {cand.clickDeltaPct !== null
                                ? ` (${cand.clickDeltaPct > 0 ? '+' : ''}${cand.clickDeltaPct}%)`
                                : ''}
                            </span>
                            <span>
                              Impr:{' '}
                              {cand.currentImpressions !== null
                                ? cand.currentImpressions.toLocaleString()
                                : '—'}
                            </span>
                            <span>
                              Pos: {cand.currentPosition ? `#${cand.currentPosition.toFixed(1)}` : '—'}
                            </span>
                            {cand.ga4Sessions !== null && (
                              <span>
                                GA4: {cand.ga4Sessions} sess / {cand.ga4Conversions ?? 0} conv
                              </span>
                            )}
                          </>
                        )}
                        <span>Data Quality: {dataQuality}</span>
                      </div>
                      {limitations.length > 0 && (
                        <span className="text-amber-700 dark:text-amber-300">
                          Note: {limitations[0]}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: REFRESH WORKSPACE */}
      {activeTab === 'workspace' && selectedTask && (
        <div className="space-y-5">
          {/* Workspace Header + Handoffs */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <button
                  type="button"
                  onClick={() => setActiveTab('queue')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Back to Refresh Queue</span>
                </button>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="font-display text-lg font-bold text-slate-900 dark:text-slate-100">
                    {selectedTask.title}
                  </h2>
                  <StatusText
                    label={CONTENT_REFRESH_STATUS_META[selectedTask.status].label}
                    tone={CONTENT_REFRESH_STATUS_META[selectedTask.status].tone}
                  />
                  {isApprovedCurrentDraft && (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>Human Approved</span>
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-mono break-all">{selectedTask.targetUrl}</span>
                  <span>·</span>
                  <span>
                    Baseline captured {selectedTask.originalSnapshot.capturedAt.slice(0, 10)} (
                    {selectedTask.originalSnapshot.sourceType})
                  </span>
                  <span>·</span>
                  <span className="font-mono">Rev #{selectedTask.revision}</span>
                </div>
              </div>

              {/* Action Controls */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowRevisions((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  <History className="h-3.5 w-3.5" />
                  <span>Revisions ({taskRevisions.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'content-calendar',
                      label: 'SEO Content Calendar',
                      description: 'Schedule this content refresh milestone on the editorial calendar.',
                      websiteId: selectedTask.websiteId,
                      targetUrl: selectedTask.targetUrl,
                      keyword: selectedTask.primaryKeyword,
                      title: `Refresh: ${selectedTask.title}`,
                    })
                  }
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Send to Calendar
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'article-writer',
                      label: 'AI Article Writer',
                      description: 'Open this refreshed topic in AI Article Writer for deep drafting.',
                      websiteId: selectedTask.websiteId,
                      targetUrl: selectedTask.targetUrl,
                      keyword: selectedTask.primaryKeyword,
                      title: selectedTask.title,
                    })
                  }
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Open in Writer
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'on-page-seo',
                      label: 'On-Page SEO',
                      description: 'Inspect WordPress metadata or on-page entity fields in On-Page SEO.',
                      websiteId: selectedTask.websiteId,
                      targetUrl: selectedTask.targetUrl,
                      keyword: selectedTask.primaryKeyword,
                    })
                  }
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  On-Page SEO
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'website-audit',
                      label: 'Website Audit',
                      description: 'Run or inspect a technical audit for this URL.',
                      websiteId: selectedTask.websiteId,
                      targetUrl: selectedTask.targetUrl,
                    })
                  }
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Audit URL
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingHandoff({
                      targetModule: 'internal-linking',
                      label: 'Internal Linking Automation',
                      description: 'Inspect inbound/outbound links and review internal link placements for this URL.',
                      websiteId: selectedTask.websiteId,
                      targetUrl: selectedTask.targetUrl,
                      keyword: selectedTask.primaryKeyword,
                    })
                  }
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Internal Links
                </button>
              </div>
            </div>

            {/* Confirmation-gated Cross-Module Handoff Banner */}
            {pendingHandoff && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs dark:border-indigo-900/60 dark:bg-indigo-950/30">
                <div>
                  <div className="font-semibold text-indigo-950 dark:text-indigo-200">
                    Confirm Handoff to {pendingHandoff.label}
                  </div>
                  <p className="text-indigo-800 dark:text-indigo-300">
                    {pendingHandoff.description}
                    {pendingHandoff.targetUrl ? ` · Target: ${pendingHandoff.targetUrl}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPendingHandoff(null)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const h = pendingHandoff;
                      setPendingHandoff(null);
                      onHandoffToModule({
                        targetModule: h.targetModule,
                        websiteId: h.websiteId,
                        targetUrl: h.targetUrl,
                        keyword: h.keyword,
                        title: h.title,
                        task: selectedTask,
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700"
                  >
                    <span>Confirm &amp; Open</span>
                    <ExternalLink className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}

            {/* Deterministic Priority & Signals Breakdown */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 border-t border-slate-200 pt-4 dark:border-slate-800">
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    Deterministic Priority Score: {selectedTask.priority.totalScore}/100 (
                    {selectedTask.priority.priorityTier})
                  </span>
                  <span className="font-mono text-slate-500">
                    Effort: {selectedTask.priority.effortLevel}
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-2 text-center font-mono text-[11px]">
                  <div className="rounded border border-slate-200 p-1.5 dark:border-slate-800">
                    <div className="text-slate-500">Decay</div>
                    <div className="font-semibold">{selectedTask.priority.trafficDeclineScore}/35</div>
                  </div>
                  <div className="rounded border border-slate-200 p-1.5 dark:border-slate-800">
                    <div className="text-slate-500">Upside</div>
                    <div className="font-semibold">{selectedTask.priority.impressionUpsideScore}/20</div>
                  </div>
                  <div className="rounded border border-slate-200 p-1.5 dark:border-slate-800">
                    <div className="text-slate-500">Traffic</div>
                    <div className="font-semibold">{selectedTask.priority.pageImportanceScore}/20</div>
                  </div>
                  <div className="rounded border border-slate-200 p-1.5 dark:border-slate-800">
                    <div className="text-slate-500">Quality</div>
                    <div className="font-semibold">{selectedTask.priority.contentQualityScore}/15</div>
                  </div>
                  <div className="rounded border border-slate-200 p-1.5 dark:border-slate-800">
                    <div className="text-slate-500">Age</div>
                    <div className="font-semibold">{selectedTask.priority.freshnessRiskScore}/10</div>
                  </div>
                </div>
                <p className="text-slate-500">{selectedTask.priority.rationale}</p>
              </div>

              <div className="space-y-2 text-xs">
                <div className="font-semibold text-slate-800 dark:text-slate-200">
                  AI Refresh Proposal Generator
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={aiInstructions}
                    onChange={(e) => setAiInstructions(e.target.value)}
                    placeholder="Optional editorial focus (e.g. expand FAQ, sharpen intro for search intent)"
                    className="flex-1 min-w-[220px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                  <button
                    type="button"
                    disabled={analyzing}
                    onClick={() => void handleAnalyzeTask()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                  >
                    {analyzing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {selectedTask.proposedRefresh
                        ? 'Regenerate AI Proposals'
                        : 'Generate AI Refresh Proposals'}
                    </span>
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  AI proposals never overwrite your immutable original snapshot and never auto-approve changes.
                </p>
              </div>
            </div>
          </div>

          {/* Revision History Drawer */}
          {showRevisions && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold">
                  Revision History &amp; Audit Trail
                </h3>
                <button
                  type="button"
                  onClick={() => setShowRevisions(false)}
                  className="text-xs text-slate-500 hover:underline"
                >
                  Close
                </button>
              </div>
              {taskRevisions.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No revision snapshots loaded yet (initial baseline is preserved inside this task).
                </p>
              ) : (
                <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  {taskRevisions.map((rev) => (
                    <div
                      key={rev.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                    >
                      <div className="space-y-0.5">
                        <div className="font-medium">
                          Revision #{rev.revisionNumber} · {rev.changeType} (SEO {rev.seoScore}/100,{' '}
                          {rev.wordCount} words)
                        </div>
                        <div className="text-slate-500">{rev.changeSummary}</div>
                      </div>
                      <button
                        type="button"
                        disabled={restoringRevId === rev.id}
                        onClick={() => void handleRestoreRevision(rev)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-2.5 py-1 font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Restore</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {selectedTask.auditTrail.length > 0 && (
                <div className="pt-2 space-y-1 text-[11px] text-slate-500">
                  <div className="font-semibold text-slate-700 dark:text-slate-300">Audit Trail</div>
                  {selectedTask.auditTrail
                    .slice()
                    .reverse()
                    .slice(0, 6)
                    .map((entry) => (
                      <div key={entry.id}>
                        <span className="font-mono">{entry.createdAt.slice(0, 16).replace('T', ' ')}</span>{' '}
                        · <strong>{entry.action}</strong>: {entry.summary}
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {/* Section-by-Section AI Suggestions */}
          {selectedTask.sectionSuggestions.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-sm font-semibold">
                    Section-by-Section AI Refresh Recommendations ({selectedTask.sectionSuggestions.length})
                  </h3>
                  <p className="text-xs text-slate-500">
                    Accept or reject individual suggestions, then apply accepted changes into your editable refresh draft.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={updatingDecisions || acceptedCount === 0}
                  onClick={() => void handleApplyAcceptedSections()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {updatingDecisions && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Apply Accepted ({acceptedCount}) to Draft</span>
                </button>
              </div>

              <div className="space-y-3">
                {selectedTask.sectionSuggestions.map((sec) => (
                  <div
                    key={sec.id}
                    className="rounded-lg border border-slate-200 p-4 space-y-2.5 dark:border-slate-800"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {sec.sectionTitle}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500">
                            {sec.changeCategory}
                          </span>
                          <StatusText
                            label={sec.decision}
                            tone={
                              sec.decision === 'accepted'
                                ? 'success'
                                : sec.decision === 'rejected'
                                ? 'danger'
                                : 'info'
                            }
                          />
                        </div>
                        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                          {sec.reason}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={updatingDecisions}
                          onClick={() => void handleSectionDecision(sec.id, 'accepted')}
                          className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium ${
                            sec.decision === 'accepted'
                              ? 'border-emerald-600 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                              : 'border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                          }`}
                        >
                          <Check className="h-3 w-3" />
                          <span>Accept</span>
                        </button>
                        <button
                          type="button"
                          disabled={updatingDecisions}
                          onClick={() => void handleSectionDecision(sec.id, 'rejected')}
                          className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium ${
                            sec.decision === 'rejected'
                              ? 'border-red-600 bg-red-50 text-red-700 dark:border-red-700 dark:bg-red-950/40 dark:text-red-300'
                              : 'border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                          }`}
                        >
                          <X className="h-3 w-3" />
                          <span>Reject</span>
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
                      <div className="rounded border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/40">
                        <div className="text-[11px] font-semibold text-slate-500 mb-1">
                          Original Snippet
                        </div>
                        <pre className="whitespace-pre-wrap font-sans text-slate-700 dark:text-slate-300">
                          {sec.originalSnippet || '(New section addition)'}
                        </pre>
                      </div>
                      <div className="rounded border border-indigo-200/70 bg-indigo-50/30 p-2.5 dark:border-indigo-900/60 dark:bg-indigo-950/20">
                        <div className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 mb-1">
                          Proposed AI Update
                        </div>
                        <pre className="whitespace-pre-wrap font-sans text-slate-800 dark:text-slate-200">
                          {sec.proposedContent}
                        </pre>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Side-by-Side Comparison & Editable Proposed Draft */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-sm font-semibold">
                  Original Baseline vs Refreshed Draft Editor
                </h3>
                <div className="mt-0.5 flex flex-wrap items-center gap-3 text-xs text-slate-500 font-mono tabular-nums">
                  <span>Baseline SEO: {selectedTask.beforeSeoScore}/100</span>
                  <span>→</span>
                  <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                    Draft SEO: {liveScorePreview?.analysis.overallScore ?? selectedTask.afterSeoScore}/100
                  </span>
                  <span>
                    ({selectedTask.originalSnapshot.wordCount} → {liveScorePreview?.wordCount ?? 0} words)
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                  <button
                    type="button"
                    onClick={() => setCompareMode('side-by-side')}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                      compareMode === 'side-by-side'
                        ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                        : 'text-slate-600 dark:text-slate-300'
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
                        ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    <GitCompare className="h-3.5 w-3.5" />
                    <span>Line Diff</span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={savingDraft}
                  onClick={() => void handleSaveDraft()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {savingDraft && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Save Draft</span>
                </button>
              </div>
            </div>

            {selectedTask.humanApproved && hasUnsavedDraftChanges && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                Warning: Saving edits to this draft will automatically invalidate the current human approval and require re-approval before completion.
              </div>
            )}

            {compareMode === 'diff' && diffPreview ? (
              <div className="space-y-2">
                <div className="flex items-center gap-4 text-xs font-mono">
                  <span className="text-emerald-700 dark:text-emerald-400">
                    +{diffPreview.addedCount} added
                  </span>
                  <span className="text-red-700 dark:text-red-400">
                    -{diffPreview.removedCount} removed
                  </span>
                  <span className="text-slate-500">{diffPreview.unchangedCount} unchanged</span>
                </div>
                <div className="max-h-96 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs dark:border-slate-800 dark:bg-slate-950">
                  {diffPreview.lines.map((line, idx) => (
                    <div
                      key={idx}
                      className={
                        line.type === 'added'
                          ? 'bg-emerald-100/70 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200'
                          : line.type === 'removed'
                          ? 'bg-red-100/70 text-red-900 dark:bg-red-950/50 dark:text-red-200'
                          : 'text-slate-600 dark:text-slate-400'
                      }
                    >
                      <span className="inline-block w-5 select-none">
                        {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                      </span>
                      <span>{line.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Immutable Original Snapshot */}
                <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 space-y-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-800">
                    <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Original Baseline (Immutable)
                    </span>
                    <span className="font-mono text-[11px] text-slate-500">
                      SEO {selectedTask.beforeSeoScore}/100 · {selectedTask.originalSnapshot.wordCount}w
                    </span>
                  </div>
                  <div className="space-y-1.5 text-xs">
                    <div>
                      <span className="text-slate-500">Title:</span>{' '}
                      <span className="font-medium">{selectedTask.originalSnapshot.title}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">SEO Title:</span>{' '}
                      <span>{selectedTask.originalSnapshot.seoTitle || '—'}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Meta Description:</span>{' '}
                      <span>{selectedTask.originalSnapshot.metaDescription || '—'}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Slug:</span>{' '}
                      <span className="font-mono">{selectedTask.originalSnapshot.slug}</span>
                    </div>
                  </div>
                  <div className="max-h-80 overflow-y-auto rounded border border-slate-200 bg-white p-3 text-xs whitespace-pre-wrap dark:border-slate-800 dark:bg-slate-900">
                    {selectedTask.originalSnapshot.contentMarkdown ||
                      '(No body content was captured in workspace metadata for this URL; edit the proposed draft on the right.)'}
                  </div>
                </div>

                {/* Editable Proposed Draft */}
                <div className="rounded-lg border border-indigo-200 bg-white p-4 space-y-3 dark:border-indigo-900/60 dark:bg-slate-900">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-800">
                    <span className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                      Proposed Refresh Draft (Editable)
                    </span>
                    <span className="font-mono text-[11px] text-indigo-700 dark:text-indigo-300">
                      Live SEO {liveScorePreview?.analysis.overallScore ?? selectedTask.afterSeoScore}/100
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 text-xs">
                    <label className="space-y-1">
                      <span className="text-slate-500">Page H1 / Title</span>
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-slate-500">SEO Title ({draftSeoTitle.length}/60)</span>
                        <input
                          type="text"
                          value={draftSeoTitle}
                          onChange={(e) => setDraftSeoTitle(e.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-slate-500">Primary Keyword</span>
                        <input
                          type="text"
                          value={draftKeyword}
                          onChange={(e) => setDraftKeyword(e.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                        />
                      </label>
                    </div>
                    <label className="space-y-1">
                      <span className="text-slate-500">
                        Meta Description ({draftMeta.length}/160)
                      </span>
                      <input
                        type="text"
                        value={draftMeta}
                        onChange={(e) => setDraftMeta(e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-slate-500">URL Slug</span>
                        <input
                          type="text"
                          value={draftSlug}
                          onChange={(e) => setDraftSlug(e.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-800"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-slate-500">Secondary Keywords</span>
                        <input
                          type="text"
                          value={draftSecondaryKeywords}
                          onChange={(e) => setDraftSecondaryKeywords(e.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
                        />
                      </label>
                    </div>
                    <label className="space-y-1">
                      <span className="text-slate-500">Content Markdown</span>
                      <textarea
                        rows={10}
                        value={draftMarkdown}
                        onChange={(e) => setDraftMarkdown(e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Human Approval Gate, Export & Post-Refresh Performance Monitoring */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Approval Gate & Export */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold">
                  Human Approval Gate &amp; Export
                </h3>
                <span className="font-mono text-[11px] text-slate-500">
                  Live WP push disabled
                </span>
              </div>

              <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/40">
                <input
                  type="checkbox"
                  checked={approvalChecked}
                  onChange={(e) => setApprovalChecked(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I have reviewed the side-by-side comparison, verified claims and links against workspace records, and approve this content refresh for manual publishing/export.
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!approvalChecked || approving || hasUnsavedDraftChanges}
                  onClick={() => void handleApproveDraft()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {approving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3.5 w-3.5" />
                  )}
                  <span>Approve Refresh Draft</span>
                </button>

                <button
                  type="button"
                  disabled={!isApprovedCurrentDraft || completing || selectedTask.status === 'completed'}
                  onClick={() => void handleCompleteRefresh()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-600 px-3.5 py-2 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-500 dark:text-indigo-300 dark:hover:bg-indigo-950/30"
                >
                  {completing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {selectedTask.status === 'completed'
                      ? 'Completed'
                      : 'Mark Completed & Monitor'}
                  </span>
                </button>
              </div>

              <div className="border-t border-slate-200 pt-3 space-y-2 dark:border-slate-800">
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Export Approved Package (wpLivePublishingEnabled = false)
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        `${selectedTask.proposedRefresh?.slug || 'refresh'}.md`,
                        exportRefreshTaskMarkdown(selectedTask),
                        'text/markdown;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    <span>Markdown</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        `${selectedTask.proposedRefresh?.slug || 'refresh'}-fragment.html`,
                        exportRefreshTaskCleanHtml(selectedTask),
                        'text/html;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    <FileCode className="h-3.5 w-3.5" />
                    <span>Clean HTML</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        `${selectedTask.proposedRefresh?.slug || 'refresh'}-full.html`,
                        exportRefreshTaskFullHtml(selectedTask),
                        'text/html;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Full HTML</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenWpPreview()}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-300"
                  >
                    <span>WordPress Draft Preview</span>
                  </button>
                </div>

                {showWpPreview && wpPreviewData && (
                  <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs space-y-1.5 dark:border-slate-800 dark:bg-slate-950">
                    <div className="flex items-center justify-between font-semibold">
                      <span>WordPress Draft Package Preview</span>
                      <span className="text-amber-700 dark:text-amber-300">
                        Live WordPress publishing disabled
                      </span>
                    </div>
                    <div>
                      <strong>Target:</strong> {wpPreviewData.targetUrl}
                    </div>
                    <div>
                      <strong>SEO Title:</strong> {wpPreviewData.seoTitle}
                    </div>
                    <div>
                      <strong>Slug:</strong> <span className="font-mono">{wpPreviewData.slug}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Post-Refresh GSC Performance Tracking */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-semibold">
                    Post-Refresh Search Console Monitoring
                  </h3>
                  <p className="text-xs text-slate-500">
                    Compares verified baseline GSC snapshot against newer post-completion snapshots.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={checkingPostMetrics}
                  onClick={() => void handleComparePostRefresh()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  {checkingPostMetrics ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>Evaluate Post-Refresh</span>
                </button>
              </div>

              {selectedTask.postRefreshMetrics ? (
                <div className="space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <StatusText
                      label={selectedTask.postRefreshMetrics.status.replace(/_/g, ' ')}
                      tone={
                        selectedTask.postRefreshMetrics.status === 'measured'
                          ? 'success'
                          : 'info'
                      }
                    />
                    {selectedTask.postRefreshMetrics.daysSinceCompletion !== null && (
                      <span className="font-mono text-slate-500">
                        {selectedTask.postRefreshMetrics.daysSinceCompletion} day(s) since completion
                      </span>
                    )}
                  </div>

                  <p className="text-slate-700 dark:text-slate-300">
                    {selectedTask.postRefreshMetrics.comparisonNote}
                  </p>

                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 font-mono tabular-nums">
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-[11px] text-slate-500">Clicks</div>
                      <div className="font-semibold">
                        {selectedTask.postRefreshMetrics.baselineClicks ?? '—'} →{' '}
                        {selectedTask.postRefreshMetrics.postClicks ?? '—'}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-[11px] text-slate-500">Impressions</div>
                      <div className="font-semibold">
                        {selectedTask.postRefreshMetrics.baselineImpressions ?? '—'} →{' '}
                        {selectedTask.postRefreshMetrics.postImpressions ?? '—'}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-[11px] text-slate-500">CTR</div>
                      <div className="font-semibold">
                        {selectedTask.postRefreshMetrics.baselineCtr !== null
                          ? `${selectedTask.postRefreshMetrics.baselineCtr.toFixed(2)}%`
                          : '—'}{' '}
                        →{' '}
                        {selectedTask.postRefreshMetrics.postCtr !== null
                          ? `${selectedTask.postRefreshMetrics.postCtr.toFixed(2)}%`
                          : '—'}
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-2.5 dark:border-slate-800">
                      <div className="text-[11px] text-slate-500">Avg Pos</div>
                      <div className="font-semibold">
                        {selectedTask.postRefreshMetrics.baselinePosition !== null
                          ? `#${selectedTask.postRefreshMetrics.baselinePosition.toFixed(1)}`
                          : '—'}{' '}
                        →{' '}
                        {selectedTask.postRefreshMetrics.postPosition !== null
                          ? `#${selectedTask.postRefreshMetrics.postPosition.toFixed(1)}`
                          : '—'}
                      </div>
                    </div>
                  </div>

                  <ul className="space-y-0.5 text-[11px] text-slate-500">
                    {selectedTask.postRefreshMetrics.limitations.map((lim, i) => (
                      <li key={i}>• {lim}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-xs text-slate-500">
                  Post-refresh telemetry window starts once this task is approved and marked Completed.
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  Download,
  Edit2,
  Globe,
  Info,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { CopilotActionPlanPanel } from '../components/copilot/CopilotActionPlanPanel';
import { SafeMarkdown } from '../components/copilot/SafeMarkdown';
import { useToast } from '../context/ToastContext';
import { apiFetch } from '../lib/apiClient';
import {
  COPILOT_MODULE_LABELS,
  COPILOT_QUICK_PROMPTS,
  COPILOT_VERIFICATION_META,
  buildCopilotTranscriptMarkdown,
} from '../lib/copilot';
import type {
  CopilotActionPlanItem,
  CopilotConversation,
  CopilotMessage,
  CopilotModuleAction,
  CopilotPlanPeriod,
  CopilotWebsiteContextOverview,
  Website,
} from '../types';

export interface AiCopilotViewProps {
  websites: Website[];
  conversations: CopilotConversation[];
  messagesByConversation: Record<string, CopilotMessage[]>;
  selectedWebsiteId: string;
  onSelectWebsite: (websiteId: string) => void;
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  onRetryLoad: () => void;
  onConversationSynced: (conversation: CopilotConversation) => void;
  onConversationRemoved: (conversationId: string) => void;
  onSetConversationMessages: (conversationId: string, messages: CopilotMessage[]) => void;
  onMessageSynced: (message: CopilotMessage) => void;
  onLaunchModuleAction: (action: CopilotModuleAction, activeWebsiteId: string) => void;
  onAddWebsitePrompt: () => void;
}

const PLAN_PERIOD_OPTIONS: Array<{ value: CopilotPlanPeriod; label: string }> = [
  { value: '7d', label: '7-Day Sprint' },
  { value: '30d', label: '30-Day Plan' },
  { value: '90d', label: '90-Day Roadmap' },
];

export function AiCopilotView({
  websites,
  conversations,
  messagesByConversation,
  selectedWebsiteId,
  onSelectWebsite,
  loading,
  error,
  permissionDenied,
  onRetryLoad,
  onConversationSynced,
  onConversationRemoved,
  onSetConversationMessages,
  onMessageSynced,
  onLaunchModuleAction,
  onAddWebsitePrompt,
}: AiCopilotViewProps) {
  const { toast } = useToast();

  const [activeConversationId, setActiveConversationId] = useState<string>('');
  const [threadSearch, setThreadSearch] = useState('');
  const [promptInput, setPromptInput] = useState('');
  const [planPeriod, setPlanPeriod] = useState<CopilotPlanPeriod>('30d');
  const [contextOverview, setContextOverview] = useState<CopilotWebsiteContextOverview | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [lastFailedAttempt, setLastFailedAttempt] = useState<{
    prompt: string;
    planPeriod: CopilotPlanPeriod;
    idempotencyKey: string;
  } | null>(null);

  const [loadingThreadMsgs, setLoadingThreadMsgs] = useState(false);
  const [savingPlanMsgId, setSavingPlanMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const [renamingConvId, setRenamingConvId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteConv, setConfirmDeleteConv] = useState<CopilotConversation | null>(null);
  const [deletingConv, setDeletingConv] = useState(false);
  const [pendingActionConfirm, setPendingActionConfirm] = useState<CopilotModuleAction | null>(null);
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false);

  const activeAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeAbortRef.current?.abort();
    };
  }, []);

  const scopedConversations = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    return conversations.filter((conv) => {
      if (q) {
        const hay = `${conv.title} ${conv.websiteName} ${conv.websiteDomain} ${conv.lastMessagePreview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [conversations, threadSearch]);

  // Select first available conversation when needed
  useEffect(() => {
    if (!activeConversationId && scopedConversations.length > 0) {
      const matchingScope =
        selectedWebsiteId !== 'all'
          ? scopedConversations.find((c) => c.websiteId === selectedWebsiteId)
          : scopedConversations[0];
      if (matchingScope) {
        setActiveConversationId(matchingScope.id);
      }
    } else if (
      activeConversationId &&
      conversations.length > 0 &&
      !conversations.some((c) => c.id === activeConversationId)
    ) {
      setActiveConversationId(conversations[0]?.id || '');
    }
  }, [activeConversationId, conversations, scopedConversations, selectedWebsiteId]);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) || null,
    [conversations, activeConversationId]
  );

  const activeMessages = useMemo(
    () => (activeConversationId ? messagesByConversation[activeConversationId] || [] : []),
    [activeConversationId, messagesByConversation]
  );

  // Fetch grounded website context overview whenever website scope changes
  useEffect(() => {
    let cancelled = false;
    const loadContext = async () => {
      setContextLoading(true);
      try {
        const qs =
          selectedWebsiteId && selectedWebsiteId !== 'all'
            ? `?websiteId=${encodeURIComponent(selectedWebsiteId)}`
            : '';
        const res = await apiFetch<{ overview: CopilotWebsiteContextOverview }>(
          `/api/copilot/context${qs}`
        );
        if (!cancelled && res.overview) {
          setContextOverview(res.overview);
        }
      } catch {
        // Ignore transient context errors; module-level Firestore banner or prompt response covers status
      } finally {
        if (!cancelled) setContextLoading(false);
      }
    };
    loadContext();
    return () => {
      cancelled = true;
    };
  }, [selectedWebsiteId]);

  const fetchedThreadsRef = useRef<Set<string>>(new Set());

  // Load persisted messages from backend once if Firestore listener returned none yet for selected conversation
  useEffect(() => {
    if (!activeConversationId || permissionDenied) return;
    if (fetchedThreadsRef.current.has(activeConversationId)) return;
    if ((messagesByConversation[activeConversationId] || []).length > 0) {
      fetchedThreadsRef.current.add(activeConversationId);
      return;
    }
    fetchedThreadsRef.current.add(activeConversationId);
    let cancelled = false;
    const loadMsgs = async () => {
      setLoadingThreadMsgs(true);
      try {
        const res = await apiFetch<{ messages: CopilotMessage[] }>(
          `/api/copilot/conversations/${encodeURIComponent(activeConversationId)}/messages`
        );
        if (!cancelled && Array.isArray(res.messages) && res.messages.length > 0) {
          onSetConversationMessages(activeConversationId, res.messages);
        }
      } catch {
        // Covered by module error/permission state if backend unavailable
      } finally {
        if (!cancelled) setLoadingThreadMsgs(false);
      }
    };
    loadMsgs();
    return () => {
      cancelled = true;
    };
  }, [activeConversationId, permissionDenied, onSetConversationMessages]);

  const activeWebsite = useMemo(
    () =>
      selectedWebsiteId !== 'all'
        ? websites.find((w) => w.id === selectedWebsiteId) || null
        : websites[0] || null,
    [websites, selectedWebsiteId]
  );

  const handleCreateConversation = async (overrideTitle?: string): Promise<CopilotConversation | null> => {
    try {
      const targetSiteId = selectedWebsiteId !== 'all' ? selectedWebsiteId : null;
      const res = await apiFetch<{ conversation: CopilotConversation }>(
        '/api/copilot/conversations',
        {
          method: 'POST',
          body: JSON.stringify({
            websiteId: targetSiteId,
            title: overrideTitle || undefined,
            activePlanPeriod: planPeriod,
          }),
        }
      );
      if (res.conversation) {
        onConversationSynced(res.conversation);
        setActiveConversationId(res.conversation.id);
        setSendError(null);
        setLastFailedAttempt(null);
        setMobileThreadsOpen(false);
        return res.conversation;
      }
    } catch (err) {
      toast({
        title: 'Could not create conversation',
        description: err instanceof Error ? err.message : 'Try again shortly.',
        variant: 'error',
      });
    }
    return null;
  };

  const handleRenameConversation = async (conv: CopilotConversation) => {
    const clean = renameDraft.trim();
    if (!clean) return;
    try {
      const res = await apiFetch<{ conversation: CopilotConversation }>(
        `/api/copilot/conversations/${encodeURIComponent(conv.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            title: clean,
            expectedRevision: conv.revision,
            ...(conv.updateTime ? { expectedUpdateTime: conv.updateTime } : {}),
          }),
        }
      );
      if (res.conversation) {
        onConversationSynced(res.conversation);
        toast({ title: 'Conversation renamed', variant: 'success' });
      }
      setRenamingConvId(null);
    } catch (err) {
      toast({
        title: 'Rename failed',
        description: err instanceof Error ? err.message : 'Unable to rename conversation.',
        variant: 'error',
      });
    }
  };

  const handleDeleteConversation = async () => {
    if (!confirmDeleteConv) return;
    setDeletingConv(true);
    try {
      await apiFetch(`/api/copilot/conversations/${encodeURIComponent(confirmDeleteConv.id)}`, {
        method: 'DELETE',
      });
      const deletedId = confirmDeleteConv.id;
      onConversationRemoved(deletedId);
      if (activeConversationId === deletedId) {
        const next = conversations.find((c) => c.id !== deletedId);
        setActiveConversationId(next?.id || '');
      }
      setConfirmDeleteConv(null);
      toast({ title: 'Conversation deleted', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete conversation.',
        variant: 'error',
      });
    } finally {
      if (isMountedRef.current) setDeletingConv(false);
    }
  };

  const handleSendPrompt = async (
    rawPrompt: string,
    overridePeriod?: CopilotPlanPeriod,
    reuseIdempotencyKey?: string
  ) => {
    const cleanPrompt = rawPrompt.trim();
    if (!cleanPrompt || sending) return;

    const effectivePeriod = overridePeriod || planPeriod;
    const idempotencyKey =
      reuseIdempotencyKey ||
      `cop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    setSendError(null);
    setSending(true);

    const controller = new AbortController();
    activeAbortRef.current = controller;

    try {
      let targetConv = activeConversation;
      if (!targetConv) {
        targetConv = await handleCreateConversation(cleanPrompt.slice(0, 72));
        if (!targetConv) {
          setSending(false);
          return;
        }
      }
      if (controller.signal.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }

      const res = await apiFetch<{
        conversation: CopilotConversation;
        userMessage: CopilotMessage;
        assistantMessage: CopilotMessage;
        overview?: CopilotWebsiteContextOverview;
        deduplicated?: boolean;
      }>(`/api/copilot/conversations/${encodeURIComponent(targetConv.id)}/chat`, {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          prompt: cleanPrompt,
          planPeriod: effectivePeriod,
          websiteId: selectedWebsiteId === 'all' ? null : selectedWebsiteId,
          idempotencyKey,
        }),
      });

      if (res.conversation) onConversationSynced(res.conversation);
      if (res.userMessage) onMessageSynced(res.userMessage);
      if (res.assistantMessage) onMessageSynced(res.assistantMessage);
      if (res.overview) setContextOverview(res.overview);
      setPromptInput('');
      setLastFailedAttempt(null);
      setSendError(null);
    } catch (err) {
      const aborted =
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      const msg = aborted
        ? 'Generation stopped cleanly. Your saved conversation history remains intact.'
        : err instanceof Error
        ? err.message
        : 'Copilot failed to generate a response.';
      setSendError(msg);
      setLastFailedAttempt({
        prompt: cleanPrompt,
        planPeriod: effectivePeriod,
        idempotencyKey,
      });
    } finally {
      activeAbortRef.current = null;
      if (isMountedRef.current) setSending(false);
    }
  };

  const handleCancelGeneration = () => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
    }
  };

  const handleSaveActionPlan = async (
    messageId: string,
    nextItems: CopilotActionPlanItem[]
  ) => {
    const targetMsg = activeMessages.find((m) => m.id === messageId);
    if (!targetMsg) return;
    setSavingPlanMsgId(messageId);
    try {
      const res = await apiFetch<{ message: CopilotMessage }>(
        `/api/copilot/messages/${encodeURIComponent(messageId)}/action-plan`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            actionPlan: nextItems,
            expectedRevision: targetMsg.revision,
            ...(targetMsg.updateTime ? { expectedUpdateTime: targetMsg.updateTime } : {}),
          }),
        }
      );
      if (res.message) {
        onMessageSynced(res.message);
      }
      toast({ title: 'SEO action plan saved', variant: 'success' });
    } catch (err) {
      toast({
        title: 'Could not save action plan',
        description: err instanceof Error ? err.message : 'Please reload the conversation and retry.',
        variant: 'error',
      });
    } finally {
      if (isMountedRef.current) setSavingPlanMsgId(null);
    }
  };

  const handleCopyMessageMarkdown = async (msg: CopilotMessage) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(msg.content);
      }
      setCopiedMsgId(msg.id);
      toast({ title: 'Response copied as Markdown', variant: 'success' });
      setTimeout(() => {
        if (isMountedRef.current) setCopiedMsgId(null);
      }, 1800);
    } catch {
      toast({ title: 'Clipboard unavailable in preview', variant: 'info' });
    }
  };

  const handleExportTranscript = async () => {
    if (!activeConversation) return;
    const md = buildCopilotTranscriptMarkdown(activeConversation, activeMessages);
    try {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(activeConversation.title || 'seo-copilot-plan')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 60)}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({ title: 'Copilot strategy transcript exported', variant: 'success' });
    } catch {
      toast({ title: 'Export unavailable in this environment', variant: 'info' });
    }
  };

  const conversationListPanel = (
    <div className="flex h-full flex-col rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 p-3 dark:border-slate-800">
        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
          Strategy Sessions ({scopedConversations.length})
        </span>
        <button
          type="button"
          onClick={() => handleCreateConversation()}
          disabled={permissionDenied}
          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>New Chat</span>
        </button>
      </div>

      <div className="p-2.5 border-b border-slate-200 dark:border-slate-800">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={threadSearch}
            onChange={(e) => setThreadSearch(e.target.value)}
            placeholder="Search conversations..."
            aria-label="Search Copilot conversations"
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {loading && scopedConversations.length === 0 && (
          <div className="p-3 text-xs text-slate-500 dark:text-slate-400">
            Loading conversations...
          </div>
        )}
        {!loading && scopedConversations.length === 0 && (
          <div className="p-3 text-center text-xs text-slate-500 dark:text-slate-400">
            No saved Copilot chats yet. Ask a question or pick a quick SEO prompt to start.
          </div>
        )}

        {scopedConversations.map((conv) => {
          const isActive = conv.id === activeConversationId;
          const isRenaming = renamingConvId === conv.id;
          return (
            <div
              key={conv.id}
              className={`group rounded-lg border p-2.5 transition-colors ${
                isActive
                  ? 'border-indigo-300 bg-indigo-50/70 dark:border-indigo-800 dark:bg-indigo-950/40'
                  : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/60'
              }`}
            >
              {isRenaming ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleRenameConversation(conv);
                      if (e.key === 'Escape') setRenamingConvId(null);
                    }}
                    aria-label="Rename conversation title"
                    className="min-w-0 flex-1 rounded border border-indigo-400 bg-white px-2 py-1 text-xs text-slate-900 outline-none dark:bg-slate-900 dark:text-slate-100"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => handleRenameConversation(conv)}
                    aria-label="Save conversation name"
                    className="rounded p-1 text-emerald-600 hover:bg-emerald-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingConvId(null)}
                    aria-label="Cancel rename"
                    className="rounded p-1 text-slate-400 hover:bg-slate-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveConversationId(conv.id);
                      setSendError(null);
                      setMobileThreadsOpen(false);
                    }}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {conv.title}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="truncate">
                        {conv.websiteDomain || conv.websiteName || 'All Sites'}
                      </span>
                      <span>·</span>
                      <span className="tabular-nums">{conv.messageCount} msgs</span>
                    </div>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingConvId(conv.id);
                        setRenameDraft(conv.title);
                      }}
                      aria-label={`Rename ${conv.title}`}
                      className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteConv(conv)}
                      aria-label={`Delete ${conv.title}`}
                      className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Header & Grounded Context Controls */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                  AI SEO Copilot
                </h2>
                <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
                  <ShieldCheck className="h-3 w-3" />
                  <span>Advisory Only · Confirmation Required</span>
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Grounded in your saved audits, site crawls, PageSpeed CWV, Search Console, GA4, keywords, and content pipeline.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileThreadsOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 lg:hidden dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>Sessions ({scopedConversations.length})</span>
            </button>

            <div className="flex items-center gap-1.5">
              <Globe className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Copilot target website"
                value={selectedWebsiteId}
                onChange={(e) => onSelectWebsite(e.target.value)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="all">All Websites ({websites.length})</option>
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.domain})
                  </option>
                ))}
              </select>
            </div>

            <select
              aria-label="Action plan horizon"
              value={planPeriod}
              onChange={(e) => setPlanPeriod(e.target.value as CopilotPlanPeriod)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {PLAN_PERIOD_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setContextExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Database className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              <span className="tabular-nums">
                {contextLoading
                  ? 'Checking context...'
                  : contextOverview
                  ? `Data Coverage: ${contextOverview.connectedCount}/${contextOverview.modules.length}`
                  : 'Data Coverage'}
              </span>
              {contextExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>

            {activeConversation && activeMessages.length > 0 && (
              <button
                type="button"
                onClick={handleExportTranscript}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export MD</span>
              </button>
            )}
          </div>
        </div>

        {/* Website telemetry coverage summary */}
        {contextExpanded && contextOverview && (
          <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-800">
            <p className="mb-2 text-[11px] text-slate-600 dark:text-slate-300">
              {contextOverview.notice}
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {contextOverview.modules.map((mod) => (
                <div
                  key={mod.module}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-700 dark:bg-slate-800/60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      {mod.label}
                    </span>
                    <span
                      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        mod.status === 'connected'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                          : mod.status === 'stale'
                          ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                          : 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {mod.status === 'connected' ? 'Connected' : mod.status === 'stale' ? 'Stale' : 'Missing'}
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    {mod.freshnessLabel} · {mod.recordCount} record(s)
                  </div>
                  <div className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                    {mod.summary}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Module-Isolated Permission / Load Alert */}
      {(permissionDenied || error) && (
        <div
          role="alert"
          className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-semibold">AI SEO Copilot persistence notice</p>
                <p className="mt-0.5">{error}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Split Workbench */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Mobile collapsible conversation drawer */}
        {mobileThreadsOpen && (
          <div className="lg:hidden h-80">{conversationListPanel}</div>
        )}

        {/* Desktop conversation sidebar */}
        <aside className="hidden lg:block lg:col-span-3 h-[calc(100vh-15rem)] min-h-[460px]">
          {conversationListPanel}
        </aside>

        {/* Active Chat Thread */}
        <section className="lg:col-span-9 flex flex-col rounded-xl border border-slate-200 bg-white h-[calc(100vh-15rem)] min-h-[460px] dark:border-slate-800 dark:bg-slate-900">
          {/* Active thread header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5 dark:border-slate-800">
            <div className="min-w-0">
              <h3 className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                {activeConversation ? activeConversation.title : 'New Strategy Consultation'}
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Scope:{' '}
                {activeWebsite
                  ? `${activeWebsite.name} (${activeWebsite.domain})`
                  : websites.length === 0
                  ? 'No website added yet'
                  : 'All owned websites'}
              </p>
            </div>
            {websites.length === 0 && (
              <button
                type="button"
                onClick={onAddWebsitePrompt}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
              >
                <Plus className="h-3 w-3" />
                <span>Add Website</span>
              </button>
            )}
          </div>

          {/* Messages scroll area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {loadingThreadMsgs && activeMessages.length === 0 && (
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Loading saved messages...
              </div>
            )}

            {activeMessages.length === 0 && !loadingThreadMsgs && (
              <div className="mx-auto max-w-3xl py-4 space-y-4">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                    <Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    <span>Ask your SEO Copilot anything about your sites</span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    Copilot analyzes only your real saved workspace records (audits, crawls, PageSpeed CWV, Search Console, GA4, keywords, and articles). It never invents metrics or edits live sites automatically.
                  </p>
                </div>

                <div>
                  <p className="mb-2 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    Quick Strategy Prompts
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {COPILOT_QUICK_PROMPTS.map((qp) => (
                      <button
                        key={qp.id}
                        type="button"
                        disabled={sending || permissionDenied}
                        onClick={() => handleSendPrompt(qp.prompt, qp.planPeriod)}
                        className="rounded-lg border border-slate-200 bg-white p-3 text-left text-xs font-medium text-slate-800 transition-colors hover:border-indigo-300 hover:bg-indigo-50/40 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-indigo-700 dark:hover:bg-indigo-950/30"
                      >
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {qp.label}
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] font-normal text-slate-500 dark:text-slate-400">
                          {qp.prompt}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {activeMessages.map((msg) =>
              msg.role === 'user' ? (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-xl bg-indigo-600 px-4 py-2.5 text-xs leading-relaxed text-white">
                    {msg.content}
                  </div>
                </div>
              ) : (
                <div
                  key={msg.id}
                  className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-700 dark:bg-slate-900"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
                    <div className="flex items-center gap-2">
                      <Bot className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        RankPilot AI SEO Copilot
                      </span>
                      {msg.modelUsed && (
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">
                          · {msg.modelUsed}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleCopyMessageMarkdown(msg)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      {copiedMsgId === msg.id ? (
                        <Check className="h-3 w-3 text-emerald-600" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      <span>{copiedMsgId === msg.id ? 'Copied' : 'Copy Markdown'}</span>
                    </button>
                  </div>

                  {msg.verificationNotice && (
                    <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500" />
                      <span>{msg.verificationNotice}</span>
                    </div>
                  )}

                  {/* Safe Markdown Response */}
                  <SafeMarkdown content={msg.content} />

                  {/* Evidence Citations */}
                  {msg.evidence.length > 0 && (
                    <div className="pt-2">
                      <h4 className="mb-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                        Grounded Evidence & Sources
                      </h4>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {msg.evidence.map((ev, idx) => {
                          const meta =
                            COPILOT_VERIFICATION_META[ev.verificationType] ||
                            COPILOT_VERIFICATION_META.ai_analysis;
                          return (
                            <div
                              key={idx}
                              className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] dark:border-slate-700 dark:bg-slate-800/60"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-slate-800 dark:text-slate-100">
                                  {ev.sourceModule}
                                </span>
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                    meta.tone === 'success'
                                      ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                      : meta.tone === 'info'
                                      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                                      : meta.tone === 'warning'
                                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                                      : meta.tone === 'danger'
                                      ? 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                                      : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                                  }`}
                                >
                                  {meta.label}
                                </span>
                              </div>
                              <div className="mt-1 text-slate-700 dark:text-slate-200">
                                {ev.observedMetric}
                              </div>
                              <div className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                                {ev.websiteOrTarget} · {ev.collectedAtOrPeriod}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Data Limitations */}
                  {msg.dataLimitations.length > 0 && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                      <div className="font-semibold">Data Coverage & Verification Notes</div>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {msg.dataLimitations.map((lim, idx) => (
                          <li key={idx}>{lim}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Editable Structured SEO Action Plan */}
                  <CopilotActionPlanPanel
                    messageId={msg.id}
                    items={msg.actionPlan}
                    websiteName={activeWebsite?.name}
                    saving={savingPlanMsgId === msg.id}
                    onSavePlan={handleSaveActionPlan}
                    onRequestModuleLaunch={(act) => setPendingActionConfirm(act)}
                    onCopySuccess={(m) => toast({ title: m, variant: 'success' })}
                  />

                  {/* Contextual Module Action Launchers */}
                  {msg.moduleActions.length > 0 && (
                    <div className="pt-1">
                      <div className="mb-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        Recommended Next Workflows (Confirmation Required)
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {msg.moduleActions.map((act) => (
                          <button
                            key={act.id}
                            type="button"
                            onClick={() => setPendingActionConfirm(act)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/60 px-2.5 py-1.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-950"
                          >
                            <span>{act.label}</span>
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Follow-up Prompts */}
                  {msg.suggestedFollowUps.length > 0 && (
                    <div className="pt-1">
                      <div className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                        Suggested Follow-Ups
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {msg.suggestedFollowUps.map((q, idx) => (
                          <button
                            key={idx}
                            type="button"
                            disabled={sending || permissionDenied}
                            onClick={() => handleSendPrompt(q)}
                            className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/40 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-indigo-700"
                          >
                            {q}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            )}

            {sending && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/60 p-3 text-xs text-indigo-800 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
                  <span>Analyzing verified workspace SEO telemetry...</span>
                </div>
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-700 dark:bg-slate-900 dark:text-indigo-200"
                >
                  <Square className="h-3 w-3" />
                  <span>Cancel</span>
                </button>
              </div>
            )}

            {sendError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{sendError}</span>
                </div>
                {lastFailedAttempt && (
                  <button
                    type="button"
                    onClick={() =>
                      handleSendPrompt(
                        lastFailedAttempt.prompt,
                        lastFailedAttempt.planPeriod,
                        lastFailedAttempt.idempotencyKey
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-red-300 bg-white px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100 dark:border-red-800 dark:bg-slate-900 dark:text-red-200"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Prompt Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSendPrompt(promptInput);
            }}
            className="border-t border-slate-200 p-3 dark:border-slate-800"
          >
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSendPrompt(promptInput);
                  }
                }}
                disabled={sending || permissionDenied}
                aria-label="Ask AI SEO Copilot"
                placeholder="Ask about audit priorities, low-CTR keywords, Core Web Vitals, content gaps, or request a 7/30/90-day SEO plan..."
                className="min-w-0 flex-1 resize-none rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
              {sending ? (
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!promptInput.trim() || permissionDenied}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>Ask Copilot</span>
                </button>
              )}
            </div>
          </form>
        </section>
      </div>

      {/* Delete Conversation Confirmation Modal */}
      {confirmDeleteConv && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-conv-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-lg dark:border-slate-700 dark:bg-slate-900">
            <h3 id="delete-conv-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
              Delete Copilot Conversation?
            </h3>
            <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">
              This will permanently remove <strong>{confirmDeleteConv.title}</strong> and its saved messages.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteConv(null)}
                disabled={deletingConv}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteConversation}
                disabled={deletingConv}
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deletingConv ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Advisory Module Launch Confirmation Modal */}
      {pendingActionConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="launch-action-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-lg dark:border-slate-700 dark:bg-slate-900">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-indigo-600 dark:text-indigo-400" />
              <div>
                <h3 id="launch-action-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Open {COPILOT_MODULE_LABELS[pendingActionConfirm.targetModule]}?
                </h3>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                  {pendingActionConfirm.description}
                </p>
              </div>
            </div>
            {(pendingActionConfirm.targetUrlOrKeyword || pendingActionConfirm.prefill?.keyword) && (
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                Prefill Target:{' '}
                <span className="font-mono font-medium">
                  {pendingActionConfirm.targetUrlOrKeyword ||
                    pendingActionConfirm.prefill?.keyword ||
                    pendingActionConfirm.prefill?.targetUrl}
                </span>
              </div>
            )}
            <p className="mt-3 text-[11px] text-slate-500 dark:text-slate-400">
              AI SEO Copilot is advisory-only. Opening this module pre-fills suggested inputs so you can review and explicitly confirm any crawl, draft, or save action there.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingActionConfirm(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const act = pendingActionConfirm;
                  setPendingActionConfirm(null);
                  onLaunchModuleAction(
                    act,
                    selectedWebsiteId !== 'all' ? selectedWebsiteId : activeWebsite?.id || ''
                  );
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <span>Confirm & Open Module</span>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

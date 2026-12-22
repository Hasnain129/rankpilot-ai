import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bold,
  Check,
  CheckCircle2,
  Download,
  Edit3,
  Eye,
  Heading1,
  Heading2,
  Heading3,
  Info,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  Sparkles,
  Table2,
  Tags,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import { useToast } from '../../context/ToastContext';
import { apiFetch } from '../../lib/apiClient';
import {
  ARTICLE_TONE_OPTIONS,
  analyzeArticleSeo,
  markdownToSafeHtml,
  sanitizeArticleHtml,
  slugifyText,
} from '../../lib/articleWriter';
import {
  ArticleInternalLinkCandidate,
  ArticleSeoMetadata,
  ArticleTone,
  SeoArticle,
  Website,
} from '../../types';

interface ArticleEditorWorkspaceProps {
  article: SeoArticle;
  websites: Website[];
  catalogCandidates: ArticleInternalLinkCandidate[];
  conflictState: { message: string } | null;
  persistenceUnavailable?: boolean;
  onUpdateLocalArticle: (next: SeoArticle) => void;
  onPersistArticle: (
    nextArticle: SeoArticle,
    options?: { silent?: boolean }
  ) => Promise<SeoArticle | null>;
  onReloadLatest: () => Promise<void>;
  onOpenWizard: () => void;
  onOpenExport: () => void;
  onOpenInternalLinking?: () => void;
  onBackToDashboard: () => void;
}

type EditorTab = 'write' | 'preview' | 'seo_meta';

interface PendingAiSuggestion {
  label: string;
  originalSlice: string;
  replacementSlice: string;
  selectionStart: number;
  selectionEnd: number;
  summaryNote: string;
  actionType: 'text' | 'metadata';
  suggestedMetadata?: {
    seoTitle: string;
    metaDescription: string;
    slug: string;
    suggestedExcerpt: string;
    faqs: Array<{ question: string; answer: string }>;
  };
}

export function ArticleEditorWorkspace({
  article,
  websites,
  catalogCandidates,
  conflictState,
  persistenceUnavailable = false,
  onUpdateLocalArticle,
  onPersistArticle,
  onReloadLatest,
  onOpenWizard,
  onOpenExport,
  onOpenInternalLinking,
  onBackToDashboard,
}: ArticleEditorWorkspaceProps) {
  const { toast } = useToast();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [activeTab, setActiveTab] = useState<EditorTab>('write');
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  // Selection tracking
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: 0,
  });

  // Insert Link popover
  const [showLinkBox, setShowLinkBox] = useState(false);
  const [linkUrlInput, setLinkUrlInput] = useState('');
  const [linkAnchorInput, setLinkAnchorInput] = useState('');

  // Catalog filter
  const [catalogFilter, setCatalogFilter] = useState('');

  // AI revision controls & Review-before-Accept state
  const [aiBusy, setAiBusy] = useState(false);
  const [targetTone, setTargetTone] = useState<ArticleTone>(article.configuration.tone || 'professional');
  const [regenSectionIdx, setRegenSectionIdx] = useState<number>(0);
  const [pendingSuggestion, setPendingSuggestion] = useState<PendingAiSuggestion | null>(null);

  const selectedWebsite = useMemo(
    () => (article.websiteId ? websites.find((w) => w.id === article.websiteId) || null : null),
    [websites, article.websiteId]
  );

  // Live deterministic SEO score recalculated on every edit
  const liveSeoAnalysis = useMemo(
    () =>
      analyzeArticleSeo({
        title: article.title,
        content: article.content,
        configuration: article.configuration,
        seoMetadata: article.seoMetadata,
        outline: article.outline,
        websiteUrl: selectedWebsite?.url,
      }),
    [article.title, article.content, article.configuration, article.seoMetadata, article.outline, selectedWebsite?.url]
  );

  // XSS-safe sanitized HTML preview
  const safePreviewHtml = useMemo(
    () => sanitizeArticleHtml(markdownToSafeHtml(article.content)),
    [article.content]
  );

  const applyContentChange = (nextContent: string, pushHistory = true) => {
    if (pushHistory && nextContent !== article.content) {
      setUndoStack((prev) => [...prev.slice(-29), article.content]);
      setRedoStack([]);
    }
    const nextAnalysis = analyzeArticleSeo({
      title: article.title,
      content: nextContent,
      configuration: article.configuration,
      seoMetadata: article.seoMetadata,
      outline: article.outline,
      websiteUrl: selectedWebsite?.url,
    });
    onUpdateLocalArticle({
      ...article,
      content: nextContent,
      wordCount: nextAnalysis.wordCount,
      seoAnalysis: nextAnalysis,
    });
    setDirty(true);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prevContent = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, article.content]);
    applyContentChange(prevContent, false);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const nextContent = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, article.content]);
    applyContentChange(nextContent, false);
  };

  const handleManualSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await onPersistArticle(
        {
          ...article,
          wordCount: liveSeoAnalysis.wordCount,
          seoAnalysis: liveSeoAnalysis,
        },
        { silent: false }
      );
      if (saved) {
        setDirty(false);
        setLastSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      }
    } finally {
      setSaving(false);
    }
  };

  // Debounced safe autosave (paused during active conflict, saving, or unavailable persistence)
  useEffect(() => {
    if (
      !dirty ||
      conflictState ||
      saving ||
      persistenceUnavailable ||
      !(article.createdAt || article.updateTime)
    ) {
      return;
    }
    const timer = setTimeout(async () => {
      setSaving(true);
      try {
        const saved = await onPersistArticle(
          {
            ...article,
            wordCount: liveSeoAnalysis.wordCount,
            seoAnalysis: liveSeoAnalysis,
          },
          { silent: true }
        );
        if (saved) {
          setDirty(false);
          setLastSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        }
      } finally {
        setSaving(false);
      }
    }, 2800);
    return () => clearTimeout(timer);
  }, [dirty, conflictState, saving, persistenceUnavailable, article, liveSeoAnalysis, onPersistArticle]);

  // Toolbar Helpers
  const insertAroundSelection = (before: string, after = '', placeholder = '') => {
    const el = textareaRef.current;
    const start = el ? el.selectionStart : selectionRange.start;
    const end = el ? el.selectionEnd : selectionRange.end;
    const selected = article.content.slice(start, end) || placeholder;
    const next = article.content.slice(0, start) + before + selected + after + article.content.slice(end);
    applyContentChange(next);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        const cursorPos = start + before.length + selected.length + after.length;
        textareaRef.current.setSelectionRange(cursorPos, cursorPos);
      }
    }, 0);
  };

  const insertBlockAtCursor = (block: string) => {
    const el = textareaRef.current;
    const pos = el ? el.selectionStart : article.content.length;
    const prefix = pos > 0 && article.content[pos - 1] !== '\n' ? '\n\n' : '';
    const suffix = pos < article.content.length && article.content[pos] !== '\n' ? '\n\n' : '';
    const next = article.content.slice(0, pos) + prefix + block + suffix + article.content.slice(pos);
    applyContentChange(next);
  };

  const handleInsertCatalogLink = (candidate: ArticleInternalLinkCandidate) => {
    const anchor = article.content.slice(selectionRange.start, selectionRange.end).trim() || candidate.title;
    const mdLink = `[${anchor}](${candidate.url})`;
    const start = selectionRange.start;
    const end = selectionRange.end;
    const next =
      start !== end
        ? article.content.slice(0, start) + mdLink + article.content.slice(end)
        : article.content.slice(0, start) + ` ${mdLink}` + article.content.slice(end);
    applyContentChange(next);
    toast({ title: 'Inserted verified internal link', description: candidate.url, variant: 'success' });
  };

  // Detect H2 sections currently inside article markdown for Section Regeneration selector
  const markdownSections = useMemo(() => {
    const lines = article.content.split('\n');
    const found: Array<{ heading: string; startIdx: number; endIdx: number; text: string }> = [];
    let offset = 0;
    const headingPositions: Array<{ heading: string; startOffset: number }> = [];

    for (const line of lines) {
      const m = line.match(/^##\s+(.+)$/);
      if (m) {
        headingPositions.push({ heading: m[1].trim(), startOffset: offset });
      }
      offset += line.length + 1;
    }

    for (let i = 0; i < headingPositions.length; i++) {
      const startIdx = headingPositions[i].startOffset;
      const endIdx = i + 1 < headingPositions.length ? headingPositions[i + 1].startOffset : article.content.length;
      found.push({
        heading: headingPositions[i].heading,
        startIdx,
        endIdx,
        text: article.content.slice(startIdx, endIdx).trim(),
      });
    }
    return found;
  }, [article.content]);

  // AI Assisted Revision (Review-Before-Accept!)
  const runAiRevision = async (
    action:
      | 'rewrite_selection'
      | 'improve_readability'
      | 'expand'
      | 'shorten'
      | 'improve_intro'
      | 'improve_conclusion'
      | 'regenerate_section'
      | 'adjust_tone'
      | 'generate_seo_metadata',
    label: string
  ) => {
    setAiBusy(true);
    try {
      const selected = article.content.slice(selectionRange.start, selectionRange.end).trim();
      let sourceText = selected;
      let start = selectionRange.start;
      let end = selectionRange.end;
      let sectionHeading: string | undefined;

      if (action === 'generate_seo_metadata') {
        sourceText = article.content.slice(0, 6000) || article.title;
      } else if (action === 'improve_intro') {
        const firstH2 = article.content.search(/^##\s+/m);
        start = 0;
        end = firstH2 > 0 ? firstH2 : Math.min(article.content.length, 1500);
        sourceText = article.content.slice(start, end).trim();
      } else if (action === 'improve_conclusion') {
        const conclSec = markdownSections.find((s) => /conclusion|summary|final/i.test(s.heading)) || markdownSections[markdownSections.length - 1];
        if (conclSec) {
          start = conclSec.startIdx;
          end = conclSec.endIdx;
          sourceText = conclSec.text;
        } else {
          start = Math.max(0, article.content.length - 1400);
          end = article.content.length;
          sourceText = article.content.slice(start, end);
        }
      } else if (action === 'regenerate_section') {
        const sec = markdownSections[regenSectionIdx];
        if (!sec) {
          toast({ title: 'No H2 section found in content', variant: 'error' });
          return;
        }
        start = sec.startIdx;
        end = sec.endIdx;
        sourceText = sec.text;
        sectionHeading = sec.heading;
      } else if (!sourceText) {
        // Operate on full draft if no text highlighted
        start = 0;
        end = article.content.length;
        sourceText = article.content;
      }

      if (!sourceText.trim()) {
        toast({ title: 'Write or select text first before running AI revision', variant: 'info' });
        return;
      }

      const resp = await apiFetch<{
        action: string;
        suggestedText?: string;
        summaryNote?: string;
        suggestedMetadata?: PendingAiSuggestion['suggestedMetadata'];
      }>('/api/ai/articles/revise', {
        method: 'POST',
        timeoutMs: 50_000,
        body: JSON.stringify({
          action,
          text: sourceText,
          articleTitle: article.title,
          targetTone,
          sectionHeading,
          configuration: article.configuration,
        }),
      });

      if (action === 'generate_seo_metadata' && resp.suggestedMetadata) {
        setPendingSuggestion({
          label,
          actionType: 'metadata',
          originalSlice: `${article.seoMetadata.seoTitle}\n${article.seoMetadata.metaDescription}`,
          replacementSlice: `${resp.suggestedMetadata.seoTitle}\n${resp.suggestedMetadata.metaDescription}`,
          selectionStart: 0,
          selectionEnd: 0,
          summaryNote: 'Generated SEO title, meta description, slug, excerpt, and FAQ suggestions.',
          suggestedMetadata: resp.suggestedMetadata,
        });
      } else if (resp.suggestedText) {
        setPendingSuggestion({
          label,
          actionType: 'text',
          originalSlice: sourceText,
          replacementSlice: resp.suggestedText,
          selectionStart: start,
          selectionEnd: end,
          summaryNote: resp.summaryNote || 'Review suggestion below before applying.',
        });
      }
    } catch (err) {
      toast({
        title: 'AI editorial request failed',
        description: err instanceof Error ? err.message : 'Please try again shortly.',
        variant: 'error',
      });
    } finally {
      setAiBusy(false);
    }
  };

  const handleAcceptSuggestion = () => {
    if (!pendingSuggestion) return;
    if (pendingSuggestion.actionType === 'metadata' && pendingSuggestion.suggestedMetadata) {
      const m = pendingSuggestion.suggestedMetadata;
      const nextMeta: ArticleSeoMetadata = {
        ...article.seoMetadata,
        seoTitle: m.seoTitle || article.seoMetadata.seoTitle,
        metaDescription: m.metaDescription || article.seoMetadata.metaDescription,
        slug: m.slug || article.seoMetadata.slug,
        suggestedExcerpt: m.suggestedExcerpt || article.seoMetadata.suggestedExcerpt,
        faqs: m.faqs && m.faqs.length > 0 ? m.faqs : article.seoMetadata.faqs,
      };
      onUpdateLocalArticle({ ...article, seoMetadata: nextMeta });
      setDirty(true);
      setActiveTab('seo_meta');
      toast({ title: 'Applied suggested SEO metadata', variant: 'success' });
    } else {
      const before = article.content.slice(0, pendingSuggestion.selectionStart);
      const after = article.content.slice(pendingSuggestion.selectionEnd);
      const joinAfter =
        after && !after.startsWith('\n') && pendingSuggestion.selectionEnd < article.content.length ? '\n\n' : '';
      const nextContent = before + pendingSuggestion.replacementSlice + joinAfter + after;
      applyContentChange(nextContent);
      toast({ title: 'Applied AI revision', variant: 'success' });
    }
    setPendingSuggestion(null);
  };

  const patchMetadata = (updates: Partial<ArticleSeoMetadata>) => {
    onUpdateLocalArticle({
      ...article,
      seoMetadata: { ...article.seoMetadata, ...updates },
    });
    setDirty(true);
  };

  const filteredCatalog = useMemo(() => {
    const q = catalogFilter.trim().toLowerCase();
    if (!q) return catalogCandidates;
    return catalogCandidates.filter(
      (c) => c.title.toLowerCase().includes(q) || c.url.toLowerCase().includes(q)
    );
  }, [catalogCandidates, catalogFilter]);

  return (
    <div className="space-y-4">
      {/* Top Action Header */}
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <button
              type="button"
              onClick={onBackToDashboard}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Articles</span>
            </button>
            <input
              type="text"
              value={article.title}
              onChange={(e) => {
                onUpdateLocalArticle({ ...article, title: e.target.value });
                setDirty(true);
              }}
              aria-label="Article Title"
              className="min-w-[200px] flex-1 rounded-lg border border-transparent bg-transparent px-2 py-1 font-display text-base font-bold text-slate-900 outline-none focus:border-indigo-500 focus:bg-slate-50 dark:text-slate-100 dark:focus:bg-slate-800"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              {saving
                ? 'Saving...'
                : dirty
                ? 'Unsaved changes'
                : lastSavedAt
                ? `Saved at ${lastSavedAt}`
                : `Rev ${article.revision || 1}`}
            </span>

            <button
              type="button"
              onClick={onOpenWizard}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <span>Wizard Steps</span>
            </button>

            <button
              type="button"
              onClick={handleManualSave}
              disabled={saving || Boolean(conflictState)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              <span>Save</span>
            </button>

            <button
              type="button"
              onClick={onOpenExport}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export</span>
            </button>
          </div>
        </div>

        {/* Mode Switcher Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3 dark:border-slate-800">
          <div className="flex items-center gap-1.5">
            {[
              { id: 'write' as EditorTab, label: 'Markdown Editor', icon: Edit3 },
              { id: 'preview' as EditorTab, label: 'Safe HTML Preview', icon: Eye },
              { id: 'seo_meta' as EditorTab, label: 'SEO Metadata & FAQs', icon: Tags },
            ].map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
            <span>
              <strong>{liveSeoAnalysis.wordCount.toLocaleString()}</strong> words
            </span>
            <span>~{liveSeoAnalysis.readingTimeMinutes} min read</span>
            <span>
              Primary KW: <strong className="text-slate-800 dark:text-slate-200">{article.configuration.primaryKeyword}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* Optimistic Concurrency Conflict Banner */}
      {conflictState && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
            <div>
              <p className="font-semibold">Concurrent Edit Conflict Detected</p>
              <p className="mt-0.5">{conflictState.message}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={async () => {
              await onReloadLatest();
              setDirty(false);
              setPendingSuggestion(null);
              setUndoStack([]);
              setRedoStack([]);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Reload Latest Revision</span>
          </button>
        </div>
      )}

      {/* Main Workspace Grid: Editor Left + Live SEO Sidebar Right */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Main Editor / Preview / Metadata */}
        <div className="space-y-4 lg:col-span-8">
          {/* AI Review-Before-Accept Diff Card */}
          {pendingSuggestion && (
            <div className="rounded-2xl border border-indigo-300 bg-indigo-50/70 p-4 space-y-3 dark:border-indigo-800 dark:bg-indigo-950/40">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-800 dark:text-indigo-300">
                    <Sparkles className="h-4 w-4" />
                    AI Suggestion Ready for Review: {pendingSuggestion.label}
                  </span>
                  <p className="text-[11px] text-indigo-700/80 dark:text-indigo-300/80">
                    {pendingSuggestion.summaryNote}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPendingSuggestion(null)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>Discard</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleAcceptSuggestion}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>Accept &amp; Apply</span>
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Current Content
                  </div>
                  <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap font-sans text-xs text-slate-600 dark:text-slate-400">
                    {pendingSuggestion.originalSlice.slice(0, 1800)}
                  </pre>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-white p-3 dark:border-emerald-900/60 dark:bg-slate-900">
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
                    Suggested Revision
                  </div>
                  <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap font-sans text-xs text-slate-900 dark:text-slate-100">
                    {pendingSuggestion.replacementSlice}
                  </pre>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'write' && (
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              {/* Formatting Toolbar */}
              <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/60">
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={undoStack.length === 0}
                  title="Undo"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Undo2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={redoStack.length === 0}
                  title="Redo"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Redo2 className="h-4 w-4" />
                </button>

                <span className="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-700" />

                <button
                  type="button"
                  onClick={() => insertAroundSelection('# ', '', 'Article Title')}
                  title="Heading 1"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Heading1 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => insertAroundSelection('## ', '', 'Section Heading')}
                  title="Heading 2"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Heading2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => insertAroundSelection('### ', '', 'Subheading')}
                  title="Heading 3"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Heading3 className="h-4 w-4" />
                </button>

                <span className="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-700" />

                <button
                  type="button"
                  onClick={() => insertAroundSelection('**', '**', 'bold text')}
                  title="Bold"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Bold className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => insertAroundSelection('*', '*', 'italic text')}
                  title="Italic"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Italic className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => insertBlockAtCursor('- Key point 1\n- Key point 2\n- Key point 3')}
                  title="Bullet List"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <List className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => insertBlockAtCursor('1. First step\n2. Second step\n3. Third step')}
                  title="Numbered List"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ListOrdered className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    insertBlockAtCursor(
                      '| Feature | Option A | Option B |\n| --- | --- | --- |\n| Best for | Small teams | Growing stores |'
                    )
                  }
                  title="Insert Comparison Table"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Table2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const selected = article.content.slice(selectionRange.start, selectionRange.end);
                    setLinkAnchorInput(selected || '');
                    setShowLinkBox((v) => !v);
                  }}
                  title="Insert Link"
                  className="rounded-md p-1.5 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Link2 className="h-4 w-4" />
                </button>
              </div>

              {showLinkBox && (
                <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
                  <input
                    type="text"
                    value={linkAnchorInput}
                    onChange={(e) => setLinkAnchorInput(e.target.value)}
                    placeholder="Anchor text"
                    className="w-40 rounded-md border border-slate-200 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-800"
                  />
                  <input
                    type="url"
                    value={linkUrlInput}
                    onChange={(e) => setLinkUrlInput(e.target.value)}
                    placeholder="https://example.com/page"
                    className="flex-1 min-w-[180px] rounded-md border border-slate-200 bg-white px-2 py-1 dark:border-slate-700 dark:bg-slate-800"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!linkUrlInput.trim()) return;
                      const anchor = linkAnchorInput.trim() || linkUrlInput.trim();
                      insertAroundSelection(`[${anchor}](${linkUrlInput.trim()})`, '');
                      setLinkUrlInput('');
                      setLinkAnchorInput('');
                      setShowLinkBox(false);
                    }}
                    className="rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-700"
                  >
                    Insert Link
                  </button>
                </div>
              )}

              {/* AI Assisted Editing Toolbar */}
              <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
                <span className="inline-flex items-center gap-1 font-semibold text-indigo-600 dark:text-indigo-400 mr-1">
                  <Wand2 className="h-3.5 w-3.5" />
                  AI Revise:
                </span>

                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() =>
                    runAiRevision(
                      'rewrite_selection',
                      selectionRange.end > selectionRange.start ? 'Rewrite Selection' : 'Polish Full Article'
                    )
                  }
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  {selectionRange.end > selectionRange.start ? 'Rewrite Selection' : 'Rewrite Text'}
                </button>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('improve_readability', 'Improve Readability')}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Improve Readability
                </button>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('expand', 'Expand Passage')}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Expand
                </button>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('shorten', 'Shorten Passage')}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Shorten
                </button>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('improve_intro', 'Improve Intro')}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Improve Intro
                </button>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('improve_conclusion', 'Improve Conclusion')}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Improve Conclusion
                </button>

                {markdownSections.length > 0 && (
                  <div className="inline-flex items-center gap-1">
                    <select
                      value={regenSectionIdx}
                      onChange={(e) => setRegenSectionIdx(Number(e.target.value) || 0)}
                      aria-label="Pick section to regenerate"
                      className="max-w-[140px] rounded-md border border-slate-200 bg-slate-50 px-1.5 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                    >
                      {markdownSections.map((s, i) => (
                        <option key={i} value={i}>
                          {s.heading}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={aiBusy}
                      onClick={() =>
                        runAiRevision(
                          'regenerate_section',
                          `Regenerate "${markdownSections[regenSectionIdx]?.heading || 'Section'}"`
                        )
                      }
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      Regen Section
                    </button>
                  </div>
                )}

                <div className="inline-flex items-center gap-1">
                  <select
                    value={targetTone}
                    onChange={(e) => setTargetTone(e.target.value as ArticleTone)}
                    aria-label="Select target tone"
                    className="rounded-md border border-slate-200 bg-slate-50 px-1.5 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                  >
                    {ARTICLE_TONE_OPTIONS.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={aiBusy}
                    onClick={() => runAiRevision('adjust_tone', `Adjust Tone (${targetTone})`)}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    Apply Tone
                  </button>
                </div>

                {aiBusy && <Loader2 className="ml-auto h-4 w-4 animate-spin text-indigo-600" />}
              </div>

              {/* Editor Textarea */}
              <textarea
                ref={textareaRef}
                value={article.content}
                onChange={(e) => applyContentChange(e.target.value)}
                onSelect={(e) => {
                  const target = e.currentTarget;
                  setSelectionRange({ start: target.selectionStart, end: target.selectionEnd });
                }}
                onKeyUp={(e) => {
                  const target = e.currentTarget;
                  setSelectionRange({ start: target.selectionStart, end: target.selectionEnd });
                }}
                rows={26}
                placeholder="# Article Title&#10;&#10;Start writing or use the AI Wizard to generate structured sections..."
                className="w-full resize-y border-0 bg-white p-5 font-mono text-xs leading-6 text-slate-900 outline-none dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
          )}

          {activeTab === 'preview' && (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
              {safePreviewHtml ? (
                <div
                  className="prose prose-slate max-w-none text-sm leading-relaxed dark:prose-invert [&_h1]:font-display [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:mb-4 [&_h2]:font-display [&_h2]:text-lg [&_h2]:font-bold [&_h2]:mt-6 [&_h2]:mb-2 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-4 [&_h3]:mb-1.5 [&_p]:mb-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-3 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:mb-3 [&_a]:text-indigo-600 [&_a]:underline [&_table]:w-full [&_table]:border-collapse [&_table]:my-4 [&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-50 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_td]:border [&_td]:border-slate-200 [&_td]:px-3 [&_td]:py-2 dark:[&_th]:bg-slate-800 dark:[&_th]:border-slate-700 dark:[&_td]:border-slate-800"
                  dangerouslySetInnerHTML={{ __html: safePreviewHtml }}
                />
              ) : (
                <p className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                  Nothing written yet — switch to the Markdown Editor to start writing or generate content.
                </p>
              )}
            </div>
          )}

          {activeTab === 'seo_meta' && (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
                <div>
                  <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                    SEO Metadata &amp; Structured FAQs
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Used for HTML document export, WordPress draft preview, and live SEO scoring.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => runAiRevision('generate_seo_metadata', 'Generate SEO Metadata')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {aiBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  <span>AI Suggest Metadata</span>
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <div className="flex items-center justify-between text-xs">
                    <label className="font-semibold text-slate-700 dark:text-slate-300">SEO Title</label>
                    <span
                      className={
                        article.seoMetadata.seoTitle.length >= 35 && article.seoMetadata.seoTitle.length <= 65
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }
                    >
                      {article.seoMetadata.seoTitle.length} / 60 chars
                    </span>
                  </div>
                  <input
                    type="text"
                    value={article.seoMetadata.seoTitle}
                    onChange={(e) => patchMetadata({ seoTitle: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between text-xs">
                    <label className="font-semibold text-slate-700 dark:text-slate-300">Meta Description</label>
                    <span
                      className={
                        article.seoMetadata.metaDescription.length >= 110 &&
                        article.seoMetadata.metaDescription.length <= 165
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }
                    >
                      {article.seoMetadata.metaDescription.length} / 155 chars
                    </span>
                  </div>
                  <textarea
                    rows={3}
                    value={article.seoMetadata.metaDescription}
                    onChange={(e) => patchMetadata({ metaDescription: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <label className="font-semibold text-slate-700 dark:text-slate-300">URL Slug</label>
                      <button
                        type="button"
                        onClick={() => patchMetadata({ slug: slugifyText(article.title) })}
                        className="text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        From Title
                      </button>
                    </div>
                    <input
                      type="text"
                      value={article.seoMetadata.slug}
                      onChange={(e) => patchMetadata({ slug: slugifyText(e.target.value) })}
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Focus Keyword
                    </label>
                    <input
                      type="text"
                      value={article.seoMetadata.focusKeyword}
                      onChange={(e) => patchMetadata({ focusKeyword: e.target.value })}
                      className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Suggested Excerpt
                  </label>
                  <textarea
                    rows={2}
                    value={article.seoMetadata.suggestedExcerpt}
                    onChange={(e) => patchMetadata({ suggestedExcerpt: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      FAQ Items ({article.seoMetadata.faqs.length})
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        patchMetadata({
                          faqs: [...article.seoMetadata.faqs, { question: '', answer: '' }],
                        })
                      }
                      className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add FAQ</span>
                    </button>
                  </div>
                  <div className="mt-2 space-y-2.5">
                    {article.seoMetadata.faqs.map((faq, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2 dark:border-slate-800 dark:bg-slate-950/50"
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={faq.question}
                            placeholder="Question"
                            onChange={(e) =>
                              patchMetadata({
                                faqs: article.seoMetadata.faqs.map((f, i) =>
                                  i === idx ? { ...f, question: e.target.value } : f
                                ),
                              })
                            }
                            className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold dark:border-slate-700 dark:bg-slate-900"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              patchMetadata({
                                faqs: article.seoMetadata.faqs.filter((_, i) => i !== idx),
                              })
                            }
                            className="text-xs text-red-500 hover:underline"
                          >
                            Remove
                          </button>
                        </div>
                        <textarea
                          rows={2}
                          value={faq.answer}
                          placeholder="Concise, accurate answer"
                          onChange={(e) =>
                            patchMetadata({
                              faqs: article.seoMetadata.faqs.map((f, i) =>
                                i === idx ? { ...f, answer: e.target.value } : f
                              ),
                            })
                          }
                          className="w-full rounded-lg border border-slate-200 bg-white p-2 text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right Sticky Sidebar: Live SEO Analyzer & Internal Linking */}
        <div className="space-y-4 lg:col-span-4">
          {/* Deterministic SEO Score Panel */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                  SEO Content Score
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Live deterministic on-page analysis
                </p>
              </div>
              <div
                className={`flex h-12 w-12 items-center justify-center rounded-xl font-display text-lg font-bold ${
                  liveSeoAnalysis.overallScore >= 80
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400'
                    : liveSeoAnalysis.overallScore >= 55
                    ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400'
                    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {liveSeoAnalysis.overallScore}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/50">
                <div className="text-[11px] text-slate-500">Keyword Uses</div>
                <div className="mt-0.5 font-semibold text-slate-900 dark:text-slate-100">
                  {liveSeoAnalysis.keywordOccurrences} ({liveSeoAnalysis.keywordDensityPct}%)
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/50">
                <div className="text-[11px] text-slate-500">Word Progress</div>
                <div className="mt-0.5 font-semibold text-slate-900 dark:text-slate-100">
                  {liveSeoAnalysis.wordCount.toLocaleString()} /{' '}
                  {article.configuration.targetWordCount.toLocaleString()}
                </div>
              </div>
            </div>

            <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
              {liveSeoAnalysis.checks.map((chk) => (
                <div
                  key={chk.id}
                  className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/40"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-1.5">
                      {chk.passed ? (
                        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                      )}
                      <span className="font-semibold text-slate-800 dark:text-slate-200">{chk.label}</span>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-slate-500">
                      {chk.score}/{chk.maxScore}
                    </span>
                  </div>
                  <p className="mt-1 pl-5 text-[11px] text-slate-500 dark:text-slate-400">{chk.detail}</p>
                  {chk.recommendation && (
                    <p className="mt-1 pl-5 text-[11px] font-medium text-indigo-700 dark:text-indigo-400">
                      Tip: {chk.recommendation}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="flex items-start gap-2 rounded-lg bg-slate-50 p-2.5 text-[11px] text-slate-500 dark:bg-slate-950/50 dark:text-slate-400">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{liveSeoAnalysis.methodologyNote}</span>
            </div>
          </div>

          {/* Verified Internal Linking Suggestions */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <h3 className="inline-flex items-center gap-1.5 font-display text-sm font-bold text-slate-900 dark:text-slate-100">
                <Link2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                Verified Internal Links
              </h3>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500">{catalogCandidates.length} URLs</span>
                {onOpenInternalLinking && (
                  <button
                    type="button"
                    onClick={onOpenInternalLinking}
                    className="text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    Manage Graph
                  </button>
                )}
              </div>
            </div>

            {catalogCandidates.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {article.websiteId
                  ? 'No WordPress content or Site Crawl pages imported for this website yet.'
                  : 'Link this article to one of your websites in Step 1 to browse its verified pages & products.'}
              </p>
            ) : (
              <>
                <input
                  type="text"
                  value={catalogFilter}
                  onChange={(e) => setCatalogFilter(e.target.value)}
                  placeholder="Filter verified site pages..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800"
                />
                <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                  {filteredCatalog.slice(0, 25).map((item) => (
                    <div
                      key={item.url}
                      className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/60 p-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/40"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-slate-800 dark:text-slate-200">
                          {item.title}
                        </p>
                        <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                          {item.url}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleInsertCatalogLink(item)}
                        disabled={activeTab !== 'write'}
                        title={
                          activeTab === 'write'
                            ? 'Insert Markdown link into editor'
                            : 'Switch to Markdown Editor tab to insert link'
                        }
                        className="shrink-0 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                      >
                        Insert
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

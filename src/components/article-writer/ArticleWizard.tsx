import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileText,
  Info,
  Link2,
  ListChecks,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Trash2,
} from 'lucide-react';
import { ErrorBanner } from '../ui/DataState';
import { useToast } from '../../context/ToastContext';
import { apiFetch, ApiRequestError } from '../../lib/apiClient';
import {
  ARTICLE_COUNTRY_OPTIONS,
  ARTICLE_LANGUAGE_OPTIONS,
  ARTICLE_SEARCH_INTENT_OPTIONS,
  ARTICLE_TONE_OPTIONS,
  ARTICLE_TYPE_OPTIONS,
  analyzeArticleSeo,
  assembleArticleMarkdown,
  slugifyText,
  validateAndNormalizeArticleConfig,
} from '../../lib/articleWriter';
import {
  ArticleBrief,
  ArticleConfiguration,
  ArticleInternalLinkCandidate,
  ArticleOutline,
  ArticleOutlineSection,
  ArticleSeoMetadata,
  KeywordProject,
  SeoArticle,
  TrackedKeyword,
  Website,
} from '../../types';

export type WizardStep = 1 | 2 | 3 | 4;

interface ArticleWizardProps {
  article: SeoArticle;
  websites: Website[];
  keywordProjects: KeywordProject[];
  trackedKeywords: TrackedKeyword[];
  catalogCandidates: ArticleInternalLinkCandidate[];
  initialStep: WizardStep;
  onUpdateLocalArticle: (next: SeoArticle) => void;
  onPersistArticle: (
    nextArticle: SeoArticle,
    options?: { silent?: boolean }
  ) => Promise<SeoArticle | null>;
  onOpenEditor: (article: SeoArticle) => void;
  onBackToDashboard: () => void;
}

export function ArticleWizard({
  article,
  websites,
  keywordProjects,
  trackedKeywords,
  catalogCandidates,
  initialStep,
  onUpdateLocalArticle,
  onPersistArticle,
  onOpenEditor,
  onBackToDashboard,
}: ArticleWizardProps) {
  const { toast } = useToast();
  const [step, setStep] = useState<WizardStep>(initialStep);
  const [secondaryInput, setSecondaryInput] = useState('');
  const [supportingKwInput, setSupportingKwInput] = useState('');
  const [showKeywordPicker, setShowKeywordPicker] = useState(false);

  const [generatingBrief, setGeneratingBrief] = useState(false);
  const [generatingOutline, setGeneratingOutline] = useState(false);
  const [saving, setSaving] = useState(false);
  const [wizardError, setWizardError] = useState<string | null>(null);

  // Step 4 Sequential Section Generation state
  const [isGeneratingSections, setIsGeneratingSections] = useState(false);
  const [failedStageKey, setFailedStageKey] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const config = article.configuration;
  const brief = article.brief;
  const outline = article.outline;

  const selectedWebsite = useMemo(
    () => (config.websiteId ? websites.find((w) => w.id === config.websiteId) || null : null),
    [websites, config.websiteId]
  );

  // Deduplicated keyword suggestions from Keyword Research & Rank Tracker
  const workspaceKeywords = useMemo(() => {
    const items: Array<{ keyword: string; source: string; country?: string; language?: string }> = [];
    const seen = new Set<string>();
    const scopedId = config.websiteId;

    for (const tk of trackedKeywords) {
      if (scopedId && tk.websiteId !== scopedId) continue;
      const kw = tk.keyword.trim();
      if (!kw || seen.has(kw.toLowerCase())) continue;
      seen.add(kw.toLowerCase());
      items.push({ keyword: kw, source: 'Rank Tracker', country: tk.country, language: tk.language });
    }

    for (const proj of keywordProjects) {
      if (scopedId && proj.websiteId && proj.websiteId !== 'all' && proj.websiteId !== scopedId) continue;
      const pushKw = (kw: string, label: string) => {
        const clean = kw.trim();
        if (!clean || seen.has(clean.toLowerCase())) return;
        seen.add(clean.toLowerCase());
        items.push({ keyword: clean, source: label, country: proj.country, language: proj.language });
      };
      pushKw(proj.seedKeyword, 'Keyword Project');
      for (const item of proj.keywordItems || []) pushKw(item.keyword, 'Keyword Research');
      for (const rel of proj.relatedKeywords || []) pushKw(rel.keyword, 'Related Keyword');
      for (const lt of proj.longTailKeywords || []) pushKw(lt.keyword, 'Long-Tail');
    }

    return items.slice(0, 40);
  }, [trackedKeywords, keywordProjects, config.websiteId]);

  const patchConfig = (updates: Partial<ArticleConfiguration>) => {
    const nextConfig: ArticleConfiguration = { ...article.configuration, ...updates };
    const nextTitle =
      updates.topic !== undefined && (!article.outline?.h1Title || article.title === article.configuration.topic)
        ? updates.topic
        : article.title;
    onUpdateLocalArticle({
      ...article,
      websiteId: nextConfig.websiteId,
      primaryKeyword: nextConfig.primaryKeyword,
      secondaryKeywords: nextConfig.secondaryKeywords,
      title: nextTitle,
      configuration: nextConfig,
    });
  };

  const handleAddSecondaryKeywords = () => {
    const pieces = secondaryInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!pieces.length) return;
    const existing = new Set(config.secondaryKeywords.map((k) => k.toLowerCase()));
    const merged = [...config.secondaryKeywords];
    for (const p of pieces) {
      if (p.toLowerCase() !== config.primaryKeyword.toLowerCase() && !existing.has(p.toLowerCase())) {
        existing.add(p.toLowerCase());
        merged.push(p);
      }
    }
    patchConfig({ secondaryKeywords: merged.slice(0, 15) });
    setSecondaryInput('');
  };

  const handleSaveStepDraft = async () => {
    setWizardError(null);
    const check = validateAndNormalizeArticleConfig(article.configuration);
    if (!check.valid) {
      setWizardError(check.errors[0]);
      return;
    }
    setSaving(true);
    try {
      const resolvedTitle =
        !article.title || article.title === 'Untitled SEO Article'
          ? check.normalized.topic
          : article.title;
      const saved = await onPersistArticle({
        ...article,
        title: resolvedTitle,
        configuration: check.normalized,
        websiteId: check.normalized.websiteId,
        primaryKeyword: check.normalized.primaryKeyword,
        secondaryKeywords: check.normalized.secondaryKeywords,
      });
      if (!saved) {
        setWizardError('Draft could not be saved to Firestore persistence.');
      }
    } finally {
      setSaving(false);
    }
  };

  // Step 1 -> Step 2: Generate Brief
  const handleGenerateBrief = async () => {
    setWizardError(null);
    const cfgCheck = validateAndNormalizeArticleConfig(article.configuration);
    if (!cfgCheck.valid) {
      setWizardError(cfgCheck.errors[0]);
      return;
    }

    setGeneratingBrief(true);
    try {
      const resolvedTitle =
        !article.title || article.title === 'Untitled SEO Article'
          ? cfgCheck.normalized.topic
          : article.title;
      // Ensure article exists in Firestore first if unsaved
      let currentArticle = article;
      if (!article.createdAt && !article.updateTime) {
        const created = await onPersistArticle(
          {
            ...article,
            title: resolvedTitle,
            configuration: cfgCheck.normalized,
            websiteId: cfgCheck.normalized.websiteId,
            primaryKeyword: cfgCheck.normalized.primaryKeyword,
            secondaryKeywords: cfgCheck.normalized.secondaryKeywords,
          },
          { silent: true }
        );
        if (created) currentArticle = created;
      }

      const data = await apiFetch<{ brief: ArticleBrief }>('/api/ai/articles/brief', {
        method: 'POST',
        body: JSON.stringify({ configuration: cfgCheck.normalized }),
        timeoutMs: 50_000,
      });

      const nextStatus = currentArticle.status === 'completed' ? 'completed' : 'brief_ready';
      const updated: SeoArticle = {
        ...currentArticle,
        title: resolvedTitle,
        configuration: cfgCheck.normalized,
        websiteId: cfgCheck.normalized.websiteId,
        primaryKeyword: cfgCheck.normalized.primaryKeyword,
        secondaryKeywords: cfgCheck.normalized.secondaryKeywords,
        brief: data.brief,
        status: nextStatus,
      };
      const saved = await onPersistArticle(updated, { silent: true });
      onUpdateLocalArticle(saved || updated);
      setStep(2);
      if (saved) {
        toast({ title: 'SEO Content Brief generated', variant: 'success' });
      } else {
        setWizardError(
          'SEO Content Brief was generated for this session, but saving to Firestore persistence failed.'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to generate SEO Content Brief.';
      setWizardError(msg);
      toast({ title: 'Brief generation failed', description: msg, variant: 'error' });
    } finally {
      setGeneratingBrief(false);
    }
  };

  // Brief Editing
  const patchBrief = (updates: Partial<ArticleBrief>) => {
    if (!brief) return;
    onUpdateLocalArticle({
      ...article,
      brief: { ...brief, ...updates },
    });
  };

  // Step 2 -> Step 3: Generate Outline (always starts unapproved!)
  const handleGenerateOutline = async () => {
    setWizardError(null);
    const cfgCheck = validateAndNormalizeArticleConfig(article.configuration);
    if (!cfgCheck.valid) {
      setWizardError(cfgCheck.errors[0]);
      return;
    }
    setGeneratingOutline(true);
    try {
      const data = await apiFetch<{ outline: ArticleOutline }>('/api/ai/articles/outline', {
        method: 'POST',
        body: JSON.stringify({
          configuration: cfgCheck.normalized,
          brief: article.brief,
        }),
        timeoutMs: 50_000,
      });

      const nextOutline: ArticleOutline = { ...data.outline, approved: false };
      const updated: SeoArticle = {
        ...article,
        configuration: cfgCheck.normalized,
        title: nextOutline.h1Title || article.title,
        outline: nextOutline,
        status: article.status === 'completed' ? 'completed' : article.brief ? 'brief_ready' : 'draft',
      };
      const saved = await onPersistArticle(updated, { silent: true });
      onUpdateLocalArticle(saved || updated);
      setStep(3);
      if (saved) {
        toast({
          title: 'Article outline generated',
          description: 'Review or customize the headings, then approve the outline to unlock generation.',
          variant: 'info',
        });
      } else {
        setWizardError(
          'Article outline was generated for this session, but saving to Firestore persistence failed.'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to generate article outline.';
      setWizardError(msg);
      toast({ title: 'Outline generation failed', description: msg, variant: 'error' });
    } finally {
      setGeneratingOutline(false);
    }
  };

  // Editing any outline property resets approved = false to enforce explicit review gate
  const patchOutline = (updates: Partial<ArticleOutline>, keepApproved = false) => {
    if (!outline) return;
    const nextOutline: ArticleOutline = {
      ...outline,
      ...updates,
      approved: keepApproved ? Boolean(updates.approved ?? outline.approved) : false,
    };
    onUpdateLocalArticle({
      ...article,
      title: updates.h1Title !== undefined ? updates.h1Title : article.title,
      outline: nextOutline,
      status:
        !nextOutline.approved && article.status === 'outline_approved'
          ? article.brief
            ? 'brief_ready'
            : 'draft'
          : article.status,
    });
  };

  const updateOutlineSection = (index: number, patch: Partial<ArticleOutlineSection>) => {
    if (!outline) return;
    const nextSections = outline.sections.map((sec, idx) => (idx === index ? { ...sec, ...patch } : sec));
    patchOutline({ sections: nextSections });
  };

  const moveOutlineSection = (index: number, direction: -1 | 1) => {
    if (!outline) return;
    const target = index + direction;
    if (target < 0 || target >= outline.sections.length) return;
    const next = [...outline.sections];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    patchOutline({ sections: next });
  };

  const addOutlineSection = () => {
    if (!outline) return;
    const newId = `sec_${Date.now().toString(36).slice(-5)}`;
    const next: ArticleOutlineSection = {
      id: newId,
      heading: `New Section ${outline.sections.length + 1}`,
      level: 'h2',
      subheadings: [],
      keyPoints: 'Explain practical takeaways and actionable details for readers.',
      estimatedWords: 250,
    };
    patchOutline({ sections: [...outline.sections, next] });
  };

  const removeOutlineSection = (index: number) => {
    if (!outline || outline.sections.length <= 2) return;
    patchOutline({ sections: outline.sections.filter((_, idx) => idx !== index) });
  };

  const handleApproveOutline = async () => {
    if (!outline) return;
    setWizardError(null);
    setSaving(true);
    try {
      const approvedOutline: ArticleOutline = {
        ...outline,
        approved: true,
        approvedAt: new Date().toISOString(),
      };
      const updated: SeoArticle = {
        ...article,
        title: approvedOutline.h1Title || article.title,
        outline: approvedOutline,
        status: article.status === 'completed' ? 'completed' : 'outline_approved',
      };
      const saved = await onPersistArticle(updated, { silent: true });
      if (!saved) {
        setWizardError(
          'Unable to save outline approval to Firestore persistence. Check permissions before continuing.'
        );
        return;
      }
      onUpdateLocalArticle(saved);
      toast({ title: 'Outline approved & locked for generation', variant: 'success' });
    } finally {
      setSaving(false);
    }
  };

  // Ordered generation stages for Step 4
  const generationStages = useMemo(() => {
    if (!outline) return [];
    return [
      { key: 'intro', stage: 'intro' as const, label: 'Opening Introduction', sectionId: undefined, targetWords: 160 },
      ...outline.sections.map((s) => ({
        key: s.id,
        stage: 'section' as const,
        label: s.heading,
        sectionId: s.id,
        targetWords: s.estimatedWords,
      })),
      {
        key: 'conclusion',
        stage: 'conclusion_and_meta' as const,
        label: 'Conclusion, FAQs & SEO Metadata',
        sectionId: undefined,
        targetWords: 200,
      },
    ];
  }, [outline]);

  const handleCancelGeneration = () => {
    abortControllerRef.current?.abort();
  };

  const runSequentialGeneration = async (resumeOnlyMissing = false) => {
    if (!outline || outline.approved !== true) {
      setWizardError('Approve the article outline in Step 3 before starting generation.');
      return;
    }

    setWizardError(null);
    setFailedStageKey(null);
    setIsGeneratingSections(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    let currentArticle: SeoArticle = { ...article };
    const sectionMap: Record<string, string> = resumeOnlyMissing
      ? { ...(article.generationProgress?.generatedSectionContents || {}) }
      : {};
    let nextMetadata: ArticleSeoMetadata = { ...article.seoMetadata };
    const total = generationStages.length;

    const getCompletedCount = () => generationStages.filter((st) => Boolean(sectionMap[st.key])).length;

    currentArticle = {
      ...currentArticle,
      status: currentArticle.content ? currentArticle.status : 'generating',
      generationProgress: {
        state: 'generating',
        completedSections: getCompletedCount(),
        totalSections: total,
        currentSectionHeading: generationStages[0]?.label,
        generatedSectionContents: sectionMap,
      },
    };
    onUpdateLocalArticle(currentArticle);

    try {
      const coveredSummaries: string[] = [];
      for (const stageItem of generationStages) {
        if (controller.signal.aborted) {
          throw new DOMException('Cancelled by user', 'AbortError');
        }

        if (resumeOnlyMissing && sectionMap[stageItem.key]) {
          coveredSummaries.push(stageItem.label);
          continue;
        }

        currentArticle = {
          ...currentArticle,
          generationProgress: {
            state: 'generating',
            completedSections: getCompletedCount(),
            totalSections: total,
            currentSectionHeading: stageItem.label,
            generatedSectionContents: { ...sectionMap },
          },
        };
        onUpdateLocalArticle(currentArticle);

        try {
          const response = await apiFetch<{
            stage: string;
            key: string;
            markdown?: string;
            conclusionMarkdown?: string;
            faqs?: Array<{ question: string; answer: string }>;
            seoTitle?: string;
            metaDescription?: string;
            slug?: string;
            suggestedExcerpt?: string;
          }>('/api/ai/articles/generate-section', {
            method: 'POST',
            signal: controller.signal,
            timeoutMs: 50_000,
            body: JSON.stringify({
              configuration: currentArticle.configuration,
              brief: currentArticle.brief,
              outline,
              stage: stageItem.stage,
              sectionId: stageItem.sectionId,
              previousSummary: coveredSummaries.join('; '),
            }),
          });

          if (stageItem.stage === 'conclusion_and_meta') {
            sectionMap.conclusion = response.conclusionMarkdown || '';
            if (Array.isArray(response.faqs) && response.faqs.length > 0) {
              const faqMd = response.faqs
                .map((f) => `### ${f.question}\n\n${f.answer}`)
                .join('\n\n');
              sectionMap.faq = `## Frequently Asked Questions\n\n${faqMd}`;
            }
            nextMetadata = {
              seoTitle: response.seoTitle || outline.h1Title,
              metaDescription: response.metaDescription || '',
              slug: slugifyText(response.slug || outline.h1Title),
              focusKeyword: currentArticle.configuration.primaryKeyword,
              suggestedExcerpt: response.suggestedExcerpt || '',
              relatedKeywords: [...currentArticle.configuration.secondaryKeywords],
              faqs: response.faqs || [],
            };
          } else {
            sectionMap[stageItem.key] = response.markdown || '';
            coveredSummaries.push(stageItem.label);
          }
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            const cancelledArticle: SeoArticle = {
              ...currentArticle,
              generationProgress: {
                state: 'cancelled',
                completedSections: getCompletedCount(),
                totalSections: total,
                currentSectionHeading: stageItem.label,
                generatedSectionContents: { ...sectionMap },
                lastError: 'Generation cancelled — completed sections were preserved.',
              },
            };
            onUpdateLocalArticle(cancelledArticle);
            await onPersistArticle(cancelledArticle, { silent: true });
            toast({ title: 'Generation cancelled', description: 'Completed sections have been preserved.', variant: 'info' });
            return;
          }

          setFailedStageKey(stageItem.key);
          const msg =
            err instanceof ApiRequestError
              ? err.message
              : err instanceof Error
              ? err.message
              : 'Section generation failed.';
          setWizardError(`Stopped at "${stageItem.label}": ${msg}`);

          const partialArticle: SeoArticle = {
            ...currentArticle,
            generationProgress: {
              state: 'partial',
              completedSections: getCompletedCount(),
              totalSections: total,
              currentSectionHeading: stageItem.label,
              generatedSectionContents: { ...sectionMap },
              lastError: msg,
            },
          };
          onUpdateLocalArticle(partialArticle);
          await onPersistArticle(partialArticle, { silent: true });
          toast({ title: 'Section generation paused', description: msg, variant: 'error' });
          return;
        }
      }

      // All sections completed -> assemble full markdown & SEO analysis
      const bodyWithoutH1 = assembleArticleMarkdown({
        outline,
        sectionContents: sectionMap,
        faqs: nextMetadata.faqs,
      });
      const fullMarkdown = `# ${outline.h1Title}\n\n${bodyWithoutH1}`.trim();
      const analysis = analyzeArticleSeo({
        title: outline.h1Title,
        content: fullMarkdown,
        configuration: currentArticle.configuration,
        seoMetadata: nextMetadata,
        outline,
        websiteUrl: selectedWebsite?.url,
      });

      const completedArticle: SeoArticle = {
        ...currentArticle,
        title: outline.h1Title,
        content: fullMarkdown,
        seoMetadata: nextMetadata,
        seoAnalysis: analysis,
        wordCount: analysis.wordCount,
        status: 'completed',
        generationProgress: {
          state: 'completed',
          completedSections: total,
          totalSections: total,
          generatedSectionContents: { ...sectionMap },
        },
      };
      const saved = await onPersistArticle(completedArticle, { silent: true });
      onUpdateLocalArticle(saved || completedArticle);
      if (saved) {
        toast({
          title: 'Full article generated!',
          description: `${analysis.wordCount.toLocaleString()} words ready for editing & SEO review.`,
          variant: 'success',
        });
      } else {
        setWizardError(
          'Article draft was generated in this session, but saving to Firestore failed. Export or copy your draft — changes are not persisted.'
        );
      }
    } finally {
      setIsGeneratingSections(false);
      abortControllerRef.current = null;
    }
  };

  const handleApplyPartialAndEdit = async () => {
    if (!outline) return;
    const sectionMap = article.generationProgress?.generatedSectionContents || {};
    const bodyWithoutH1 = assembleArticleMarkdown({
      outline,
      sectionContents: sectionMap,
      faqs: article.seoMetadata?.faqs || [],
    });
    const fullMarkdown = `# ${outline.h1Title}\n\n${bodyWithoutH1}`.trim();
    const analysis = analyzeArticleSeo({
      title: outline.h1Title,
      content: fullMarkdown,
      configuration: article.configuration,
      seoMetadata: article.seoMetadata,
      outline,
      websiteUrl: selectedWebsite?.url,
    });
    const nextArticle: SeoArticle = {
      ...article,
      title: outline.h1Title,
      content: fullMarkdown,
      seoAnalysis: analysis,
      wordCount: analysis.wordCount,
    };
    const saved = await onPersistArticle(nextArticle, { silent: true });
    onOpenEditor(saved || nextArticle);
  };

  const totalEstimatedOutlineWords = useMemo(
    () => (outline?.sections || []).reduce((sum, s) => sum + (s.estimatedWords || 0), 0) + 260,
    [outline]
  );

  const generatedContentsMap = article.generationProgress?.generatedSectionContents || {};
  const completedCount = generationStages.filter((st) => Boolean(generatedContentsMap[st.key])).length;

  return (
    <div className="space-y-6">
      {/* Top Bar & Step Progress */}
      <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBackToDashboard}
              disabled={isGeneratingSections}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>All Articles</span>
            </button>
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                {article.title || 'New SEO Article'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Primary keyword: <strong>{config.primaryKeyword || 'Not set yet'}</strong>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {article.content && article.content.trim().length > 0 && (
              <button
                type="button"
                onClick={() => onOpenEditor(article)}
                disabled={isGeneratingSections}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
              >
                <Edit3 className="h-3.5 w-3.5" />
                <span>Open Editor</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleSaveStepDraft}
              disabled={saving || isGeneratingSections}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              <span>Save Progress</span>
            </button>
          </div>
        </div>

        {/* 4-Step Stepper */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            { num: 1 as WizardStep, title: '1. Topic & Settings', unlocked: true },
            { num: 2 as WizardStep, title: '2. AI SEO Brief', unlocked: Boolean(brief) },
            { num: 3 as WizardStep, title: '3. Outline & Approval', unlocked: Boolean(outline) },
            {
              num: 4 as WizardStep,
              title: '4. Generate Article',
              unlocked: Boolean(outline?.approved),
            },
          ].map((item) => {
            const active = step === item.num;
            return (
              <button
                key={item.num}
                type="button"
                disabled={!item.unlocked || isGeneratingSections}
                onClick={() => item.unlocked && setStep(item.num)}
                className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs font-semibold transition-colors ${
                  active
                    ? 'border-indigo-600 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : item.unlocked
                    ? 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-200'
                    : 'border-slate-200 bg-white text-slate-400 cursor-not-allowed dark:border-slate-800 dark:bg-slate-900 dark:text-slate-600'
                }`}
              >
                <span className="truncate">{item.title}</span>
                {item.num === 4 && !outline?.approved ? <Lock className="h-3.5 w-3.5 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      {wizardError && <ErrorBanner message={wizardError} />}

      {/* STEP 1: Configuration */}
      {step === 1 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-800">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Step 1: Article Configuration
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Define the keyword, search intent, language, target audience, and editorial voice.
              </p>
            </div>
            {workspaceKeywords.length > 0 && (
              <button
                type="button"
                onClick={() => setShowKeywordPicker((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Pick from Keyword Research ({workspaceKeywords.length})</span>
                {showKeywordPicker ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>

          {showKeywordPicker && workspaceKeywords.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/60">
              <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-300">
                Click a keyword from your workspace to populate Primary Keyword:
              </p>
              <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
                {workspaceKeywords.map((item) => (
                  <button
                    key={`${item.source}:${item.keyword}`}
                    type="button"
                    onClick={() => {
                      patchConfig({
                        primaryKeyword: item.keyword,
                        topic: config.topic || item.keyword,
                        ...(item.country ? { country: item.country } : {}),
                        ...(item.language ? { language: item.language } : {}),
                      });
                      setShowKeywordPicker(false);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:border-indigo-400 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    <span className="font-medium">{item.keyword}</span>
                    <span className="text-[10px] text-slate-400">({item.source})</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Target Website (Optional — unlocks internal link suggestions)
              </label>
              <select
                value={config.websiteId || ''}
                onChange={(e) => patchConfig({ websiteId: e.target.value || null })}
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="">None / Standalone Article</option>
                {websites.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.domain})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Primary Target Keyword <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={config.primaryKeyword}
                onChange={(e) => patchConfig({ primaryKeyword: e.target.value })}
                placeholder="e.g., technical seo checklist for ecommerce"
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Article Topic / Working Angle <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={config.topic}
                onChange={(e) => patchConfig({ topic: e.target.value })}
                placeholder="e.g., Step-by-step ecommerce technical SEO audit guide for store owners"
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Target Audience
              </label>
              <input
                type="text"
                value={config.targetAudience}
                onChange={(e) => patchConfig({ targetAudience: e.target.value })}
                placeholder="e.g., Shopify & WooCommerce store managers looking to grow organic traffic"
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Article Format / Type
              </label>
              <select
                value={config.articleType}
                onChange={(e) => patchConfig({ articleType: e.target.value as ArticleConfiguration['articleType'] })}
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {ARTICLE_TYPE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label} — {o.description}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Search Intent
                </label>
                <select
                  value={config.searchIntent}
                  onChange={(e) =>
                    patchConfig({ searchIntent: e.target.value as ArticleConfiguration['searchIntent'] })
                  }
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {ARTICLE_SEARCH_INTENT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Writing Tone
                </label>
                <select
                  value={config.tone}
                  onChange={(e) => patchConfig({ tone: e.target.value as ArticleConfiguration['tone'] })}
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {ARTICLE_TONE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Target Country
                </label>
                <select
                  value={config.country}
                  onChange={(e) => patchConfig({ country: e.target.value })}
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {ARTICLE_COUNTRY_OPTIONS.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Language
                </label>
                <select
                  value={config.language}
                  onChange={(e) => patchConfig({ language: e.target.value })}
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {ARTICLE_LANGUAGE_OPTIONS.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Word Target
                </label>
                <input
                  type="number"
                  min={300}
                  max={10000}
                  step={100}
                  value={config.targetWordCount}
                  onChange={(e) => patchConfig({ targetWordCount: Number(e.target.value) || 1500 })}
                  className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Secondary Keywords (comma separated)
              </label>
              <div className="mt-1.5 flex gap-2">
                <input
                  type="text"
                  value={secondaryInput}
                  onChange={(e) => setSecondaryInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddSecondaryKeywords();
                    }
                  }}
                  placeholder="Add keywords and press Enter or Add..."
                  className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <button
                  type="button"
                  onClick={handleAddSecondaryKeywords}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  Add
                </button>
              </div>
              {config.secondaryKeywords.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {config.secondaryKeywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    >
                      {kw}
                      <button
                        type="button"
                        onClick={() =>
                          patchConfig({
                            secondaryKeywords: config.secondaryKeywords.filter((k) => k !== kw),
                          })
                        }
                        className="text-slate-400 hover:text-red-500"
                        aria-label={`Remove ${kw}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Brand Voice / Positioning Notes (Optional)
              </label>
              <textarea
                rows={2}
                value={config.brandVoice || ''}
                onChange={(e) => patchConfig({ brandVoice: e.target.value })}
                placeholder="e.g., Clear, direct advice without hype; mention practical examples for mid-sized online stores."
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Additional Editorial Instructions (Optional)
              </label>
              <textarea
                rows={2}
                value={config.additionalInstructions || ''}
                onChange={(e) => patchConfig({ additionalInstructions: e.target.value })}
                placeholder="e.g., Avoid generic fluff, include a comparison table, address common beginner mistakes."
                className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            {brief && (
              <button
                type="button"
                onClick={() => setStep(2)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <span>View Existing Brief</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={handleGenerateBrief}
              disabled={generatingBrief}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {generatingBrief ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              <span>{generatingBrief ? 'Generating SEO Brief...' : brief ? 'Regenerate SEO Brief' : 'Generate AI SEO Brief'}</span>
            </button>
          </div>
        </div>
      )}

      {/* STEP 2: AI SEO Content Brief */}
      {step === 2 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-800">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Step 2: SEO Content Brief
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Inspect and refine AI editorial strategy before generating your structured outline.
              </p>
            </div>
            <button
              type="button"
              onClick={handleGenerateBrief}
              disabled={generatingBrief}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              {generatingBrief ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              <span>Regenerate Brief</span>
            </button>
          </div>

          {!brief ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-700">
              <p className="text-xs text-slate-500 dark:text-slate-400">No SEO Content Brief generated yet.</p>
              <button
                type="button"
                onClick={handleGenerateBrief}
                disabled={generatingBrief}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Generate AI SEO Brief</span>
              </button>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex items-start gap-2.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs text-indigo-950 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <span className="font-semibold">AI Editorial Strategy Recommendation:</span>{' '}
                  {brief.aiNotice}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Search Intent Analysis
                  </label>
                  <textarea
                    rows={3}
                    value={brief.searchIntentAnalysis}
                    onChange={(e) => patchBrief({ searchIntentAnalysis: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Recommended Editorial Angle
                  </label>
                  <textarea
                    rows={3}
                    value={brief.recommendedAngle}
                    onChange={(e) => patchBrief({ recommendedAngle: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Target Audience Needs (one per line)
                  </label>
                  <textarea
                    rows={4}
                    value={brief.targetAudienceNeeds.join('\n')}
                    onChange={(e) =>
                      patchBrief({
                        targetAudienceNeeds: e.target.value
                          .split('\n')
                          .map((l) => l.trim())
                          .filter(Boolean),
                      })
                    }
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Key Questions to Answer (one per line)
                  </label>
                  <textarea
                    rows={4}
                    value={brief.importantQuestions.join('\n')}
                    onChange={(e) =>
                      patchBrief({
                        importantQuestions: e.target.value
                          .split('\n')
                          .map((l) => l.trim())
                          .filter(Boolean),
                      })
                    }
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Supporting &amp; Semantic Keywords
                  </label>
                  <div className="mt-2 flex gap-2">
                    <input
                      type="text"
                      value={supportingKwInput}
                      onChange={(e) => setSupportingKwInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && supportingKwInput.trim()) {
                          e.preventDefault();
                          patchBrief({
                            supportingKeywords: [...brief.supportingKeywords, supportingKwInput.trim()],
                          });
                          setSupportingKwInput('');
                        }
                      }}
                      placeholder="Add supporting keyword..."
                      className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (!supportingKwInput.trim()) return;
                        patchBrief({
                          supportingKeywords: [...brief.supportingKeywords, supportingKwInput.trim()],
                        });
                        setSupportingKwInput('');
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800"
                    >
                      Add
                    </button>
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {brief.supportingKeywords.map((kw) => (
                      <span
                        key={kw}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        {kw}
                        <button
                          type="button"
                          onClick={() =>
                            patchBrief({
                              supportingKeywords: brief.supportingKeywords.filter((k) => k !== kw),
                            })
                          }
                          className="text-slate-400 hover:text-red-500"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    {brief.semanticKeywords.map((kw) => (
                      <span
                        key={`sem-${kw}`}
                        className="rounded border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-300"
                      >
                        {kw}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <Link2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      Verified Internal Link Opportunities
                    </span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Recommended length: ~{brief.recommendedWordCount.toLocaleString()} words
                    </span>
                  </div>
                  {brief.internalLinkingOpportunities.length > 0 ? (
                    <ul className="mt-2.5 space-y-2">
                      {brief.internalLinkingOpportunities.map((opp) => (
                        <li
                          key={opp.targetUrl}
                          className="rounded-lg border border-slate-200 bg-white p-2.5 text-xs dark:border-slate-800 dark:bg-slate-900"
                        >
                          <div className="font-semibold text-slate-800 dark:text-slate-200">
                            Anchor: "{opp.anchorSuggestion}"
                          </div>
                          <div className="truncate text-[11px] text-indigo-600 dark:text-indigo-400">
                            {opp.targetUrl}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{opp.reason}</p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400">
                      {catalogCandidates.length > 0
                        ? `${catalogCandidates.length} verified URLs are available in your website catalog and can be inserted directly inside the Article Editor.`
                        : 'No verified WordPress pages or crawl URLs linked yet. Import WordPress content or run a Website Audit crawl to unlock verified internal link targets.'}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setStep(1)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to Configuration</span>
            </button>
            <div className="flex items-center gap-3">
              {outline && (
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <span>View Existing Outline</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={handleGenerateOutline}
                disabled={generatingOutline}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {generatingOutline ? <Loader2 className="h-4 w-4 animate-spin" /> : <ListChecks className="h-4 w-4" />}
                <span>
                  {generatingOutline
                    ? 'Generating Outline...'
                    : outline
                    ? 'Regenerate Article Outline'
                    : 'Generate Article Outline'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STEP 3: Editable Outline + Mandatory Approval Gate */}
      {step === 3 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-800">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Step 3: Interactive Article Outline &amp; Approval
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Edit, reorder, add, or remove sections before approving. Any edit requires re-approval before generation.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Est. Total: <strong>{totalEstimatedOutlineWords.toLocaleString()} words</strong>
              </span>
              <button
                type="button"
                onClick={handleGenerateOutline}
                disabled={generatingOutline}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {generatingOutline ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                <span>Regenerate Outline</span>
              </button>
            </div>
          </div>

          {!outline ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-700">
              <p className="text-xs text-slate-500 dark:text-slate-400">No article outline generated yet.</p>
              <button
                type="button"
                onClick={handleGenerateOutline}
                disabled={generatingOutline}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <ListChecks className="h-3.5 w-3.5" />
                <span>Generate Article Outline</span>
              </button>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Approval Status Banner */}
              <div
                className={`flex flex-col justify-between gap-3 rounded-xl border p-4 sm:flex-row sm:items-center ${
                  outline.approved
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200'
                    : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200'
                }`}
              >
                <div className="flex items-start gap-2.5 text-xs">
                  {outline.approved ? (
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  )}
                  <div>
                    <p className="font-semibold">
                      {outline.approved
                        ? 'Outline Approved — Full Article Generation Unlocked'
                        : 'Approval Required Before Full Generation'}
                    </p>
                    <p className="mt-0.5 opacity-90">
                      {outline.approved
                        ? 'This outline structure is approved. Proceed to Step 4 to draft each section sequentially.'
                        : 'Review H1 title, section headings, key points, and FAQs below, then click "Approve Outline" to unlock full generation.'}
                    </p>
                  </div>
                </div>
                {!outline.approved && (
                  <button
                    type="button"
                    onClick={handleApproveOutline}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                    <span>Approve Outline</span>
                  </button>
                )}
              </div>

              {/* H1 Title & Intro Plan */}
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Article H1 Title
                  </label>
                  <input
                    type="text"
                    value={outline.h1Title}
                    onChange={(e) => patchOutline({ h1Title: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Introduction Plan
                  </label>
                  <textarea
                    rows={2}
                    value={outline.introductionPlan}
                    onChange={(e) => patchOutline({ introductionPlan: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Sections Editor */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                    Body Sections ({outline.sections.length})
                  </h4>
                  <button
                    type="button"
                    onClick={addOutlineSection}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add Section</span>
                  </button>
                </div>

                {outline.sections.map((section, idx) => (
                  <div
                    key={section.id}
                    className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3 dark:border-slate-800 dark:bg-slate-950/50"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={section.level}
                        onChange={(e) =>
                          updateOutlineSection(idx, { level: e.target.value as 'h2' | 'h3' })
                        }
                        aria-label={`Heading level for section ${idx + 1}`}
                        className="rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold uppercase text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                      >
                        <option value="h2">H2</option>
                        <option value="h3">H3</option>
                      </select>

                      <input
                        type="text"
                        value={section.heading}
                        onChange={(e) => updateOutlineSection(idx, { heading: e.target.value })}
                        className="min-w-[200px] flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />

                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={60}
                          max={2500}
                          step={50}
                          value={section.estimatedWords}
                          onChange={(e) =>
                            updateOutlineSection(idx, {
                              estimatedWords: Number(e.target.value) || 250,
                            })
                          }
                          aria-label={`Estimated words for section ${idx + 1}`}
                          className="w-20 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                        />
                        <span className="text-[11px] text-slate-500">words</span>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => moveOutlineSection(idx, -1)}
                          disabled={idx === 0}
                          aria-label="Move section up"
                          className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveOutlineSection(idx, 1)}
                          disabled={idx === outline.sections.length - 1}
                          aria-label="Move section down"
                          className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeOutlineSection(idx)}
                          disabled={outline.sections.length <= 2}
                          aria-label="Remove section"
                          className="rounded-md border border-slate-200 bg-white p-1.5 text-red-600 hover:bg-red-50 disabled:opacity-30 dark:border-slate-700 dark:bg-slate-900 dark:text-red-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Key Points &amp; Angle
                        </label>
                        <textarea
                          rows={2}
                          value={section.keyPoints}
                          onChange={(e) => updateOutlineSection(idx, { keyPoints: e.target.value })}
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Subheadings (H3, comma or line separated)
                        </label>
                        <textarea
                          rows={2}
                          value={section.subheadings.join('\n')}
                          onChange={(e) =>
                            updateOutlineSection(idx, {
                              subheadings: e.target.value
                                .split(/\n|,/)
                                .map((s) => s.trim())
                                .filter(Boolean),
                            })
                          }
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Conclusion & FAQs */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Conclusion Plan
                  </label>
                  <textarea
                    rows={3}
                    value={outline.conclusionPlan}
                    onChange={(e) => patchOutline({ conclusionPlan: e.target.value })}
                    className="mt-1.5 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Planned FAQs ({outline.faqs.length})
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        patchOutline({
                          faqs: [...outline.faqs, { question: 'New reader question?', answerFocus: '' }],
                        })
                      }
                      className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      + Add FAQ
                    </button>
                  </div>
                  <div className="mt-1.5 space-y-2 max-h-40 overflow-y-auto">
                    {outline.faqs.map((faq, fIdx) => (
                      <div key={fIdx} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={faq.question}
                          onChange={(e) =>
                            patchOutline({
                              faqs: outline.faqs.map((f, i) =>
                                i === fIdx ? { ...f, question: e.target.value } : f
                              ),
                            })
                          }
                          className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            patchOutline({ faqs: outline.faqs.filter((_, i) => i !== fIdx) })
                          }
                          className="text-xs text-red-500 hover:text-red-700"
                          aria-label="Remove FAQ"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setStep(2)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to SEO Brief</span>
            </button>
            <div className="flex items-center gap-3">
              {outline && !outline.approved && (
                <button
                  type="button"
                  onClick={handleApproveOutline}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Approve Outline &amp; Unlock Generation</span>
                </button>
              )}
              <button
                type="button"
                disabled={!outline?.approved}
                onClick={() => setStep(4)}
                title={
                  outline?.approved
                    ? 'Proceed to full article generation'
                    : 'Approve the outline first to unlock full generation'
                }
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {!outline?.approved ? <Lock className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
                <span>Proceed to Full Generation</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STEP 4: Sequential Section-by-Section Full Article Generation */}
      {step === 4 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-6 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-800">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-slate-100">
                Step 4: Section-by-Section Article Generation
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Drafts each section sequentially for depth and factual accuracy. Completed sections are preserved if paused or cancelled.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {isGeneratingSections ? (
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-red-300 bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
                >
                  <StopCircle className="h-4 w-4" />
                  <span>Cancel Generation</span>
                </button>
              ) : (
                <>
                  {completedCount > 0 && completedCount < generationStages.length && (
                    <button
                      type="button"
                      disabled={!outline?.approved}
                      onClick={() => runSequentialGeneration(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-40"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Resume Remaining ({generationStages.length - completedCount})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!outline?.approved}
                    onClick={() => runSequentialGeneration(false)}
                    className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
                  >
                    <Sparkles className="h-4 w-4" />
                    <span>
                      {completedCount === generationStages.length && generationStages.length > 0
                        ? 'Regenerate All Sections'
                        : 'Start Full Article Generation'}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Progress Bar */}
          {generationStages.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-300">
                  {isGeneratingSections
                    ? `Writing: ${article.generationProgress?.currentSectionHeading || '...'}`
                    : `Completed ${completedCount} of ${generationStages.length} section stages`}
                </span>
                <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                  {Math.round((completedCount / generationStages.length) * 100)}%
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div
                  className="h-full rounded-full bg-indigo-600 transition-all duration-300"
                  style={{ width: `${Math.round((completedCount / generationStages.length) * 100)}%` }}
                />
              </div>
            </div>
          )}

          {/* Section Stage Checklist */}
          <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
            {generationStages.map((stageItem) => {
              const sectionText = generatedContentsMap[stageItem.key];
              const isDone = Boolean(sectionText);
              const isCurrent =
                isGeneratingSections &&
                article.generationProgress?.currentSectionHeading === stageItem.label &&
                !isDone;
              const isFailed = failedStageKey === stageItem.key;
              const words = sectionText ? sectionText.trim().split(/\s+/).filter(Boolean).length : 0;

              return (
                <div key={stageItem.key} className="flex items-center justify-between gap-4 px-4 py-3 text-xs">
                  <div className="flex min-w-0 items-center gap-3">
                    {isDone ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : isCurrent ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-indigo-600 dark:text-indigo-400" />
                    ) : isFailed ? (
                      <AlertTriangle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                    ) : (
                      <FileText className="h-4 w-4 shrink-0 text-slate-400" />
                    )}
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-slate-800 dark:text-slate-200">
                        {stageItem.label}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {isDone
                          ? `Generated (${words.toLocaleString()} words)`
                          : isCurrent
                          ? 'Generating via Gemini...'
                          : isFailed
                          ? 'Failed — click Resume Remaining to retry'
                          : `Target ~${stageItem.targetWords} words`}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setStep(3)}
              disabled={isGeneratingSections}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to Outline</span>
            </button>

            <div className="flex items-center gap-3">
              {completedCount > 0 && completedCount < generationStages.length && !isGeneratingSections && (
                <button
                  type="button"
                  onClick={handleApplyPartialAndEdit}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  <span>Assemble Partial Draft &amp; Open Editor</span>
                </button>
              )}

              {article.content && article.content.trim().length > 0 && !isGeneratingSections && (
                <button
                  type="button"
                  onClick={() => onOpenEditor(article)}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-emerald-700"
                >
                  <Edit3 className="h-4 w-4" />
                  <span>Open in SEO Editor</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

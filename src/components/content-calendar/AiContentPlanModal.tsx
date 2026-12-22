import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Database,
  Info,
  Loader2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  ARTICLE_LANGUAGE_OPTIONS,
  ARTICLE_TYPE_OPTIONS,
} from '../../lib/articleWriter';
import {
  CALENDAR_PRIORITY_OPTIONS,
  getTodayIsoDate,
} from '../../lib/contentCalendar';
import { apiFetch } from '../../lib/apiClient';
import type {
  AiContentPlanDurationPreset,
  AiContentPlanResponse,
  AiContentPlanSuggestion,
  ArticleType,
  CalendarPriority,
  ContentCalendarItem,
  Website,
} from '../../types';

interface AiContentPlanModalProps {
  isOpen: boolean;
  websites: Website[];
  selectedWebsiteId: string;
  onClose: () => void;
  onSavedItems: (createdItems: ContentCalendarItem[]) => void;
  onPermissionError: (msg: string) => void;
}

export function AiContentPlanModal({
  isOpen,
  websites,
  selectedWebsiteId,
  onClose,
  onSavedItems,
  onPermissionError,
}: AiContentPlanModalProps) {
  const [preset, setPreset] = useState<AiContentPlanDurationPreset>('14d');
  const [customDays, setCustomDays] = useState(21);
  const [websiteId, setWebsiteId] = useState<string>(
    selectedWebsiteId !== 'all' ? selectedWebsiteId : ''
  );
  const [startDate, setStartDate] = useState(getTodayIsoDate());
  const [niche, setNiche] = useState('');
  const [targetAudience, setTargetAudience] = useState(
    'Decision makers and practitioners researching practical solutions'
  );
  const [goals, setGoals] = useState(
    'Build topical authority, address technical/content gaps, and capture commercial & informational search demand'
  );
  const [country, setCountry] = useState('US');
  const [language, setLanguage] = useState('en');
  const [publishingFrequencyPerWeek, setPublishingFrequencyPerWeek] = useState(3);
  const [contentTypes, setContentTypes] = useState<ArticleType[]>([
    'blog_post',
    'how_to_guide',
    'product_comparison',
  ]);
  const [additionalContext, setAdditionalContext] = useState('');

  const [generating, setGenerating] = useState(false);
  const [savingBatch, setSavingBatch] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<AiContentPlanResponse | null>(null);
  const [suggestions, setSuggestions] = useState<AiContentPlanSuggestion[]>([]);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setPlan(null);
    setSuggestions([]);
    const defaultSiteId = selectedWebsiteId !== 'all' ? selectedWebsiteId : '';
    setWebsiteId(defaultSiteId);
    const site = websites.find((w) => w.id === defaultSiteId);
    if (site && !niche) {
      setNiche(site.industry || site.name || site.domain);
    }
  }, [isOpen, selectedWebsiteId, websites]);

  if (!isOpen) return null;

  const durationDays =
    preset === '7d'
      ? 7
      : preset === '14d'
      ? 14
      : preset === '30d'
      ? 30
      : Math.max(3, Math.min(90, Math.round(customDays || 21)));

  const toggleContentType = (t: ArticleType) => {
    setContentTypes((prev) => {
      if (prev.includes(t)) {
        return prev.length > 1 ? prev.filter((item) => item !== t) : prev;
      }
      return [...prev, t];
    });
  };

  const handleGeneratePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setGenerating(true);
    try {
      const resp = await apiFetch<{ plan: AiContentPlanResponse }>('/api/ai/calendar/plan', {
        method: 'POST',
        body: JSON.stringify({
          websiteId: websiteId || null,
          durationDays,
          startDate,
          niche: niche.trim() || 'SEO Content Growth',
          targetAudience: targetAudience.trim(),
          country: country.trim().toUpperCase() || 'US',
          language,
          goals: goals.trim(),
          publishingFrequencyPerWeek,
          contentTypes,
          additionalContext: additionalContext.trim(),
        }),
      });
      setPlan(resp.plan);
      setSuggestions(resp.plan.suggestions || []);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to generate AI content plan.';
      setError(msg);
    } finally {
      setGenerating(false);
    }
  };

  const updateSuggestion = (
    tempId: string,
    patch: Partial<AiContentPlanSuggestion>
  ) => {
    setSuggestions((prev) =>
      prev.map((s) => (s.tempId === tempId ? { ...s, ...patch } : s))
    );
  };

  const removeSuggestion = (tempId: string) => {
    setSuggestions((prev) => prev.filter((s) => s.tempId !== tempId));
  };

  const selectedSuggestions = suggestions.filter((s) => s.selected);

  const handleSaveSelected = async () => {
    if (selectedSuggestions.length === 0) return;
    setError(null);
    setSavingBatch(true);

    try {
      const payloadItems = selectedSuggestions.map((s) => ({
        websiteId: websiteId || null,
        title: s.title,
        description: [s.description, s.recommendedAngle ? `Angle: ${s.recommendedAngle}` : '']
          .filter(Boolean)
          .join('\n\n'),
        primaryKeyword: s.primaryKeyword,
        secondaryKeywords: s.secondaryKeywords,
        contentType: s.contentType,
        targetWordCount: s.targetWordCount,
        language,
        country: country.trim().toUpperCase() || 'US',
        searchIntent: s.searchIntent,
        priority: s.priority,
        status: 'Planned' as const,
        plannedDate: s.recommendedDate,
        deadlineDate: null,
        editorialNotes: '',
        clusterName: s.clusterName,
        origin: 'ai_plan' as const,
        sourceNotice: `${s.telemetryBasis}. ${plan?.dataNotice || ''}`.slice(0, 490),
      }));

      const resp = await apiFetch<{
        createdItems: ContentCalendarItem[];
        failedItems?: Array<{ error: string }>;
      }>('/api/calendar/batch', {
        method: 'POST',
        body: JSON.stringify({ items: payloadItems }),
      });

      if (resp.createdItems?.length) {
        onSavedItems(resp.createdItems);
        onClose();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save selected plan items.';
      setError(msg);
      if (/permission/i.test(msg)) {
        onPermissionError(msg);
      }
    } finally {
      setSavingBatch(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ai-plan-modal-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-950/50 dark:text-indigo-400">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="ai-plan-modal-title"
                className="font-display text-base font-bold text-slate-900 dark:text-white"
              >
                AI SEO Content Plan Generator
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Uses your saved audits, crawls, keyword research, and Search Console data when available. Review and edit before saving.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="Close AI Content Plan dialog"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
            >
              {error}
            </div>
          )}

          {/* Step 1: Configuration Form */}
          <form onSubmit={handleGeneratePlan} className="space-y-4">
            <div>
              <span className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Plan Duration
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { id: '7d', label: '7 Days' },
                    { id: '14d', label: '14 Days' },
                    { id: '30d', label: '30 Days' },
                    { id: 'custom', label: 'Custom Duration' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setPreset(opt.id)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                      preset === opt.id
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
                {preset === 'custom' && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      aria-label="Custom plan days"
                      min={3}
                      max={90}
                      value={customDays}
                      onChange={(e) => setCustomDays(Number(e.target.value) || 21)}
                      className="w-20 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                    <span className="text-xs text-slate-500">days (3–90)</span>
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Website
                </label>
                <select
                  value={websiteId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setWebsiteId(nextId);
                    const matched = websites.find((w) => w.id === nextId);
                    if (matched && !niche.trim()) {
                      setNiche(matched.industry || matched.name || matched.domain);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                >
                  <option value="">All / General Strategy</option>
                  {websites.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.domain})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Plan Start Date
                </label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Publishing Frequency / Week
                </label>
                <select
                  value={publishingFrequencyPerWeek}
                  onChange={(e) => setPublishingFrequencyPerWeek(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                >
                  {[1, 2, 3, 4, 5, 7].map((freq) => (
                    <option key={freq} value={freq}>
                      {freq} article{freq > 1 ? 's' : ''} / week
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Niche / Topic Focus
                </label>
                <input
                  type="text"
                  value={niche}
                  onChange={(e) => setNiche(e.target.value)}
                  placeholder="e.g., B2B SaaS Onboarding & Analytics"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Country
                </label>
                <input
                  type="text"
                  value={country}
                  maxLength={8}
                  onChange={(e) => setCountry(e.target.value.toUpperCase())}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 uppercase dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Language
                </label>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                >
                  {ARTICLE_LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-3">
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Target Audience & SEO Goals
                </label>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    type="text"
                    value={targetAudience}
                    onChange={(e) => setTargetAudience(e.target.value)}
                    placeholder="Target audience"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                  <input
                    type="text"
                    value={goals}
                    onChange={(e) => setGoals(e.target.value)}
                    placeholder="Primary SEO content goals"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                </div>
              </div>

              <div className="sm:col-span-3">
                <span className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Content Types to Include
                </span>
                <div className="flex flex-wrap gap-2">
                  {ARTICLE_TYPE_OPTIONS.map((opt) => {
                    const active = contentTypes.includes(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => toggleContentType(opt.value)}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                          active
                            ? 'border-indigo-600 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-950/50 dark:text-indigo-300'
                            : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
                        }`}
                      >
                        {active && <Check className="h-3 w-3" />}
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="sm:col-span-3">
                <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Additional Focus Notes (Optional)
                </label>
                <input
                  type="text"
                  value={additionalContext}
                  onChange={(e) => setAdditionalContext(e.target.value)}
                  placeholder="Seasonal launches, product categories to prioritize, or topics to exclude..."
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="submit"
                disabled={generating || savingBatch}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {generating ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Generating {durationDays}-Day Plan...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    Generate {durationDays}-Day AI Content Plan
                  </>
                )}
              </button>
            </div>
          </form>

          {/* Step 2: Review, Edit & Select Suggestions */}
          {plan && (
            <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-300">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                    <Database className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>
                      {plan.telemetrySourcesUsed.length > 0
                        ? `Grounded in ${plan.telemetrySourcesUsed.join(' · ')}`
                        : 'AI Editorial Strategy Only'}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500">Model: {plan.modelUsed}</span>
                </div>
                <p className="mt-1 flex items-start gap-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>{plan.dataNotice}</span>
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
                  Review Suggested Schedule ({selectedSuggestions.length} of {suggestions.length} selected)
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSuggestions((prev) => prev.map((s) => ({ ...s, selected: true })))
                    }
                    className="rounded border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setSuggestions((prev) => prev.map((s) => ({ ...s, selected: false })))
                    }
                    className="rounded border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Reject All
                  </button>
                </div>
              </div>

              <div className="space-y-2.5">
                {suggestions.map((s) => (
                  <div
                    key={s.tempId}
                    className={`rounded-lg border p-3 transition-colors ${
                      s.selected
                        ? 'border-indigo-200 bg-white dark:border-indigo-900/50 dark:bg-slate-900'
                        : 'border-slate-200 bg-slate-50/70 opacity-70 dark:border-slate-800 dark:bg-slate-950/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <label className="flex flex-1 items-start gap-2.5">
                        <input
                          type="checkbox"
                          checked={s.selected}
                          onChange={(e) =>
                            updateSuggestion(s.tempId, { selected: e.target.checked })
                          }
                          aria-label={`Select suggestion ${s.title}`}
                          className="mt-1 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div className="flex-1 space-y-2">
                          <input
                            type="text"
                            aria-label="Edit suggestion title"
                            value={s.title}
                            onChange={(e) =>
                              updateSuggestion(s.tempId, { title: e.target.value })
                            }
                            className="w-full rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                          />

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                            <input
                              type="text"
                              aria-label="Edit suggestion primary keyword"
                              value={s.primaryKeyword}
                              onChange={(e) =>
                                updateSuggestion(s.tempId, { primaryKeyword: e.target.value })
                              }
                              placeholder="Primary keyword"
                              className="rounded border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            />
                            <input
                              type="date"
                              aria-label="Edit suggestion planned date"
                              value={s.recommendedDate}
                              onChange={(e) =>
                                updateSuggestion(s.tempId, { recommendedDate: e.target.value })
                              }
                              className="rounded border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            />
                            <select
                              aria-label="Edit suggestion priority"
                              value={s.priority}
                              onChange={(e) =>
                                updateSuggestion(s.tempId, {
                                  priority: e.target.value as CalendarPriority,
                                })
                              }
                              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            >
                              {CALENDAR_PRIORITY_OPTIONS.map((p) => (
                                <option key={p.value} value={p.value}>
                                  {p.label}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="Edit suggestion content type"
                              value={s.contentType}
                              onChange={(e) =>
                                updateSuggestion(s.tempId, {
                                  contentType: e.target.value as ArticleType,
                                })
                              }
                              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                            >
                              {ARTICLE_TYPE_OPTIONS.map((t) => (
                                <option key={t.value} value={t.value}>
                                  {t.label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>Intent: {s.searchIntent}</span>
                            {s.clusterName && <span>· Cluster: {s.clusterName}</span>}
                            <span>· ~{s.targetWordCount} words</span>
                            <span className="text-indigo-600 dark:text-indigo-400">
                              · {s.telemetryBasis}
                            </span>
                          </div>

                          {s.duplicateWarning && (
                            <p className="flex items-center gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              {s.duplicateWarning}
                            </p>
                          )}
                        </div>
                      </label>

                      <button
                        type="button"
                        onClick={() => removeSuggestion(s.tempId)}
                        aria-label={`Reject ${s.title}`}
                        className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/30 dark:hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <button
            type="button"
            disabled={generating || savingBatch}
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            Close
          </button>

          {plan && (
            <button
              type="button"
              disabled={savingBatch || selectedSuggestions.length === 0}
              onClick={handleSaveSelected}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
            >
              {savingBatch ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Saving to Calendar...
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Save Selected to Calendar ({selectedSuggestions.length})
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Edit3,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  COPILOT_MODULE_LABELS,
  COPILOT_VERIFICATION_META,
  exportActionPlanToMarkdown,
} from '../../lib/copilot';
import type {
  CopilotActionEffort,
  CopilotActionModuleTarget,
  CopilotActionPlanItem,
  CopilotActionPriority,
  CopilotModuleAction,
} from '../../types';

interface CopilotActionPlanPanelProps {
  messageId: string;
  items: CopilotActionPlanItem[];
  websiteName?: string;
  saving?: boolean;
  onSavePlan: (messageId: string, nextItems: CopilotActionPlanItem[]) => Promise<void>;
  onRequestModuleLaunch: (action: CopilotModuleAction) => void;
  onCopySuccess?: (msg: string) => void;
}

const PRIORITY_TONES: Record<CopilotActionPriority, string> = {
  Critical: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900',
  High: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900',
  Medium: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-900',
  Low: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

const PRIORITY_OPTIONS: CopilotActionPriority[] = ['Critical', 'High', 'Medium', 'Low'];
const EFFORT_OPTIONS: CopilotActionEffort[] = ['Low', 'Medium', 'High'];
const MODULE_OPTIONS = Object.keys(COPILOT_MODULE_LABELS) as CopilotActionModuleTarget[];

export function CopilotActionPlanPanel({
  messageId,
  items,
  websiteName,
  saving = false,
  onSavePlan,
  onRequestModuleLaunch,
  onCopySuccess,
}: CopilotActionPlanPanelProps) {
  const [editing, setEditing] = useState(false);
  const [draftItems, setDraftItems] = useState<CopilotActionPlanItem[]>(items);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!editing) {
      setDraftItems(items);
    }
  }, [items, editing]);

  if (items.length === 0 && !editing) return null;

  const handleCopyMarkdown = async () => {
    const md = exportActionPlanToMarkdown(editing ? draftItems : items, { websiteName });
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
      }
      setCopied(true);
      onCopySuccess?.('Action plan copied as Markdown.');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      onCopySuccess?.('Markdown ready (clipboard unavailable in this preview).');
    }
  };

  const handleSave = async () => {
    await onSavePlan(messageId, draftItems.filter((it) => it.title.trim().length > 0));
    setEditing(false);
  };

  const handleAddRow = () => {
    setDraftItems((prev) => [
      ...prev,
      {
        id: `step_${Date.now().toString(36)}`,
        title: 'New SEO task',
        explanation: 'Review metrics and execute within target RankPilot module.',
        evidence: 'User-added action item',
        verificationType: 'ai_analysis',
        priority: 'Medium',
        estimatedEffort: 'Medium',
        expectedBenefit: 'Supports organic performance',
        targetUrlOrKeyword: '',
        suggestedDeadline: 'Next 7 days',
        targetModule: 'website-audit',
        actionLabel: 'Open Website Audit',
      },
    ]);
  };

  const updateItem = (idx: number, patch: Partial<CopilotActionPlanItem>) => {
    setDraftItems((prev) =>
      prev.map((row, i) => (i === idx ? { ...row, ...patch } : row))
    );
  };

  const removeItem = (idx: number) => {
    setDraftItems((prev) => prev.filter((_, i) => i !== idx));
  };

  return (
    <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-800/40">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 dark:border-slate-700">
        <div>
          <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Structured SEO Action Plan ({editing ? draftItems.length : items.length})
          </h4>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Advisory workflow — launches require your confirmation inside the target module.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyMarkdown}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? 'Copied' : 'Copy Plan'}</span>
          </button>

          {!editing ? (
            <button
              type="button"
              onClick={() => {
                setDraftItems(items);
                setEditing(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Edit3 className="h-3 w-3" />
              <span>Edit Plan</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleAddRow}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              >
                <Plus className="h-3 w-3" />
                <span>Add Item</span>
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <Save className="h-3 w-3" />
                <span>{saving ? 'Saving...' : 'Save Plan'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraftItems(items);
                  setEditing(false);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                <X className="h-3 w-3" />
                <span>Cancel</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!editing ? (
        <div className="mt-2.5 space-y-2">
          {items.map((item) => {
            const verMeta = COPILOT_VERIFICATION_META[item.verificationType] || COPILOT_VERIFICATION_META.ai_analysis;
            return (
              <div
                key={item.id}
                className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${PRIORITY_TONES[item.priority]}`}
                      >
                        {item.priority}
                      </span>
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        · Effort: {item.estimatedEffort} · {item.suggestedDeadline}
                      </span>
                    </div>
                    {item.explanation && (
                      <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                        {item.explanation}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                      <span>
                        <strong className="font-medium text-slate-700 dark:text-slate-300">
                          {verMeta.label}:
                        </strong>{' '}
                        {item.evidence}
                      </span>
                      {item.targetUrlOrKeyword && (
                        <span className="truncate max-w-full">
                          Target: <span className="font-mono text-slate-700 dark:text-slate-200">{item.targetUrlOrKeyword}</span>
                        </span>
                      )}
                      {item.expectedBenefit && (
                        <span>Impact: {item.expectedBenefit}</span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      onRequestModuleLaunch({
                        id: `plan_${item.id}`,
                        label: item.actionLabel || `Open ${COPILOT_MODULE_LABELS[item.targetModule]}`,
                        description: item.title,
                        targetModule: item.targetModule,
                        targetUrlOrKeyword: item.targetUrlOrKeyword,
                        requiresConfirmation: true,
                        prefill: item.prefill || {
                          keyword: item.targetUrlOrKeyword,
                          topic: item.title,
                          targetUrl: item.targetUrlOrKeyword,
                        },
                      })
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-950"
                  >
                    <span>{item.actionLabel || COPILOT_MODULE_LABELS[item.targetModule]}</span>
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          {draftItems.map((item, idx) => (
            <div
              key={item.id}
              className="rounded-lg border border-slate-200 bg-white p-2.5 space-y-2 dark:border-slate-700 dark:bg-slate-900"
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label={`Action title ${idx + 1}`}
                  value={item.title}
                  onChange={(e) => updateItem(idx, { title: e.target.value })}
                  placeholder="Action title"
                  className="min-w-[200px] flex-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-900 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <select
                  aria-label={`Priority ${idx + 1}`}
                  value={item.priority}
                  onChange={(e) =>
                    updateItem(idx, { priority: e.target.value as CopilotActionPriority })
                  }
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {PRIORITY_OPTIONS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
                <select
                  aria-label={`Effort ${idx + 1}`}
                  value={item.estimatedEffort}
                  onChange={(e) =>
                    updateItem(idx, { estimatedEffort: e.target.value as CopilotActionEffort })
                  }
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {EFFORT_OPTIONS.map((ef) => (
                    <option key={ef} value={ef}>{ef} effort</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => removeItem(idx)}
                  aria-label={`Remove item ${idx + 1}`}
                  className="rounded-md p-1 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <input
                  type="text"
                  aria-label={`Target URL or keyword ${idx + 1}`}
                  value={item.targetUrlOrKeyword}
                  onChange={(e) => updateItem(idx, { targetUrlOrKeyword: e.target.value })}
                  placeholder="Target URL or keyword"
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <input
                  type="text"
                  aria-label={`Timeline ${idx + 1}`}
                  value={item.suggestedDeadline}
                  onChange={(e) => updateItem(idx, { suggestedDeadline: e.target.value })}
                  placeholder="Deadline / window"
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
                <select
                  aria-label={`Target module ${idx + 1}`}
                  value={item.targetModule}
                  onChange={(e) =>
                    updateItem(idx, {
                      targetModule: e.target.value as CopilotActionModuleTarget,
                      actionLabel: `Open ${COPILOT_MODULE_LABELS[e.target.value as CopilotActionModuleTarget]}`,
                    })
                  }
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {MODULE_OPTIONS.map((mod) => (
                    <option key={mod} value={mod}>{COPILOT_MODULE_LABELS[mod]}</option>
                  ))}
                </select>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

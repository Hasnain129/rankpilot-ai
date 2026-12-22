import React, { useEffect, useMemo, useState } from 'react';
import { BookmarkPlus, GitCompare, History, RotateCcw, X } from 'lucide-react';
import { computeLineDiff, computeMetadataDiff } from '../../lib/contentManagement';
import type { ArticleRevisionSnapshot, SeoArticle } from '../../types';

interface RevisionHistoryModalProps {
  article: SeoArticle;
  revisions: ArticleRevisionSnapshot[];
  loading: boolean;
  busy: boolean;
  onClose: () => void;
  onCreateCheckpoint: (summary: string) => Promise<void>;
  onRestoreRevision: (revision: ArticleRevisionSnapshot) => Promise<void>;
}

const CHANGE_TYPE_LABELS: Record<ArticleRevisionSnapshot['changeType'], string> = {
  initial: 'Initial Draft',
  checkpoint: 'Manual Checkpoint',
  significant_edit: 'Significant Edit',
  workflow_transition: 'Workflow Transition',
  restore: 'Restored Version',
  pre_restore_backup: 'Pre-Restore Backup',
};

export function RevisionHistoryModal({
  article,
  revisions,
  loading,
  busy,
  onClose,
  onCreateCheckpoint,
  onRestoreRevision,
}: RevisionHistoryModalProps) {
  const [selectedRevId, setSelectedRevId] = useState<string>('');
  const [compareTargetId, setCompareTargetId] = useState<string>('current');
  const [checkpointSummary, setCheckpointSummary] = useState('');
  const [confirmRestoreRev, setConfirmRestoreRev] = useState<ArticleRevisionSnapshot | null>(null);

  useEffect(() => {
    if (revisions.length > 0 && !revisions.some((r) => r.id === selectedRevId)) {
      setSelectedRevId(revisions[0].id);
    }
  }, [revisions, selectedRevId]);

  const selectedRevision = useMemo(
    () => revisions.find((r) => r.id === selectedRevId) || revisions[0] || null,
    [revisions, selectedRevId]
  );

  const compareSnapshot = useMemo(() => {
    if (compareTargetId === 'current') {
      return {
        label: 'Current Working Draft',
        title: article.title,
        primaryKeyword: article.primaryKeyword,
        content: article.content || '',
        seoMetadata: article.seoMetadata || {},
      };
    }
    const found = revisions.find((r) => r.id === compareTargetId);
    if (!found) {
      return {
        label: 'Current Working Draft',
        title: article.title,
        primaryKeyword: article.primaryKeyword,
        content: article.content || '',
        seoMetadata: article.seoMetadata || {},
      };
    }
    return {
      label: `v${found.revisionNumber} (${CHANGE_TYPE_LABELS[found.changeType]})`,
      title: found.title,
      primaryKeyword: found.primaryKeyword,
      content: found.content || '',
      seoMetadata: found.seoMetadata || {},
    };
  }, [compareTargetId, revisions, article]);

  const diffResult = useMemo(() => {
    if (!selectedRevision) return { lines: [], addedCount: 0, removedCount: 0, unchangedCount: 0 };
    return computeLineDiff(selectedRevision.content || '', compareSnapshot.content || '');
  }, [selectedRevision, compareSnapshot.content]);
  const diffLines = diffResult.lines;

  const metadataDiffs = useMemo(() => {
    if (!selectedRevision) return [];
    return computeMetadataDiff(
      {
        title: selectedRevision.title,
        primaryKeyword: selectedRevision.primaryKeyword,
        seoMetadata: selectedRevision.seoMetadata,
      },
      {
        title: compareSnapshot.title,
        primaryKeyword: compareSnapshot.primaryKeyword,
        seoMetadata: compareSnapshot.seoMetadata,
      }
    );
  }, [selectedRevision, compareSnapshot]);

  const handleSaveCheckpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    await onCreateCheckpoint(checkpointSummary.trim() || 'Manual editorial checkpoint');
    setCheckpointSummary('');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="revision-history-modal-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <History className="h-5 w-5 shrink-0 text-indigo-600 dark:text-indigo-400" />
            <div className="min-w-0">
              <h2
                id="revision-history-modal-title"
                className="truncate font-display text-base font-bold text-slate-900 dark:text-white"
              >
                Revision History — {article.title}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Immutable content and SEO metadata snapshots. Restoring creates a new revision without deleting history.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close revision history"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Manual Checkpoint Form */}
        <form
          onSubmit={handleSaveCheckpoint}
          className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3 dark:border-slate-800 dark:bg-slate-950/40"
        >
          <input
            type="text"
            value={checkpointSummary}
            onChange={(e) => setCheckpointSummary(e.target.value)}
            placeholder="Optional checkpoint note (e.g. Pre-review polish)"
            className="min-w-[220px] flex-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
          />
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <BookmarkPlus className="h-3.5 w-3.5" />
            Save Manual Checkpoint
          </button>
        </form>

        {/* Body Split */}
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-12">
          {/* Revision List */}
          <div className="overflow-y-auto border-b border-slate-200 p-3 md:col-span-4 md:border-r md:border-b-0 dark:border-slate-800">
            {loading && revisions.length === 0 ? (
              <p className="p-3 text-xs text-slate-500">Loading revision snapshots...</p>
            ) : revisions.length === 0 ? (
              <p className="p-3 text-xs text-slate-500">
                No revision snapshots recorded yet. Save a manual checkpoint or make substantial edits.
              </p>
            ) : (
              <div className="space-y-2">
                {revisions.map((rev) => {
                  const active = selectedRevision?.id === rev.id;
                  return (
                    <button
                      key={rev.id}
                      type="button"
                      onClick={() => {
                        setSelectedRevId(rev.id);
                        setConfirmRestoreRev(null);
                      }}
                      className={`w-full rounded-lg border p-3 text-left text-xs transition ${
                        active
                          ? 'border-indigo-500 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/30'
                          : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-900 dark:text-white tabular-nums">
                          v{rev.revisionNumber} · {CHANGE_TYPE_LABELS[rev.changeType]}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          {rev.editorialStatus}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-slate-600 dark:text-slate-300">
                        {rev.changeSummary}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="tabular-nums">{rev.wordCount} words</span>
                        <span>·</span>
                        <span className="tabular-nums">SEO {rev.seoScore}/100</span>
                        {Boolean(rev.createdAt) && (
                          <>
                            <span>·</span>
                            <span>{new Date(String(rev.createdAt)).toLocaleString()}</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Diff Viewer */}
          <div className="flex min-h-0 flex-col overflow-y-auto p-4 md:col-span-8">
            {!selectedRevision ? (
              <p className="text-xs text-slate-500">Select a revision snapshot to inspect differences.</p>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-xs">
                    <GitCompare className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      Comparing v{selectedRevision.revisionNumber} against:
                    </span>
                    <select
                      aria-label="Compare against version"
                      value={compareTargetId}
                      onChange={(e) => setCompareTargetId(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                    >
                      <option value="current">Current Working Draft</option>
                      {revisions
                        .filter((r) => r.id !== selectedRevision.id)
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            v{r.revisionNumber} — {CHANGE_TYPE_LABELS[r.changeType]}
                          </option>
                        ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmRestoreRev(selectedRevision)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restore v{selectedRevision.revisionNumber}
                  </button>
                </div>

                {confirmRestoreRev?.id === selectedRevision.id && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                    <p className="font-semibold">
                      Restore article content and SEO metadata to v{selectedRevision.revisionNumber}?
                    </p>
                    <p className="mt-1 opacity-90">
                      This will snapshot any unsaved head changes as a pre-restore backup, update the active draft, append a new restore revision, and require re-approval if previously approved.
                    </p>
                    <div className="mt-2.5 flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          await onRestoreRevision(selectedRevision);
                          setConfirmRestoreRev(null);
                        }}
                        className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        Confirm Restore v{selectedRevision.revisionNumber}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRestoreRev(null)}
                        className="rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-medium hover:bg-amber-100 dark:border-amber-800"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {/* SEO Metadata Differences */}
                <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                    Title & SEO Metadata Changes
                  </h4>
                  {metadataDiffs.length === 0 ? (
                    <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                      No title or SEO metadata differences between these two versions.
                    </p>
                  ) : (
                    <div className="mt-2 space-y-2 text-xs">
                      {metadataDiffs.map((md) => (
                        <div
                          key={md.field}
                          className="rounded border border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-slate-900"
                        >
                          <div className="font-semibold text-slate-700 dark:text-slate-200">
                            {md.field}
                          </div>
                          <div className="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2">
                            <div className="rounded bg-red-50 px-2 py-1 text-red-800 dark:bg-red-950/30 dark:text-red-300">
                              - {md.before || '(empty)'}
                            </div>
                            <div className="rounded bg-emerald-50 px-2 py-1 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
                              + {md.after || '(empty)'}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Line-level Body Diff */}
                <div className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950">
                  <div className="border-b border-slate-200 px-3 py-2 text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:border-slate-800 dark:text-slate-400">
                    Content Diff (v{selectedRevision.revisionNumber} → {compareSnapshot.label})
                  </div>
                  <div className="max-h-80 overflow-y-auto font-mono text-[11px] leading-relaxed">
                    {diffLines.map((row, idx) => (
                      <div
                        key={idx}
                        className={`flex gap-2 px-3 py-0.5 ${
                          row.kind === 'removed'
                            ? 'bg-red-50 text-red-900 dark:bg-red-950/40 dark:text-red-200'
                            : row.kind === 'added'
                            ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <span className="w-3 shrink-0 select-none font-bold">
                          {row.kind === 'removed' ? '-' : row.kind === 'added' ? '+' : ' '}
                        </span>
                        <span className="whitespace-pre-wrap break-words">{row.text || ' '}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

import React, { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileEdit,
  MessageSquarePlus,
  RotateCcw,
  Send,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import {
  getEditorialBadgeClass,
  getEditorialStatusMeta,
  canTransitionEditorialStatus,
  resolveArticleEditorialStatus,
} from '../../lib/contentManagement';
import type {
  EditorialComment,
  PublishingReadinessResult,
  SeoArticle,
} from '../../types';

interface EditorialReviewDrawerProps {
  article: SeoArticle;
  comments: EditorialComment[];
  readiness: PublishingReadinessResult | null;
  loadingDetails: boolean;
  busy: boolean;
  onClose: () => void;
  onOpenInWriter: (article: SeoArticle) => void;
  onTransition: (
    action:
      | 'submit_review'
      | 'request_changes'
      | 'approve'
      | 'reject'
      | 'reopen'
      | 'archive'
      | 'unarchive',
    notes?: string
  ) => Promise<void>;
  onAddComment: (body: string) => Promise<void>;
}

const CHECK_STATUS_ICON: Record<'pass' | 'warning' | 'blocker', React.ReactNode> = {
  pass: <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />,
  warning: <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />,
  blocker: <XCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />,
};

export function EditorialReviewDrawer({
  article,
  comments,
  readiness,
  loadingDetails,
  busy,
  onClose,
  onOpenInWriter,
  onTransition,
  onAddComment,
}: EditorialReviewDrawerProps) {
  const [decisionNotes, setDecisionNotes] = useState('');
  const [commentText, setCommentText] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const editorialStatus = resolveArticleEditorialStatus(article);
  const statusMeta = getEditorialStatusMeta(editorialStatus);
  const statusBadgeClass = getEditorialBadgeClass(editorialStatus);
  const review = article.editorialReview;

  const canSubmitReview = canTransitionEditorialStatus(editorialStatus, 'Ready for Review');
  const canRequestChanges = canTransitionEditorialStatus(editorialStatus, 'Changes Requested');
  const canApprove = canTransitionEditorialStatus(editorialStatus, 'Approved');
  const canReopen = canTransitionEditorialStatus(editorialStatus, 'In Progress');
  const canArchive = canTransitionEditorialStatus(editorialStatus, 'Archived');
  const isArchived = editorialStatus === 'Archived';

  const handleAction = async (
    action:
      | 'submit_review'
      | 'request_changes'
      | 'approve'
      | 'reject'
      | 'reopen'
      | 'archive'
      | 'unarchive'
  ) => {
    setLocalError(null);
    if ((action === 'request_changes' || action === 'reject') && decisionNotes.trim().length < 3) {
      setLocalError('Provide a short note explaining the requested changes before submitting.');
      return;
    }
    await onTransition(action, decisionNotes.trim() || undefined);
    setDecisionNotes('');
  };

  const handleCommentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (commentText.trim().length < 2) {
      setLocalError('Enter at least 2 characters for an editorial comment.');
      return;
    }
    await onAddComment(commentText.trim());
    setCommentText('');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="editorial-review-title"
    >
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClass}`}
              >
                {statusMeta.label}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Keyword: <strong className="text-slate-700 dark:text-slate-200">{article.primaryKeyword}</strong>
              </span>
            </div>
            <h2
              id="editorial-review-title"
              className="mt-1 truncate font-display text-base font-bold text-slate-900 dark:text-white"
            >
              {article.title || 'Untitled Article'}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onOpenInWriter(article)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <FileEdit className="h-3.5 w-3.5" />
              Edit in Writer
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close editorial review drawer"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* Approval Invalidation Banner */}
          {review?.approvalInvalidatedAt && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-semibold">Previous approval invalidated</p>
                  <p className="mt-0.5 opacity-90">
                    {review.approvalInvalidatedReason ||
                      'Material content or SEO metadata changed after approval. Re-review and approve before publishing.'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Decision Sign-off Summary */}
          {review?.decisionByEmail && editorialStatus === 'Approved' && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200">
              <p className="font-semibold">
                Approved for publishing by {review.decisionByEmail}
              </p>
              {review.decisionAt && (
                <p className="mt-0.5 opacity-80">
                  Recorded {new Date(review.decisionAt).toLocaleString()}
                </p>
              )}
            </div>
          )}

          {/* Quality & Publishing Readiness Checklist */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ClipboardCheck className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                  Content Quality & SEO Readiness Checklist
                </h3>
              </div>
              {readiness && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                    SEO Score: {readiness.overallScore}/100
                  </span>
                  <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {readiness.passedCount}/{readiness.totalCount} checks passed
                  </span>
                </div>
              )}
            </div>

            {loadingDetails && !readiness ? (
              <div className="mt-3 flex items-center gap-2 text-xs text-slate-500">
                <Clock className="h-3.5 w-3.5 animate-spin" />
                Running deterministic SEO & publishing readiness checks...
              </div>
            ) : readiness ? (
              <div className="mt-3 space-y-2">
                {readiness.checks.map((chk) => {
                  const chkStatus = chk.passed ? 'pass' : chk.blocking ? 'blocker' : 'warning';
                  return (
                  <div
                    key={chk.id}
                    className="flex items-start gap-2.5 rounded-lg border border-slate-200/80 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900"
                  >
                    <span className="mt-0.5">{CHECK_STATUS_ICON[chkStatus]}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {chk.label}
                        </span>
                        <span className="text-[10px] uppercase tracking-wider text-slate-400">
                          {chk.category}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-600 dark:text-slate-400">{chk.detail}</p>
                    </div>
                  </div>
                  );
                })}
                <p className="pt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Checks verify deterministic on-page SEO coverage and structural completeness without making search ranking guarantees.
                </p>
              </div>
            ) : null}
          </section>

          {/* Editorial Decision Controls */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
              Editorial Review Decision
            </h3>
            <textarea
              value={decisionNotes}
              onChange={(e) => setDecisionNotes(e.target.value)}
              rows={2}
              placeholder="Optional approval note, or required explanation when requesting changes..."
              className="mt-2.5 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
            />

            {localError && (
              <p className="mt-2 text-xs font-medium text-red-600 dark:text-red-400">{localError}</p>
            )}

            {readiness && !readiness.readyForApproval && canApprove && (
              <div className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
                <span className="font-semibold">Approval blocked:</span>{' '}
                {readiness.blockingIssues[0]}
              </div>
            )}

            <div className="mt-3 flex flex-wrap gap-2">
              {canSubmitReview && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAction('submit_review')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  Submit for Review
                </button>
              )}

              {canApprove && (
                <button
                  type="button"
                  disabled={busy || Boolean(readiness && !readiness.readyForApproval)}
                  onClick={() => void handleAction('approve')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Approve for Publish
                </button>
              )}

              {canRequestChanges && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAction('request_changes')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  Request Changes
                </button>
              )}

              {canReopen && !isArchived && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAction('reopen')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Move to In Progress
                </button>
              )}

              {isArchived ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAction('unarchive')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restore from Archive
                </button>
              ) : (
                canArchive && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAction('archive')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    Archive
                  </button>
                )
              )}
            </div>
          </section>

          {/* Review Notes & Audit Trail */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
              Editorial Review Notes & Audit Trail ({comments.length})
            </h3>

            <div className="mt-3 space-y-2.5">
              {comments.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No editorial review comments or workflow transitions recorded yet.
                </p>
              ) : (
                comments.map((cmt) => (
                  <div
                    key={cmt.id}
                    className="rounded-lg border border-slate-200/80 bg-slate-50/70 p-3 text-xs dark:border-slate-800 dark:bg-slate-950/40"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {cmt.authorEmail || 'Verified Owner'}
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        {cmt.resultingStatus}
                        {cmt.createdAt ? ` · ${new Date(String(cmt.createdAt)).toLocaleString()}` : ''}
                      </span>
                    </div>
                    <p className="mt-1 text-slate-700 dark:text-slate-300">{cmt.body}</p>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={handleCommentSubmit} className="mt-3 flex gap-2">
              <input
                type="text"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder="Add an editorial review note..."
                className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                Add Note
              </button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}

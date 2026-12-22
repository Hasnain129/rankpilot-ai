import { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { apiFetch, ApiRequestError } from '../lib/apiClient';
import { DEFAULT_CONTENT_DECAY_THRESHOLDS, getRefreshTimestampMs } from '../lib/contentRefresh';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type {
  ContentDecayThresholds,
  ContentRefreshCandidate,
  ContentRefreshRevision,
  ContentRefreshTask,
} from '../types';

export interface UseContentRefreshDataOptions {
  enabled: boolean;
}

export interface UseContentRefreshDataResult {
  tasks: ContentRefreshTask[];
  revisions: ContentRefreshRevision[];
  revisionsByTask: Record<string, ContentRefreshRevision[]>;
  candidates: ContentRefreshCandidate[];
  globalNotices: string[];
  unavailableModules: string[];
  thresholds: ContentDecayThresholds;
  loading: boolean;
  candidatesLoading: boolean;
  error: string | null;
  candidatesError: string | null;
  permissionDenied: boolean;
  retry: () => void;
  fetchCandidates: (
    websiteId: string,
    customThresholds?: ContentDecayThresholds
  ) => Promise<void>;
  upsertLocalTask: (task: ContentRefreshTask) => void;
  removeLocalTask: (taskId: string) => void;
  upsertLocalRevision: (rev: ContentRefreshRevision) => void;
}

function sortTasks(list: ContentRefreshTask[]): ContentRefreshTask[] {
  return [...list].sort(
    (a, b) =>
      getRefreshTimestampMs(b.updatedAt || b.createdAt) -
      getRefreshTimestampMs(a.updatedAt || a.createdAt)
  );
}

function sortRevisions(list: ContentRefreshRevision[]): ContentRefreshRevision[] {
  return [...list].sort((a, b) => (b.revisionNumber || 0) - (a.revisionNumber || 0));
}

export function useContentRefreshData({
  enabled,
}: UseContentRefreshDataOptions): UseContentRefreshDataResult {
  const { user, authReady } = useAuth();

  const [tasks, setTasks] = useState<ContentRefreshTask[]>([]);
  const [revisions, setRevisions] = useState<ContentRefreshRevision[]>([]);
  const [candidates, setCandidates] = useState<ContentRefreshCandidate[]>([]);
  const [globalNotices, setGlobalNotices] = useState<string[]>([]);
  const [unavailableModules, setUnavailableModules] = useState<string[]>([]);
  const [thresholds, setThresholds] = useState<ContentDecayThresholds>(
    DEFAULT_CONTENT_DECAY_THRESHOLDS
  );
  const [loading, setLoading] = useState(false);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalTask = useCallback((task: ContentRefreshTask) => {
    setTasks((prev) => sortTasks([task, ...prev.filter((t) => t.id !== task.id)]));
  }, []);

  const removeLocalTask = useCallback((taskId: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const upsertLocalRevision = useCallback((rev: ContentRefreshRevision) => {
    setRevisions((prev) => sortRevisions([rev, ...prev.filter((r) => r.id !== rev.id)]));
  }, []);

  const fetchCandidates = useCallback(
    async (websiteId: string, customThresholds?: ContentDecayThresholds) => {
      const effectiveThresholds = customThresholds || thresholds;
      setCandidatesLoading(true);
      setCandidatesError(null);
      try {
        const params = new URLSearchParams();
        if (websiteId && websiteId !== 'all') {
          params.set('websiteId', websiteId);
        }
        params.set('minPrevClicksForDrop', String(effectiveThresholds.minPrevClicksForDrop));
        params.set('clickDropPct', String(effectiveThresholds.clickDropPct));
        params.set('minPrevImpressionsForDrop', String(effectiveThresholds.minPrevImpressionsForDrop));
        params.set('impressionDropPct', String(effectiveThresholds.impressionDropPct));
        params.set('positionDropDelta', String(effectiveThresholds.positionDropDelta));
        params.set('minImpressionsForCtrGap', String(effectiveThresholds.minImpressionsForCtrGap));
        params.set('maxCtrPctForGap', String(effectiveThresholds.maxCtrPctForGap));
        params.set('staleAgeDays', String(effectiveThresholds.staleAgeDays));
        params.set('minPostRefreshDays', String(effectiveThresholds.minPostRefreshDays));

        const res = await apiFetch<{
          candidates: ContentRefreshCandidate[];
          tasks?: ContentRefreshTask[];
          thresholds?: ContentDecayThresholds;
          globalNotices?: string[];
          unavailableModules?: string[];
        }>(`/api/content-refresh/candidates?${params.toString()}`);

        setCandidates(Array.isArray(res.candidates) ? res.candidates : []);
        if (res.thresholds) {
          setThresholds(res.thresholds);
        }
        setGlobalNotices(Array.isArray(res.globalNotices) ? res.globalNotices : []);
        setUnavailableModules(
          Array.isArray(res.unavailableModules) ? res.unavailableModules : []
        );
        if (Array.isArray(res.tasks) && res.tasks.length > 0) {
          setTasks((prev) => {
            const byId = new Map(prev.map((t) => [t.id, t]));
            for (const t of res.tasks!) {
              byId.set(t.id, t);
            }
            return sortTasks(Array.from(byId.values()));
          });
        }
      } catch (err) {
        const msg =
          err instanceof ApiRequestError
            ? err.message
            : err instanceof Error
            ? err.message
            : 'Unable to scan workspace telemetry for decay candidates.';
        setCandidatesError(msg);
      } finally {
        setCandidatesLoading(false);
      }
    },
    [thresholds]
  );

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setTasks([]);
      setRevisions([]);
      setCandidates([]);
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    if (!enabled) {
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    if (!emailVerified) {
      setTasks([]);
      setRevisions([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Content Refresh task persistence requires a verified email address. Verify your email before saving refresh drafts. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const unsubTasks = onSnapshot(
      query(collection(db, 'contentRefreshTasks'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ContentRefreshTask);
        setTasks(sortTasks(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'contentRefreshTasks');
        } catch {
          // Isolated module error handling — never propagates to core workspace
        }
        const denied = isFirestorePermissionDeniedError(err);
        setTasks([]);
        setPermissionDenied(denied);
        setError(
          denied
            ? 'Content Refresh persistence is currently unavailable (Firestore permission denied). Ensure updated Content Refresh security rules are deployed before saving refresh tasks. Other RankPilot SEO modules and dashboard metrics remain unaffected.'
            : err instanceof Error && err.message
            ? `Unable to load Content Refresh tasks: ${err.message}`
            : 'Unable to load Content Refresh tasks from Firestore.'
        );
        setLoading(false);
      }
    );

    const unsubRevisions = onSnapshot(
      query(collection(db, 'contentRefreshRevisions'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ContentRefreshRevision
        );
        setRevisions(sortRevisions(rows));
      },
      () => {
        if (!isActive) return;
        setRevisions([]);
      }
    );

    return () => {
      isActive = false;
      unsubTasks();
      unsubRevisions();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  const revisionsByTask = useMemo(() => {
    const map: Record<string, ContentRefreshRevision[]> = {};
    for (const r of revisions) {
      if (!r.taskId) continue;
      if (!map[r.taskId]) map[r.taskId] = [];
      map[r.taskId].push(r);
    }
    return map;
  }, [revisions]);

  return {
    tasks,
    revisions,
    revisionsByTask,
    candidates,
    globalNotices,
    unavailableModules,
    thresholds,
    loading,
    candidatesLoading,
    error,
    candidatesError,
    permissionDenied,
    retry,
    fetchCandidates,
    upsertLocalTask,
    removeLocalTask,
    upsertLocalRevision,
  };
}

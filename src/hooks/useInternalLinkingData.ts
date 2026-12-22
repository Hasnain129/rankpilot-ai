import { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type {
  InternalLinkGraphAnalysis,
  InternalLinkRecommendation,
  InternalLinkRevision,
} from '../types';

export interface UseInternalLinkingDataOptions {
  enabled: boolean;
}

export interface UseInternalLinkingDataResult {
  graphs: InternalLinkGraphAnalysis[];
  recommendations: InternalLinkRecommendation[];
  revisions: InternalLinkRevision[];
  revisionsByRec: Record<string, InternalLinkRevision[]>;
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalGraph: (graph: InternalLinkGraphAnalysis) => void;
  upsertLocalRecommendation: (rec: InternalLinkRecommendation) => void;
  upsertLocalRevision: (rev: InternalLinkRevision) => void;
}

function getTsMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'string') return Date.parse(val) || 0;
  if (val instanceof Date) return val.getTime();
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  return 0;
}

function sortGraphs(rows: InternalLinkGraphAnalysis[]): InternalLinkGraphAnalysis[] {
  return [...rows].sort(
    (a, b) =>
      getTsMs(b.updatedAt || b.analyzedAt || b.createdAt) -
      getTsMs(a.updatedAt || a.analyzedAt || a.createdAt)
  );
}

function sortRecommendations(
  rows: InternalLinkRecommendation[]
): InternalLinkRecommendation[] {
  return [...rows].sort(
    (a, b) =>
      getTsMs(b.updatedAt || b.createdAt) - getTsMs(a.updatedAt || a.createdAt)
  );
}

function sortRevisions(rows: InternalLinkRevision[]): InternalLinkRevision[] {
  return [...rows].sort((a, b) => (b.revisionNumber || 0) - (a.revisionNumber || 0));
}

export function useInternalLinkingData({
  enabled,
}: UseInternalLinkingDataOptions): UseInternalLinkingDataResult {
  const { user, authReady } = useAuth();

  const [graphs, setGraphs] = useState<InternalLinkGraphAnalysis[]>([]);
  const [recommendations, setRecommendations] = useState<InternalLinkRecommendation[]>([]);
  const [revisions, setRevisions] = useState<InternalLinkRevision[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalGraph = useCallback((graph: InternalLinkGraphAnalysis) => {
    setGraphs((prev) => sortGraphs([graph, ...prev.filter((g) => g.id !== graph.id)]));
  }, []);

  const upsertLocalRecommendation = useCallback((rec: InternalLinkRecommendation) => {
    setRecommendations((prev) =>
      sortRecommendations([rec, ...prev.filter((r) => r.id !== rec.id)])
    );
  }, []);

  const upsertLocalRevision = useCallback((rev: InternalLinkRevision) => {
    setRevisions((prev) => sortRevisions([rev, ...prev.filter((r) => r.id !== rev.id)]));
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setGraphs([]);
      setRecommendations([]);
      setRevisions([]);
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
      setGraphs([]);
      setRecommendations([]);
      setRevisions([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Internal Linking persistence requires a verified email address. Verify your email before saving link graphs or recommendations. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const handleModuleErr = (err: unknown, label: string) => {
      if (!isActive) return;
      try {
        handleFirestoreError(err, OperationType.LIST, label);
      } catch {
        // Isolated module error handling — never propagates to core workspace
      }
      const denied = isFirestorePermissionDeniedError(err);
      setPermissionDenied(denied);
      setError(
        denied
          ? 'Internal Linking persistence is currently unavailable (Firestore permission denied). Deploy updated security rules before saving link graphs or recommendations. Other RankPilot SEO modules remain unaffected.'
          : err instanceof Error && err.message
          ? `Unable to load Internal Linking data: ${err.message}`
          : 'Unable to load Internal Linking data from Firestore.'
      );
      setLoading(false);
    };

    const unsubGraphs = onSnapshot(
      query(collection(db, 'internalLinkGraphs'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as InternalLinkGraphAnalysis
        );
        setGraphs(sortGraphs(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        setGraphs([]);
        handleModuleErr(err, 'internalLinkGraphs');
      }
    );

    const unsubRecs = onSnapshot(
      query(collection(db, 'internalLinkRecommendations'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as InternalLinkRecommendation
        );
        setRecommendations(sortRecommendations(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        setRecommendations([]);
        handleModuleErr(err, 'internalLinkRecommendations');
      }
    );

    const unsubRevs = onSnapshot(
      query(collection(db, 'internalLinkRevisions'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as InternalLinkRevision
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
      unsubGraphs();
      unsubRecs();
      unsubRevs();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  const revisionsByRec = useMemo(() => {
    const map: Record<string, InternalLinkRevision[]> = {};
    for (const r of revisions) {
      if (!r.recommendationId) continue;
      if (!map[r.recommendationId]) map[r.recommendationId] = [];
      map[r.recommendationId].push(r);
    }
    return map;
  }, [revisions]);

  return {
    graphs,
    recommendations,
    revisions,
    revisionsByRec,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalGraph,
    upsertLocalRecommendation,
    upsertLocalRevision,
  };
}

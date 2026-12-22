import { useCallback, useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type {
  ContentGapAnalysis,
  ContentGapRecommendation,
  TopicCluster,
} from '../types';

export interface UseContentGapDataOptions {
  enabled: boolean;
}

export interface UseContentGapDataResult {
  analyses: ContentGapAnalysis[];
  clusters: TopicCluster[];
  recommendations: ContentGapRecommendation[];
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalAnalysis: (analysis: ContentGapAnalysis) => void;
  upsertLocalCluster: (cluster: TopicCluster) => void;
  removeLocalCluster: (clusterId: string) => void;
  upsertLocalRecommendation: (rec: ContentGapRecommendation) => void;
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

function sortAnalyses(rows: ContentGapAnalysis[]): ContentGapAnalysis[] {
  return [...rows].sort(
    (a, b) =>
      getTsMs(b.updatedAt || b.analyzedAt || b.createdAt) -
      getTsMs(a.updatedAt || a.analyzedAt || a.createdAt)
  );
}

function sortClusters(rows: TopicCluster[]): TopicCluster[] {
  return [...rows].sort(
    (a, b) =>
      getTsMs(b.updatedAt || b.createdAt) - getTsMs(a.updatedAt || a.createdAt)
  );
}

function sortRecommendations(rows: ContentGapRecommendation[]): ContentGapRecommendation[] {
  return [...rows].sort(
    (a, b) =>
      getTsMs(b.updatedAt || b.createdAt) - getTsMs(a.updatedAt || a.createdAt)
  );
}

export function useContentGapData({
  enabled,
}: UseContentGapDataOptions): UseContentGapDataResult {
  const { user, authReady } = useAuth();

  const [analyses, setAnalyses] = useState<ContentGapAnalysis[]>([]);
  const [clusters, setClusters] = useState<TopicCluster[]>([]);
  const [recommendations, setRecommendations] = useState<ContentGapRecommendation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalAnalysis = useCallback((analysis: ContentGapAnalysis) => {
    setAnalyses((prev) => sortAnalyses([analysis, ...prev.filter((a) => a.id !== analysis.id)]));
  }, []);

  const upsertLocalCluster = useCallback((cluster: TopicCluster) => {
    setClusters((prev) => sortClusters([cluster, ...prev.filter((c) => c.id !== cluster.id)]));
  }, []);

  const removeLocalCluster = useCallback((clusterId: string) => {
    setClusters((prev) => prev.filter((c) => c.id !== clusterId));
  }, []);

  const upsertLocalRecommendation = useCallback((rec: ContentGapRecommendation) => {
    setRecommendations((prev) => sortRecommendations([rec, ...prev.filter((r) => r.id !== rec.id)]));
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setAnalyses([]);
      setClusters([]);
      setRecommendations([]);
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
      setAnalyses([]);
      setClusters([]);
      setRecommendations([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Content Gap & Topical Authority persistence requires a verified email address. Verify your email before saving analyses, topic clusters, or strategy plans. Other RankPilot SEO modules remain unaffected.'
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
          ? 'Content Gap & Topical Authority persistence is currently unavailable (Firestore permission denied). Deploy updated security rules before saving analyses or clusters. Other RankPilot SEO modules remain unaffected.'
          : err instanceof Error && err.message
          ? `Unable to load Content Gap data: ${err.message}`
          : 'Unable to load Content Gap data from Firestore.'
      );
      setLoading(false);
    };

    const unsubAnalyses = onSnapshot(
      query(collection(db, 'contentGapAnalyses'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ContentGapAnalysis
        );
        setAnalyses(sortAnalyses(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        setAnalyses([]);
        handleModuleErr(err, 'contentGapAnalyses');
      }
    );

    const unsubClusters = onSnapshot(
      query(collection(db, 'topicClusters'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as TopicCluster);
        setClusters(sortClusters(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        setClusters([]);
        handleModuleErr(err, 'topicClusters');
      }
    );

    const unsubRecs = onSnapshot(
      query(collection(db, 'contentGapRecommendations'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ContentGapRecommendation
        );
        setRecommendations(sortRecommendations(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        setRecommendations([]);
        handleModuleErr(err, 'contentGapRecommendations');
      }
    );

    return () => {
      isActive = false;
      unsubAnalyses();
      unsubClusters();
      unsubRecs();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  return {
    analyses,
    clusters,
    recommendations,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalAnalysis,
    upsertLocalCluster,
    removeLocalCluster,
    upsertLocalRecommendation,
  };
}

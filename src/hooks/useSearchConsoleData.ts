import { useCallback, useEffect, useState } from 'react';
import { collection, limit, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type {
  GscHistoricalSnapshot,
  GscPerformanceAlert,
  GscPropertyMapping,
} from '../types';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';

function getTimestampMs(v: unknown): number {
  if (!v) return 0;
  if (typeof v === 'string') return Date.parse(v) || 0;
  if (v instanceof Date) return v.getTime();
  if (
    typeof v === 'object' &&
    v !== null &&
    'toMillis' in v &&
    typeof (v as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (v as { toMillis: () => number }).toMillis();
  }
  return 0;
}

function sortHistoricalSnapshotsDesc(items: GscHistoricalSnapshot[]): GscHistoricalSnapshot[] {
  return [...items].sort(
    (a, b) =>
      getTimestampMs(b.syncedAt || b.createdAt) - getTimestampMs(a.syncedAt || a.createdAt)
  );
}

function sortAlertsDesc(items: GscPerformanceAlert[]): GscPerformanceAlert[] {
  return [...items].sort(
    (a, b) =>
      getTimestampMs(b.detectedAt || b.updatedAt || b.createdAt) -
      getTimestampMs(a.detectedAt || a.updatedAt || a.createdAt)
  );
}

export interface UseSearchConsoleDataOptions {
  enabled: boolean;
}

export interface UseSearchConsoleDataResult {
  propertyMappings: GscPropertyMapping[];
  historicalSnapshots: GscHistoricalSnapshot[];
  alerts: GscPerformanceAlert[];
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalMapping: (mapping: GscPropertyMapping) => void;
  upsertLocalSnapshot: (snapshot: GscHistoricalSnapshot) => void;
  upsertLocalAlert: (alert: GscPerformanceAlert) => void;
  upsertLocalAlerts: (alerts: GscPerformanceAlert[]) => void;
}

/**
 * Isolated Firestore listener hook for Phase 2.2 Search Console monitoring collections.
 * Any permission-denied or query error stays strictly isolated from `useWorkspaceData`
 * so the main SEO Dashboard and sibling modules never break if Phase 2.2 rules are pending.
 */
export function useSearchConsoleData({
  enabled,
}: UseSearchConsoleDataOptions): UseSearchConsoleDataResult {
  const { user, authReady } = useAuth();

  const [propertyMappings, setPropertyMappings] = useState<GscPropertyMapping[]>([]);
  const [historicalSnapshots, setHistoricalSnapshots] = useState<GscHistoricalSnapshot[]>([]);
  const [alerts, setAlerts] = useState<GscPerformanceAlert[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalMapping = useCallback((mapping: GscPropertyMapping) => {
    setPropertyMappings((prev) => [mapping, ...prev.filter((m) => m.id !== mapping.id)]);
  }, []);

  const upsertLocalSnapshot = useCallback((snapshot: GscHistoricalSnapshot) => {
    setHistoricalSnapshots((prev) =>
      sortHistoricalSnapshotsDesc([snapshot, ...prev.filter((s) => s.id !== snapshot.id)])
    );
  }, []);

  const upsertLocalAlert = useCallback((alert: GscPerformanceAlert) => {
    setAlerts((prev) => sortAlertsDesc([alert, ...prev.filter((a) => a.id !== alert.id)]));
  }, []);

  const upsertLocalAlerts = useCallback((incoming: GscPerformanceAlert[]) => {
    setAlerts((prev) => {
      const byId = new Map<string, GscPerformanceAlert>();
      for (const existing of prev) byId.set(existing.id, existing);
      for (const item of incoming) byId.set(item.id, item);
      return sortAlertsDesc(Array.from(byId.values()));
    });
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setPropertyMappings([]);
      setHistoricalSnapshots([]);
      setAlerts([]);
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
      setPropertyMappings([]);
      setHistoricalSnapshots([]);
      setAlerts([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Search Console monitoring persistence requires a verified email address. Core RankPilot modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const handleIsolatedError = (err: unknown, path: string, clearFn: () => void) => {
      if (!isActive) return;
      try {
        handleFirestoreError(err, OperationType.LIST, path);
      } catch {
        // Structured security diagnostic logged without disrupting sibling SEO modules
      }
      clearFn();
      const denied = isFirestorePermissionDeniedError(err);
      if (denied) {
        setPermissionDenied(true);
        setError(
          'Advanced Search Console monitoring history is currently unavailable (Firestore rules for Phase 2.2 collections are not yet deployed). Existing Search Console snapshots and SEO Dashboard remain unaffected.'
        );
      } else {
        setError((prev) =>
          prev ||
          (err instanceof Error && err.message
            ? `Unable to load Search Console monitoring data: ${err.message}`
            : 'Unable to load Search Console monitoring data.')
        );
      }
      setLoading(false);
    };

    const unsubMappings = onSnapshot(
      query(collection(db, 'gscPropertyMappings'), where('ownerId', '==', uid), limit(50)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as GscPropertyMapping);
        setPropertyMappings(rows);
      },
      (err) => handleIsolatedError(err, 'gscPropertyMappings', () => setPropertyMappings([]))
    );

    const unsubSnapshots = onSnapshot(
      query(collection(db, 'gscHistoricalSnapshots'), where('ownerId', '==', uid), limit(60)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as GscHistoricalSnapshot
        );
        setHistoricalSnapshots(sortHistoricalSnapshotsDesc(rows));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) =>
        handleIsolatedError(err, 'gscHistoricalSnapshots', () => setHistoricalSnapshots([]))
    );

    const unsubAlerts = onSnapshot(
      query(collection(db, 'gscPerformanceAlerts'), where('ownerId', '==', uid), limit(100)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as GscPerformanceAlert);
        setAlerts(sortAlertsDesc(rows));
      },
      (err) => handleIsolatedError(err, 'gscPerformanceAlerts', () => setAlerts([]))
    );

    return () => {
      isActive = false;
      unsubMappings();
      unsubSnapshots();
      unsubAlerts();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  return {
    propertyMappings,
    historicalSnapshots,
    alerts,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalMapping,
    upsertLocalSnapshot,
    upsertLocalAlert,
    upsertLocalAlerts,
  };
}

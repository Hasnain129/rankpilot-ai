import { useCallback, useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { sortCalendarItems } from '../lib/contentCalendar';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type { ContentCalendarItem } from '../types';

export interface UseContentCalendarDataOptions {
  enabled: boolean;
}

export interface UseContentCalendarDataResult {
  items: ContentCalendarItem[];
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalItem: (item: ContentCalendarItem) => void;
  removeLocalItem: (itemId: string) => void;
}

export function useContentCalendarData({
  enabled,
}: UseContentCalendarDataOptions): UseContentCalendarDataResult {
  const { user, authReady } = useAuth();

  const [items, setItems] = useState<ContentCalendarItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalItem = useCallback((item: ContentCalendarItem) => {
    setItems((prev) => {
      const filtered = prev.filter((existing) => existing.id !== item.id);
      return sortCalendarItems([item, ...filtered]);
    });
  }, []);

  const removeLocalItem = useCallback((itemId: string) => {
    setItems((prev) => prev.filter((existing) => existing.id !== itemId));
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) {
      return;
    }

    if (!uid) {
      setItems([]);
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    // Scope Firestore listener strictly to active Content Calendar usage
    if (!enabled) {
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    if (!emailVerified) {
      setItems([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Content Calendar persistence requires a verified email address. Please verify your email before loading or saving scheduled items. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const unsubscribe = onSnapshot(
      query(collection(db, 'contentCalendarItems'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const nextItems = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ContentCalendarItem
        );
        setItems(sortCalendarItems(nextItems));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'contentCalendarItems');
        } catch {
          // Structured security diagnostic logged without disrupting sibling SEO modules
        }
        const denied = isFirestorePermissionDeniedError(err);
        setItems([]);
        setPermissionDenied(denied);
        setError(
          denied
            ? 'SEO Content Calendar persistence is currently unavailable (Firestore permission denied). Ensure the updated calendar security rules are deployed before loading or saving schedule items. Other RankPilot SEO modules and dashboard metrics remain unaffected.'
            : err instanceof Error && err.message
            ? `Unable to load content calendar items: ${err.message}`
            : 'Unable to load content calendar items from Firestore.'
        );
        setLoading(false);
      }
    );

    return () => {
      isActive = false;
      unsubscribe();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  return {
    items,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalItem,
    removeLocalItem,
  };
}

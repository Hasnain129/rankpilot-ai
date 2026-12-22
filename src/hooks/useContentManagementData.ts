import { useCallback, useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { sortCalendarItems } from '../lib/contentCalendar';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type { ContentCalendarItem, SeoArticle } from '../types';

export interface UseContentManagementDataOptions {
  enabled: boolean;
}

export interface UseContentManagementDataResult {
  articles: SeoArticle[];
  calendarItems: ContentCalendarItem[];
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalArticle: (article: SeoArticle) => void;
  removeLocalArticle: (articleId: string) => void;
  upsertLocalCalendarItems: (items: ContentCalendarItem[]) => void;
}

function sortArticlesByRecency(list: SeoArticle[]): SeoArticle[] {
  const getMs = (v: unknown) => {
    if (!v) return 0;
    if (
      typeof v === 'object' &&
      v !== null &&
      'toMillis' in v &&
      typeof (v as { toMillis: () => number }).toMillis === 'function'
    ) {
      return (v as { toMillis: () => number }).toMillis();
    }
    if (typeof v === 'string') return Date.parse(v) || 0;
    return 0;
  };
  return [...list].sort(
    (a, b) => getMs(b.updatedAt || b.createdAt) - getMs(a.updatedAt || a.createdAt)
  );
}

export function useContentManagementData({
  enabled,
}: UseContentManagementDataOptions): UseContentManagementDataResult {
  const { user, authReady } = useAuth();

  const [articles, setArticles] = useState<SeoArticle[]>([]);
  const [calendarItems, setCalendarItems] = useState<ContentCalendarItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalArticle = useCallback((article: SeoArticle) => {
    setArticles((prev) => sortArticlesByRecency([article, ...prev.filter((a) => a.id !== article.id)]));
  }, []);

  const removeLocalArticle = useCallback((articleId: string) => {
    setArticles((prev) => prev.filter((a) => a.id !== articleId));
  }, []);

  const upsertLocalCalendarItems = useCallback((incoming: ContentCalendarItem[]) => {
    if (!incoming || incoming.length === 0) return;
    setCalendarItems((prev) => {
      const byId = new Map(prev.map((item) => [item.id, item]));
      for (const item of incoming) {
        byId.set(item.id, item);
      }
      return sortCalendarItems(Array.from(byId.values()));
    });
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setArticles([]);
      setCalendarItems([]);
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
      setArticles([]);
      setCalendarItems([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Content Management persistence requires a verified email address. Verify your email before loading editorial inventory. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    let articlesLoaded = false;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const unsubArticles = onSnapshot(
      query(collection(db, 'articles'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as SeoArticle);
        setArticles(sortArticlesByRecency(rows));
        articlesLoaded = true;
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'articles');
        } catch {
          // Structured security diagnostic logged without disrupting sibling SEO modules
        }
        const denied = isFirestorePermissionDeniedError(err);
        setArticles([]);
        setPermissionDenied(denied);
        setError(
          denied
            ? 'Content Management inventory is currently unavailable (Firestore permission denied). Ensure updated article and editorial security rules are deployed before managing workflow items. Other RankPilot SEO modules and dashboard metrics remain unaffected.'
            : err instanceof Error && err.message
            ? `Unable to load content inventory: ${err.message}`
            : 'Unable to load content inventory from Firestore.'
        );
        setLoading(false);
      }
    );

    const unsubCalendar = onSnapshot(
      query(collection(db, 'contentCalendarItems'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const rows = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as ContentCalendarItem
        );
        setCalendarItems(sortCalendarItems(rows));
        if (articlesLoaded) {
          setLoading(false);
        }
      },
      () => {
        // Calendar links enrich inventory cleanly without blocking article workflow if calendar rules are absent
        if (!isActive) return;
        setCalendarItems([]);
      }
    );

    return () => {
      isActive = false;
      unsubArticles();
      unsubCalendar();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  return {
    articles,
    calendarItems,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalArticle,
    removeLocalArticle,
    upsertLocalCalendarItems,
  };
}

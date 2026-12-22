import { useCallback, useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import { SeoArticle } from '../types';

function getTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') return Date.parse(val) || 0;
  return 0;
}

function sortArticlesDesc(items: SeoArticle[]): SeoArticle[] {
  return [...items].sort(
    (a, b) => getTimestampMs(b.updatedAt || b.createdAt) - getTimestampMs(a.updatedAt || a.createdAt)
  );
}

export function isFirestorePermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /permission[-_ ]denied|insufficient permissions/i.test(err);
  }
  const code = 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code.toLowerCase()
    : '';
  const msg = 'message' in err && typeof (err as { message?: unknown }).message === 'string'
    ? (err as { message: string }).message
    : '';
  return (
    code === 'permission-denied' ||
    code === 'permission_denied' ||
    /permission[-_ ]denied|missing or insufficient permissions/i.test(msg)
  );
}

export interface UseArticleWriterDataOptions {
  enabled: boolean;
}

export interface UseArticleWriterDataResult {
  articles: SeoArticle[];
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalArticle: (article: SeoArticle) => void;
  removeLocalArticle: (articleId: string) => void;
}

export function useArticleWriterData({
  enabled,
}: UseArticleWriterDataOptions): UseArticleWriterDataResult {
  const { user, authReady } = useAuth();

  const [articles, setArticles] = useState<SeoArticle[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalArticle = useCallback((article: SeoArticle) => {
    setArticles((prev) => {
      const filtered = prev.filter((item) => item.id !== article.id);
      return sortArticlesDesc([article, ...filtered]);
    });
  }, []);

  const removeLocalArticle = useCallback((articleId: string) => {
    setArticles((prev) => prev.filter((item) => item.id !== articleId));
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) {
      return;
    }

    if (!uid) {
      setArticles([]);
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    // Scope listener strictly to active Article Writer usage
    if (!enabled) {
      setLoading(false);
      setError(null);
      setPermissionDenied(false);
      return;
    }

    if (!emailVerified) {
      setArticles([]);
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'Article Writer persistence requires a verified email address. Please verify your email before loading or saving articles. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const unsubscribe = onSnapshot(
      query(collection(db, 'articles'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as SeoArticle);
        setArticles(sortArticlesDesc(items));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'articles');
        } catch {
          // Structured security diagnostic logged via handleFirestoreError without crashing sibling modules
        }
        const denied = isFirestorePermissionDeniedError(err);
        setArticles([]);
        setPermissionDenied(denied);
        setError(
          denied
            ? 'Article Writer persistence is currently unavailable (Firestore permission denied). Ensure the updated article security rules are deployed before loading or saving articles. Other RankPilot SEO modules and dashboard metrics remain unaffected.'
            : err instanceof Error && err.message
            ? `Unable to load saved articles: ${err.message}`
            : 'Unable to load saved articles from Firestore.'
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
    articles,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalArticle,
    removeLocalArticle,
  };
}

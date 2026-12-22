import { useCallback, useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { isFirestorePermissionDeniedError } from './useArticleWriterData';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import type { CopilotConversation, CopilotMessage } from '../types';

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

function sortConversationsDesc(items: CopilotConversation[]): CopilotConversation[] {
  return [...items].sort(
    (a, b) => getTimestampMs(b.updatedAt || b.createdAt) - getTimestampMs(a.updatedAt || a.createdAt)
  );
}

function sortMessagesAsc(items: CopilotMessage[]): CopilotMessage[] {
  return [...items].sort(
    (a, b) => getTimestampMs(a.createdAt) - getTimestampMs(b.createdAt)
  );
}

export interface UseCopilotDataOptions {
  enabled: boolean;
}

export interface UseCopilotDataResult {
  conversations: CopilotConversation[];
  messagesByConversation: Record<string, CopilotMessage[]>;
  loading: boolean;
  error: string | null;
  permissionDenied: boolean;
  retry: () => void;
  upsertLocalConversation: (conversation: CopilotConversation) => void;
  removeLocalConversation: (conversationId: string) => void;
  setConversationMessages: (conversationId: string, messages: CopilotMessage[]) => void;
  upsertLocalMessage: (message: CopilotMessage) => void;
}

export function useCopilotData({ enabled }: UseCopilotDataOptions): UseCopilotDataResult {
  const { user, authReady } = useAuth();

  const [conversations, setConversations] = useState<CopilotConversation[]>([]);
  const [messagesByConversation, setMessagesByConversation] = useState<
    Record<string, CopilotMessage[]>
  >({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  const upsertLocalConversation = useCallback((conv: CopilotConversation) => {
    setConversations((prev) =>
      sortConversationsDesc([conv, ...prev.filter((c) => c.id !== conv.id)])
    );
  }, []);

  const removeLocalConversation = useCallback((conversationId: string) => {
    setConversations((prev) => prev.filter((c) => c.id !== conversationId));
    setMessagesByConversation((prev) => {
      if (!(conversationId in prev)) return prev;
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
  }, []);

  const setConversationMessages = useCallback(
    (conversationId: string, messages: CopilotMessage[]) => {
      setMessagesByConversation((prev) => ({
        ...prev,
        [conversationId]: sortMessagesAsc(messages),
      }));
    },
    []
  );

  const upsertLocalMessage = useCallback((message: CopilotMessage) => {
    setMessagesByConversation((prev) => {
      const existing = prev[message.conversationId] || [];
      const next = sortMessagesAsc([
        ...existing.filter((m) => m.id !== message.id),
        message,
      ]);
      return {
        ...prev,
        [message.conversationId]: next,
      };
    });
  }, []);

  const uid = user?.uid ?? null;
  const emailVerified = Boolean(user?.emailVerified);

  useEffect(() => {
    if (!authReady) return;

    if (!uid) {
      setConversations([]);
      setMessagesByConversation({});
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
      setConversations([]);
      setMessagesByConversation({});
      setLoading(false);
      setPermissionDenied(true);
      setError(
        'AI SEO Copilot history requires a verified email address. Please verify your email before saving or loading strategy conversations. Other RankPilot SEO modules remain unaffected.'
      );
      return;
    }

    let isActive = true;
    setLoading(true);
    setError(null);
    setPermissionDenied(false);

    const unsubConvs = onSnapshot(
      query(collection(db, 'copilotConversations'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const items = snap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as CopilotConversation
        );
        setConversations(sortConversationsDesc(items));
        setError(null);
        setPermissionDenied(false);
        setLoading(false);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'copilotConversations');
        } catch {
          // Structured security diagnostic logged without disrupting sibling SEO modules
        }
        const denied = isFirestorePermissionDeniedError(err);
        setConversations([]);
        setPermissionDenied(denied);
        setError(
          denied
            ? 'AI SEO Copilot persistence is currently unavailable (Firestore permission denied). Ensure updated Copilot security rules are deployed before saving or loading conversations. Other RankPilot SEO modules and dashboard metrics remain unaffected.'
            : err instanceof Error && err.message
            ? `Unable to load Copilot conversations: ${err.message}`
            : 'Unable to load Copilot conversations from Firestore.'
        );
        setLoading(false);
      }
    );

    const unsubMsgs = onSnapshot(
      query(collection(db, 'copilotMessages'), where('ownerId', '==', uid)),
      (snap) => {
        if (!isActive) return;
        const grouped: Record<string, CopilotMessage[]> = {};
        for (const d of snap.docs) {
          const msg = { id: d.id, ...d.data() } as CopilotMessage;
          if (!grouped[msg.conversationId]) grouped[msg.conversationId] = [];
          grouped[msg.conversationId].push(msg);
        }
        for (const key of Object.keys(grouped)) {
          grouped[key] = sortMessagesAsc(grouped[key]);
        }
        setMessagesByConversation(grouped);
      },
      (err) => {
        if (!isActive) return;
        try {
          handleFirestoreError(err, OperationType.LIST, 'copilotMessages');
        } catch {
          // Isolated to Copilot view
        }
      }
    );

    return () => {
      isActive = false;
      unsubConvs();
      unsubMsgs();
    };
  }, [enabled, authReady, uid, emailVerified, retryNonce]);

  return {
    conversations,
    messagesByConversation,
    loading,
    error,
    permissionDenied,
    retry,
    upsertLocalConversation,
    removeLocalConversation,
    setConversationMessages,
    upsertLocalMessage,
  };
}

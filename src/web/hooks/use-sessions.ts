import { useCallback, useEffect, useState } from 'react';
import type { AppState, ChatSessionSummary } from '../../shared/contracts';
import { api } from '../lib/api';

export function useSessions(state: AppState | null) {
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const reload = useCallback(async () => {
    try {
      const result = await api<{ sessions: ChatSessionSummary[] }>('/api/sessions');
      setSessions(result.sessions);
    } catch {
      // Keep the last known list when the read fails.
    }
  }, []);
  const threadId = state?.threadId ?? '';
  const messageCount = state?.messages.length ?? 0;
  useEffect(() => {
    void reload();
  }, [reload, threadId, messageCount]);
  return { sessions, reload };
}

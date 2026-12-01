import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pool, cancellationTransaction } from './db.ts';
import { dataRoot, ownerId } from './config.ts';
import { refresh } from './events.ts';
import { abortTurns, activeThread, cancelTurns, lockThread } from './thread.ts';
import { snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';
import type { ChatSessionSummary } from '../shared/contracts.ts';

// Custom session names live in a small JSON file under the existing data root,
// so multiple chats need no database schema change. Everything else about a
// session is the existing threads/messages rows.
const namesPath = () => join(dataRoot, 'chat-sessions.json');

export function createNamesStore(path: string) {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as { names?: unknown };
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.names !== 'object' ||
        !parsed.names
      )
        return {};
      const names: Record<string, string> = {};
      for (const [id, name] of Object.entries(parsed.names as Record<string, unknown>))
        if (typeof name === 'string' && name.trim()) names[id] = name;
      return names;
    } catch {
      return {};
    }
  };
  const write = async (names: Record<string, string>) => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    await writeFile(temporary, JSON.stringify({ names }, null, 2));
    await rename(temporary, path);
  };
  return { read, write };
}

export interface QueryClient {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface SessionsDeps {
  transact<T>(operation: (client: QueryClient) => Promise<T>): Promise<T>;
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  lockThread(client: QueryClient): Promise<{ id: string }>;
  activeThread(client: QueryClient): Promise<{ id: string }>;
  cancelTurns(
    client: QueryClient,
    threadId: string,
    options: Record<string, never>,
    analytics?: CaptureAnalytics,
  ): Promise<{ ids: unknown[]; browsers: string[] }>;
  abortTurns(ids: unknown[]): void;
  capture(analytics?: CaptureAnalytics): CaptureAnalytics;
  refresh(): void;
  names: {
    read(): Promise<Record<string, string>>;
    write(names: Record<string, string>): Promise<void>;
  };
  owner: string;
}

const autoName = (text: string | null | undefined) => {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
};

function httpError(message: string, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}

export function createSessions(deps: SessionsDeps) {
  async function listSessions(): Promise<ChatSessionSummary[]> {
    const names = await deps.names.read();
    const { rows } = await deps.query(
      `SELECT th.id, th.created_at, th.archived_at,
         (SELECT count(*)::int FROM messages m WHERE m.thread_id=th.id) AS message_count,
         (SELECT max(m.created_at) FROM messages m WHERE m.thread_id=th.id) AS last_message_at,
         (SELECT m.text FROM messages m WHERE m.thread_id=th.id AND m.role='user'
            AND m.text NOT LIKE '/%' ORDER BY m.created_at, m.id LIMIT 1) AS first_user_text
       FROM threads th WHERE th.owner_id=$1
       ORDER BY th.archived_at IS NULL DESC,
         COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.thread_id=th.id), th.created_at) DESC`,
      [deps.owner],
    );
    return rows.map((row: any) => {
      const custom = names[row.id];
      const name = custom ?? autoName(row.first_user_text);
      return {
        id: row.id,
        name: name || 'New chat',
        customName: Boolean(custom),
        active: row.archived_at === null,
        createdAt: new Date(row.created_at).toISOString(),
        lastActiveAt: new Date(row.last_message_at ?? row.created_at).toISOString(),
        messageCount: row.message_count,
      };
    });
  }

  async function renameSession(threadId: string, name: string) {
    const { rows } = await deps.query('SELECT id FROM threads WHERE id=$1 AND owner_id=$2', [
      threadId,
      deps.owner,
    ]);
    if (!rows[0]) throw httpError('That chat no longer exists.', 404);
    const names = await deps.names.read();
    const trimmed = name.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (trimmed) names[threadId] = trimmed;
    else delete names[threadId];
    await deps.names.write(names);
    deps.refresh();
    return { ok: true as const, name: trimmed };
  }

  async function switchSession(targetThreadId: string, analytics?: CaptureAnalytics) {
    const capture = deps.capture(analytics);
    const result = await deps.transact(async (client) => {
      const current = await deps.lockThread(client);
      if (current.id === targetThreadId)
        return { cancelled: null, previousThreadId: current.id, threadId: current.id };
      const target = await client.query(
        'SELECT id FROM threads WHERE id=$1 AND owner_id=$2 AND archived_at IS NOT NULL',
        [targetThreadId, deps.owner],
      );
      if (!target.rows[0]) throw httpError('That chat no longer exists.', 404);
      const cancelled = await deps.cancelTurns(client, current.id, {}, capture);
      await client.query('UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1', [
        current.id,
      ]);
      await client.query('UPDATE threads SET archived_at=NULL,updated_at=now() WHERE id=$1', [
        targetThreadId,
      ]);
      return { cancelled, previousThreadId: current.id, threadId: targetThreadId };
    });
    if (result.cancelled) deps.abortTurns(result.cancelled.ids);
    deps.refresh();
    return {
      ok: true as const,
      threadId: result.threadId,
      previousThreadId: result.previousThreadId,
      browsers: result.cancelled?.browsers ?? [],
    };
  }

  async function deleteSession(threadId: string, analytics?: CaptureAnalytics) {
    const capture = deps.capture(analytics);
    const result = await deps.transact(async (client) => {
      const current = await deps.lockThread(client);
      let cancelled: { ids: unknown[]; browsers: string[] } | null = null;
      let activeId = current.id;
      if (threadId === current.id) {
        cancelled = await deps.cancelTurns(client, current.id, {}, capture);
        await client.query('UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1', [
          current.id,
        ]);
        activeId = (await deps.activeThread(client)).id;
      }
      const target = await client.query(
        'SELECT id, archived_at FROM threads WHERE id=$1 AND owner_id=$2',
        [threadId, deps.owner],
      );
      if (!target.rows[0]) throw httpError('That chat no longer exists.', 404);
      if (target.rows[0].archived_at === null)
        throw httpError('The active chat cannot be deleted directly.');
      await client.query('DELETE FROM feedback_drafts WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query('DELETE FROM audio_messages WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query('DELETE FROM approvals WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query('DELETE FROM artifacts WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query(
        'DELETE FROM turn_events WHERE turn_id IN (SELECT id FROM turns WHERE owner_id=$1 AND thread_id=$2)',
        [deps.owner, threadId],
      );
      await client.query('DELETE FROM messages WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query('DELETE FROM turns WHERE owner_id=$1 AND thread_id=$2', [
        deps.owner,
        threadId,
      ]);
      await client.query('DELETE FROM threads WHERE owner_id=$1 AND id=$2', [deps.owner, threadId]);
      return { cancelled, threadId: activeId };
    });
    if (result.cancelled) deps.abortTurns(result.cancelled.ids);
    const names = await deps.names.read();
    if (threadId in names) {
      delete names[threadId];
      await deps.names.write(names);
    }
    deps.refresh();
    return {
      ok: true as const,
      threadId: result.threadId,
      browsers: result.cancelled?.browsers ?? [],
    };
  }

  return { listSessions, renameSession, switchSession, deleteSession };
}

const production = createSessions({
  transact: (operation) => cancellationTransaction(operation, pool),
  query: (text, params) => pool.query(text, params),
  lockThread: (client) => lockThread(client as any),
  activeThread: (client) => activeThread(client as any),
  cancelTurns: (client, threadId, options, analytics) =>
    cancelTurns(client as any, threadId, options, analytics) as Promise<{
      ids: unknown[];
      browsers: string[];
    }>,
  abortTurns: (ids) => abortTurns(ids as string[]),
  capture: (analytics) => snapshotAnalytics(analytics) as CaptureAnalytics,
  refresh,
  names: createNamesStore(namesPath()),
  owner: ownerId,
});

export const { listSessions, renameSession, switchSession, deleteSession } = production;

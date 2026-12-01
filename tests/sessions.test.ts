import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import test from 'node:test';
import { createNamesStore, createSessions, type SessionsDeps } from '../src/server/sessions.ts';

const OWNER = 'test-owner';
const CURRENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const FRESH = '33333333-3333-4333-8333-333333333333';

type Recorded = { text: string; params?: unknown[] };

// A stubbed query layer: records every statement and answers the handful of
// SELECT shapes sessions.ts issues. No Postgres needed.
function fakeHarness(options?: {
  currentId?: string;
  existingThreads?: Record<string, { archived_at: Date | null }>;
  listRows?: any[];
  names?: Record<string, string>;
}) {
  const currentId = options?.currentId ?? CURRENT;
  const threads =
    options?.existingThreads ??
    ({
      [CURRENT]: { archived_at: null },
      [OTHER]: { archived_at: new Date('2026-11-30T10:00:00Z') },
    } as Record<string, { archived_at: Date | null }>);
  const recorded: Recorded[] = [];
  const calls = {
    cancelTurns: [] as string[],
    abortTurns: [] as unknown[],
    refresh: 0,
    activeThread: 0,
  };
  const names = { ...(options?.names ?? {}) };
  const writes: Record<string, string>[] = [];

  const answer = async (text: string, params?: unknown[]) => {
    recorded.push({ text, params });
    if (text.startsWith('SELECT th.id, th.created_at')) return { rows: options?.listRows ?? [] };
    if (text === 'SELECT id FROM threads WHERE id=$1 AND owner_id=$2') {
      const id = params?.[0] as string;
      return { rows: threads[id] ? [{ id }] : [] };
    }
    if (text === 'SELECT id FROM threads WHERE id=$1 AND owner_id=$2 AND archived_at IS NOT NULL') {
      const id = params?.[0] as string;
      return { rows: threads[id] && threads[id].archived_at !== null ? [{ id }] : [] };
    }
    if (text === 'SELECT id, archived_at FROM threads WHERE id=$1 AND owner_id=$2') {
      const id = params?.[0] as string;
      return { rows: threads[id] ? [{ id, archived_at: threads[id].archived_at }] : [] };
    }
    if (text.startsWith('UPDATE threads SET archived_at=now()')) {
      threads[params?.[0] as string].archived_at = new Date();
      return { rows: [] };
    }
    if (text.startsWith('UPDATE threads SET archived_at=NULL')) {
      threads[params?.[0] as string].archived_at = null;
      return { rows: [] };
    }
    if (text.startsWith('DELETE FROM')) return { rows: [] };
    throw new Error(`unexpected statement: ${text}`);
  };

  const client = { query: answer };
  const deps: SessionsDeps = {
    transact: async (operation) => operation(client),
    query: answer,
    lockThread: async () => ({ id: currentId }),
    activeThread: async () => {
      calls.activeThread++;
      return { id: FRESH };
    },
    cancelTurns: async (_client, threadId) => {
      calls.cancelTurns.push(threadId);
      return { ids: [`turn-of-${threadId}`], browsers: [`browser-of-${threadId}`] };
    },
    abortTurns: (ids) => {
      calls.abortTurns.push(ids);
    },
    capture: (() => ({})) as unknown as SessionsDeps['capture'],
    refresh: () => {
      calls.refresh++;
    },
    names: {
      read: async () => ({ ...names }),
      write: async (next) => {
        writes.push(next);
        for (const key of Object.keys(names)) if (!(key in next)) delete names[key];
        Object.assign(names, next);
      },
    },
    owner: OWNER,
  };
  return { deps, recorded, calls, names, writes, threads };
}

const texts = (recorded: Recorded[]) => recorded.map((entry) => entry.text);

test('listSessions maps rows, custom names, auto-names and fallbacks', async () => {
  const { deps } = fakeHarness({
    names: { [OTHER]: 'Weekly report' },
    listRows: [
      {
        id: CURRENT,
        created_at: new Date('2026-12-01T09:00:00Z'),
        archived_at: null,
        message_count: 3,
        last_message_at: new Date('2026-12-01T10:00:00Z'),
        first_user_text: 'Clean up   the agent\nworkspace please',
      },
      {
        id: OTHER,
        created_at: new Date('2026-11-30T09:00:00Z'),
        archived_at: new Date('2026-12-01T08:00:00Z'),
        message_count: 12,
        last_message_at: new Date('2026-11-30T12:00:00Z'),
        first_user_text: 'ignored',
      },
      {
        id: 'empty-thread',
        created_at: new Date('2026-11-29T09:00:00Z'),
        archived_at: new Date('2026-12-01T08:00:00Z'),
        message_count: 0,
        last_message_at: null,
        first_user_text: null,
      },
    ],
  });
  const sessions = await createSessions(deps).listSessions();
  assert.equal(sessions.length, 3);
  const [current, other, empty] = sessions;
  assert.equal(current.active, true);
  assert.equal(current.name, 'Clean up the agent workspace please');
  assert.equal(current.customName, false);
  assert.equal(current.messageCount, 3);
  assert.equal(current.lastActiveAt, '2026-12-01T10:00:00.000Z');
  assert.equal(other.active, false);
  assert.equal(other.name, 'Weekly report');
  assert.equal(other.customName, true);
  assert.equal(empty.name, 'New chat');
  assert.equal(empty.lastActiveAt, '2026-11-29T09:00:00.000Z');
});

test('listSessions truncates long first messages into the auto-name', async () => {
  const { deps } = fakeHarness({
    listRows: [
      {
        id: CURRENT,
        created_at: new Date('2026-12-01T09:00:00Z'),
        archived_at: null,
        message_count: 1,
        last_message_at: null,
        first_user_text: 'x'.repeat(120),
      },
    ],
  });
  const [session] = await createSessions(deps).listSessions();
  assert.equal(session.name, `${'x'.repeat(57)}…`);
  assert.ok(session.name.length <= 60);
  assert.ok(session.name.endsWith('…'));
});

test('switchSession archives the current thread and restores the target', async () => {
  const { deps, recorded, calls } = fakeHarness();
  const result = await createSessions(deps).switchSession(OTHER);
  const statements = texts(recorded);
  const archiveCurrent = statements.indexOf(
    'UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1',
  );
  const restoreTarget = statements.indexOf(
    'UPDATE threads SET archived_at=NULL,updated_at=now() WHERE id=$1',
  );
  assert.deepEqual(calls.cancelTurns, [CURRENT]);
  assert.ok(archiveCurrent > -1 && restoreTarget > archiveCurrent);
  assert.deepEqual(recorded[archiveCurrent].params, [CURRENT]);
  assert.deepEqual(recorded[restoreTarget].params, [OTHER]);
  assert.deepEqual(calls.abortTurns, [[`turn-of-${CURRENT}`]]);
  assert.equal(calls.refresh, 1);
  assert.equal(result.threadId, OTHER);
  assert.equal(result.previousThreadId, CURRENT);
  assert.deepEqual(result.browsers, [`browser-of-${CURRENT}`]);
});

test('switchSession to the already-active chat is a no-op', async () => {
  const { deps, recorded, calls } = fakeHarness();
  const result = await createSessions(deps).switchSession(CURRENT);
  assert.equal(result.threadId, CURRENT);
  assert.deepEqual(calls.cancelTurns, []);
  assert.equal(texts(recorded).filter((text) => text.startsWith('UPDATE')).length, 0);
  assert.equal(calls.refresh, 1);
});

test('switchSession rejects a missing or active target with 404', async () => {
  const { deps } = fakeHarness();
  await assert.rejects(
    createSessions(deps).switchSession('99999999-9999-4999-8999-999999999999'),
    (error: any) => {
      assert.equal(error.statusCode, 404);
      return true;
    },
  );
});

test('deleteSession removes every child row before the thread in one transaction', async () => {
  const { deps, recorded, calls } = fakeHarness();
  const result = await createSessions(deps).deleteSession(OTHER);
  const statements = texts(recorded);
  const deletes = statements.filter((text) => text.startsWith('DELETE FROM'));
  assert.deepEqual(deletes, [
    'DELETE FROM feedback_drafts WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM audio_messages WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM approvals WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM artifacts WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM turn_events WHERE turn_id IN (SELECT id FROM turns WHERE owner_id=$1 AND thread_id=$2)',
    'DELETE FROM messages WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM turns WHERE owner_id=$1 AND thread_id=$2',
    'DELETE FROM threads WHERE owner_id=$1 AND id=$2',
  ]);
  for (const [index, entry] of recorded
    .filter((entry) => entry.text.startsWith('DELETE FROM'))
    .entries())
    assert.deepEqual(entry.params, [OWNER, OTHER], `delete ${index} params`);
  // deleting a non-active chat never touches turns or the active thread
  assert.deepEqual(calls.cancelTurns, []);
  assert.equal(calls.activeThread, 0);
  assert.equal(result.threadId, CURRENT);
});

test('deleteSession of the active chat replaces it first, then deletes', async () => {
  const { deps, recorded, calls } = fakeHarness();
  const result = await createSessions(deps).deleteSession(CURRENT);
  const statements = texts(recorded);
  assert.deepEqual(calls.cancelTurns, [CURRENT]);
  const archiveCurrent = statements.indexOf(
    'UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1',
  );
  const deleteThread = statements.indexOf('DELETE FROM threads WHERE owner_id=$1 AND id=$2');
  assert.ok(archiveCurrent > -1 && deleteThread > archiveCurrent);
  assert.equal(calls.activeThread, 1);
  assert.equal(result.threadId, FRESH);
  assert.deepEqual(calls.abortTurns, [[`turn-of-${CURRENT}`]]);
  assert.deepEqual(result.browsers, [`browser-of-${CURRENT}`]);
});

test('deleteSession refuses an inconsistent active target and reports missing chats', async () => {
  const { deps } = fakeHarness();
  await assert.rejects(
    createSessions(deps).deleteSession('99999999-9999-4999-8999-999999999999'),
    (error: any) => {
      assert.equal(error.statusCode, 404);
      return true;
    },
  );
  // a second non-current active row would mean corrupted state; it must not be deleted
  const { deps: deps2 } = fakeHarness({
    existingThreads: {
      [CURRENT]: { archived_at: null },
      [OTHER]: { archived_at: null },
    },
  });
  await assert.rejects(createSessions(deps2).deleteSession(OTHER), (error: any) => {
    assert.equal(error.statusCode, 409);
    return true;
  });
});

test('deleteSession drops the custom name entry', async () => {
  const { deps, names } = fakeHarness({ names: { [OTHER]: 'Old name' } });
  await createSessions(deps).deleteSession(OTHER);
  assert.deepEqual(names, {});
});

test('renameSession trims, stores and clears custom names', async () => {
  const { deps, names } = fakeHarness();
  const sessions = createSessions(deps);
  const renamed = await sessions.renameSession(OTHER, '  My   research\nchat  ');
  assert.equal(renamed.name, 'My research chat');
  assert.equal(names[OTHER], 'My research chat');
  // empty name restores the auto-name
  const cleared = await sessions.renameSession(OTHER, '   ');
  assert.equal(cleared.name, '');
  assert.deepEqual(names, {});
  await assert.rejects(
    sessions.renameSession('99999999-9999-4999-8999-999999999999', 'x'),
    (error: any) => {
      assert.equal(error.statusCode, 404);
      return true;
    },
  );
});

test('names store writes atomically and tolerates missing or corrupt files', async () => {
  const directory = await mkdtemp(nodePath.join(tmpdir(), 'nod-sessions-'));
  const path = nodePath.join(directory, 'chat-sessions.json');
  const store = createNamesStore(path);
  assert.deepEqual(await store.read(), {});
  await store.write({ [OTHER]: 'Weekly report' });
  const files = await readdir(directory);
  assert.deepEqual(files, ['chat-sessions.json']);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    names: { [OTHER]: 'Weekly report' },
  });
  assert.deepEqual(await store.read(), { [OTHER]: 'Weekly report' });
  // entries that are blank or not strings are dropped on read
  await store.write({ [OTHER]: 'Weekly report', bad: '' } as Record<string, string>);
  assert.deepEqual(await store.read(), { [OTHER]: 'Weekly report' });
});

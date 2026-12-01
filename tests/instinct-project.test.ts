/* Project-folder mode: one folder shared on purpose, for now, with the file tools following
   it and the share ending when the user closes it. Real folders in a temp dir, no Telegram. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import type { InstinctTransport } from '../src/ports/instinct-link.ts';
import {
  createApprovals,
  createInstinctRoute,
  createModeStore,
  sharedPrompt,
} from '../src/server/instinct-link/index.ts';
import { createInstinctLink } from '../src/server/instinct-link/link.ts';
import { createProjectSession, sessionFiles } from '../src/server/instinct-link/project-session.ts';

const signal = () => new AbortController().signal;

function fakeTransport() {
  const sent: string[] = [];
  const listeners = new Set<(line: string) => void>();
  const transport: InstinctTransport = {
    send: async (line) => {
      sent.push(line);
    },
    onLine: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {},
  };
  return { transport, sent, receive: (line: string) => listeners.forEach((l) => l(line)) };
}

async function folders() {
  const base = await mkdtemp(nodePath.join(tmpdir(), 'nod-project-'));
  const alpha = nodePath.join(base, 'alpha');
  const beta = nodePath.join(base, 'beta');
  await mkdir(alpha);
  await mkdir(beta);
  await writeFile(nodePath.join(alpha, 'notes.txt'), 'alpha notes');
  await writeFile(nodePath.join(beta, 'notes.txt'), 'beta notes');
  return { base, alpha, beta };
}

test('sharing one folder drives the file tools, and closing it takes access away', async () => {
  const { alpha } = await folders();
  const session = await createProjectSession({ approve: async () => true });
  assert.equal(session.state(), null);
  await assert.rejects(async () => session.files().read('notes.txt'), /No folder is shared/);

  const shared = await session.open(alpha);
  assert.equal(shared.name, 'alpha');
  assert.equal(shared.path, alpha);
  assert.equal(session.state()?.name, 'alpha');
  assert.equal(await sessionFiles(session).read('notes.txt'), 'alpha notes');

  session.close();
  assert.equal(session.state(), null);
  await assert.rejects(async () => session.files().read('notes.txt'), /No folder is shared/);
});

test('exactly one folder at a time: sharing a second one replaces the first', async () => {
  const { alpha, beta } = await folders();
  const session = await createProjectSession({ approve: async () => true });
  await session.open(alpha);
  await session.open(beta);
  assert.equal(session.state()?.name, 'beta');
  assert.equal(await sessionFiles(session).read('notes.txt'), 'beta notes');
});

test('a relative path, a missing folder and a whole drive are refused', async () => {
  const { alpha } = await folders();
  const session = await createProjectSession({ approve: async () => true });
  await assert.rejects(session.open('alpha'), /absolute path/);
  await assert.rejects(session.open(nodePath.join(alpha, 'nope')), /does not exist/);
  await assert.rejects(session.open(nodePath.join(alpha, 'notes.txt')), /is not a folder/);
  await assert.rejects(session.open('/'), /whole drive is refused/);
  assert.equal(session.state(), null);
});

test('the shared folder travels with the message, and only while it is open', async () => {
  const { alpha } = await folders();
  const session = await createProjectSession({ approve: async () => true });
  assert.equal(sharedPrompt(null, 'hi'), 'hi');
  await session.open(alpha);
  const prompt = sharedPrompt(session.state(), 'hi');
  assert.match(prompt, /^Project folder: alpha at /);
  assert.match(prompt, /need my approval\.\n\nhi$/);
});

test('the routes share and close a folder, and closing denies what was waiting', async () => {
  const { alpha } = await folders();
  const fake = fakeTransport();
  const approvals = createApprovals();
  const session = await createProjectSession({ approve: approvals.approve });
  const link = createInstinctLink({ transport: fake.transport, files: sessionFiles(session) });
  const mode = createModeStore(
    nodePath.join(await mkdtemp(nodePath.join(tmpdir(), 'nod-mode-')), 'm.json'),
  );
  const route = createInstinctRoute({ link, approvals, mode, folder: session });
  const app = Fastify();
  route.registerRoutes(app);
  await app.ready();

  const before = (await app.inject({ method: 'GET', url: '/api/instinct-link' })).json();
  assert.equal(before.shared, null);
  assert.equal(before.project, null);

  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/instinct-link/folder', payload: {} }))
      .statusCode,
    400,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/instinct-link/folder',
        payload: { path: 'relative/folder' },
      })
    ).statusCode,
    400,
  );

  const shared = await app.inject({
    method: 'POST',
    url: '/api/instinct-link/folder',
    payload: { path: alpha },
  });
  assert.equal(shared.statusCode, 200);
  assert.equal(shared.json().shared.name, 'alpha');
  assert.equal(shared.json().project, 'alpha');

  // A request that is waiting for an approval is denied when the folder closes.
  approvals.setNotify(async () => undefined);
  const approval = approvals.approve({ kind: 'edit', summary: 'edit notes.txt' }, signal());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(approvals.pending().length, 1);
  const closed = await app.inject({ method: 'DELETE', url: '/api/instinct-link/folder' });
  assert.equal(closed.statusCode, 200);
  assert.equal(closed.json().shared, null);
  assert.equal(await approval, false);
  assert.equal(approvals.pending().length, 0);

  await app.close();
});

test('switching back to the Nod model ends the share too', async () => {
  const { alpha } = await folders();
  const fake = fakeTransport();
  const approvals = createApprovals();
  const session = await createProjectSession({ approve: approvals.approve });
  const link = createInstinctLink({ transport: fake.transport, files: sessionFiles(session) });
  const mode = createModeStore(
    nodePath.join(await mkdtemp(nodePath.join(tmpdir(), 'nod-mode-')), 'm.json'),
  );
  const route = createInstinctRoute({ link, approvals, mode, folder: session });
  const app = Fastify();
  route.registerRoutes(app);
  await app.ready();

  await app.inject({ method: 'POST', url: '/api/instinct-link/folder', payload: { path: alpha } });
  const switched = await app.inject({
    method: 'PUT',
    url: '/api/instinct-link/mode',
    payload: { mode: 'nod' },
  });
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json().shared, null);
  assert.equal(session.state(), null);
  await app.close();
});

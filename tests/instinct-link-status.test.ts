/* Connection status and resend for the Instinct link. Everything here runs without Telegram,
   without a browser and without Nod's model: a fake transport stands in for the bridge
   process, exactly like the existing instinct-link suite. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import type { InstinctTransport } from '../src/ports/instinct-link.ts';
import {
  createApprovals,
  createInstinctRoute,
  createModeStore,
} from '../src/server/instinct-link/index.ts';
import { LinkFailure, createInstinctLink } from '../src/server/instinct-link/link.ts';
import { parseFrame } from '../src/server/instinct-link/protocol.ts';
import { createProjectFiles } from '../src/server/instinct-link/project-files.ts';
import { linkStatusMessage } from '../src/web/lib/instinct-status.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const signal = () => new AbortController().signal;
const idOf = (line: string) => parseFrame(line)!.id;

function fakeTransport(options: { failSend?: string; dead?: string } = {}) {
  const sent: string[] = [];
  const listeners = new Set<(line: string) => void>();
  const transport: InstinctTransport = {
    send: async (line) => {
      if (options.failSend) throw new Error(options.failSend);
      sent.push(line);
    },
    onLine: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {},
  };
  if (options.dead)
    transport.state = () => ({ state: 'unreachable', detail: options.dead!, at: Date.now() });
  return { transport, sent, receive: (line: string) => listeners.forEach((l) => l(line)) };
}

async function project() {
  const root = await mkdtemp(nodePath.join(tmpdir(), 'nod-link-status-'));
  return { root };
}

test('the status line names a dead backend and a dead bridge, and stays quiet otherwise', () => {
  const base = { available: true, mode: 'instinct' as const, approvals: [] };
  assert.equal(linkStatusMessage(null, ''), '');
  assert.match(
    linkStatusMessage(null, 'Failed to fetch'),
    /backend is unreachable.*Failed to fetch/,
  );
  assert.equal(linkStatusMessage({ ...base, mode: 'nod' }, ''), '');
  assert.equal(linkStatusMessage({ ...base, available: false }, ''), '');
  assert.equal(
    linkStatusMessage({ ...base, link: { state: 'connected', detail: '', at: 0 } }, ''),
    '',
  );
  assert.match(
    linkStatusMessage(
      {
        ...base,
        link: { state: 'unreachable', detail: 'The bridge process exited with code 1.', at: 0 },
      },
      '',
    ),
    /Instinct link unreachable: The bridge process exited with code 1\./,
  );
});

test('a bridge failure answer fails the request and leaves it resendable under the same id', async () => {
  const fake = fakeTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: fake.transport, files });
  const failure = await (async () => {
    const turn = link.ask('hi', signal());
    await tick();
    const id = idOf(fake.sent[0]!);
    fake.receive(`NOD#${id} TEXT Instinct link failed: Telegram app id/hash are not set.`);
    return {
      id,
      error: await turn.then(
        () => undefined,
        (error: unknown) => error,
      ),
    };
  })();
  assert.ok(failure.error instanceof LinkFailure);
  assert.equal(failure.error.reason, 'bridge');
  assert.equal(failure.error.requestId, failure.id);
  assert.equal(link.status().state, 'unreachable');
  assert.match(link.status().detail, /Telegram app id\/hash are not set/);

  const resent = link.resend(failure.id, signal());
  await tick();
  assert.equal(fake.sent.length, 2);
  assert.equal(idOf(fake.sent[1]!), failure.id, 'the resend reuses the same request id');
  fake.receive(`NOD#${failure.id} TEXT answer after resend`);
  assert.equal(await resent, 'answer after resend');
  assert.equal(link.status().state, 'connected', 'a real answer clears the failed state');
});

test('a timeout fails visibly with its request id and does not look like a delivered answer', async () => {
  const fake = fakeTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: fake.transport, files, answerMillis: 30 });
  const error = await link.ask('hi', signal()).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  assert.ok(error instanceof LinkFailure);
  assert.equal(error.reason, 'timeout');
  assert.match(error.message, /did not answer in time/);
  assert.equal(error.requestId, idOf(fake.sent[0]!));
  await assert.rejects(link.resend('deadbeef', signal()), /no longer waiting to be resent/);
});

test('a transport that cannot send is reported as unreachable, not as an answer', async () => {
  const fake = fakeTransport({ failSend: 'spawn python ENOENT' });
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: fake.transport, files });
  const error = await link.ask('hi', signal()).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  assert.ok(error instanceof LinkFailure);
  assert.equal(error.reason, 'transport');
  assert.equal(link.status().state, 'unreachable');
  assert.match(link.status().detail, /spawn python ENOENT/);

  const dead = fakeTransport({ dead: 'The Instinct bridge process exited with code 1.' });
  const deadFiles = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const deadLink = createInstinctLink({ transport: dead.transport, files: deadFiles });
  assert.equal(deadLink.status().state, 'unreachable');
  assert.match(deadLink.status().detail, /exited with code 1/);
});

test('the route exposes the failed request and resend posts the answer with the same id', async () => {
  const fake = fakeTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: fake.transport, files });
  const mode = createModeStore(
    nodePath.join(await mkdtemp(nodePath.join(tmpdir(), 'nod-mode-')), 'm.json'),
  );
  const route = createInstinctRoute({ link, approvals: createApprovals(), mode });
  const replies: string[] = [];
  const context = {
    channel: 'web',
    currentMessageId: 'm1',
    prompt: 'what is in the project?',
    signal: signal(),
    reply: async (text: string) => void replies.push(text),
  } as never;

  const turn = route.runTurn(context, async () => ({ status: 'succeeded' as const }));
  await tick();
  const id = idOf(fake.sent[0]!);
  fake.receive(`NOD#${id} TEXT Instinct link failed: Telegram is not available.`);
  await assert.rejects(turn);

  const app = Fastify();
  route.registerRoutes(app);
  await app.ready();
  const status = (await app.inject({ method: 'GET', url: '/api/instinct-link' })).json();
  assert.equal(status.resend.id, id);
  assert.equal(status.resend.reason, 'bridge');
  assert.equal(status.link.state, 'unreachable');

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/instinct-link/resend',
        payload: { id: 'abcdef12' },
      })
    ).statusCode,
    404,
  );

  const resend = app.inject({
    method: 'POST',
    url: '/api/instinct-link/resend',
    payload: { id },
  });
  await tick();
  assert.equal(fake.sent.length, 2);
  assert.equal(idOf(fake.sent[1]!), id);
  fake.receive(`NOD#${id} TEXT the project holds a README and src`);
  const answer = await resend;
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(replies, ['the project holds a README and src']);
  assert.equal(answer.json().resend, null, 'a delivered answer clears the resend state');
  assert.equal(answer.json().link.state, 'connected');
  await app.close();
});

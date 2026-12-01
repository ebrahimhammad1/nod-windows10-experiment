import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import test from 'node:test';
import type { InstinctTransport } from '../src/ports/instinct-link.ts';
import { createStdioTransport } from '../src/providers/instinct-link/stdio.ts';
import {
  createApprovals,
  createInstinctRoute,
  routesToInstinct,
} from '../src/server/instinct-link/index.ts';
import { createInstinctLink } from '../src/server/instinct-link/link.ts';
import { formatFrame, parseFrame } from '../src/server/instinct-link/protocol.ts';
import { createProjectFiles } from '../src/server/instinct-link/project-files.ts';

function mockTransport() {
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
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const idOf = (line: string) => parseFrame(line)!.id;
const signal = () => new AbortController().signal;

async function project() {
  const root = await mkdtemp(nodePath.join(tmpdir(), 'nod-link-'));
  const outside = await mkdtemp(nodePath.join(tmpdir(), 'nod-outside-'));
  await writeFile(nodePath.join(root, 'a.txt'), 'hello world');
  await writeFile(nodePath.join(outside, 'secret.txt'), 'outside');
  await writeFile(nodePath.join(root, '.env'), 'KEY=1');
  await mkdir(nodePath.join(root, 'sub'));
  await symlink(outside, nodePath.join(root, 'escape'));
  await symlink(nodePath.join(outside, 'secret.txt'), nodePath.join(root, 'link.txt'));
  return { root, outside };
}

test('frames round trip and reject anything else', () => {
  const line = formatFrame('0123abcd', 'ASK', 'hi there');
  assert.deepEqual(parseFrame(line), { id: '0123abcd', kind: 'ASK', payload: 'hi there' });
  assert.equal(parseFrame('NOD#xyz ASK hi'), undefined);
  assert.equal(parseFrame('hello'), undefined);
  assert.equal(parseFrame('NOD#0123abcd NUKE x'), undefined);
  assert.throws(() => formatFrame('0123abcd', 'ASK', 'x'.repeat(4000)));
});

test('ask sends ASK with a fresh id and returns the matching TEXT only', async () => {
  const mock = mockTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  const first = link.ask('hi', signal());
  await tick();
  const id = idOf(mock.sent[0]!);
  assert.match(mock.sent[0]!, /^NOD#[a-f0-9]{8} ASK hi$/);
  mock.receive('NOD#ffffffff TEXT wrong');
  mock.receive('plain chatter');
  mock.receive(`NOD#${id} TEXT the answer`);
  assert.equal(await first, 'the answer');
  const second = link.ask('again', signal());
  await tick();
  assert.notEqual(idOf(mock.sent[1]!), id);
  mock.receive(`NOD#${id} TEXT stale`);
  await tick();
  mock.receive(`NOD#${idOf(mock.sent[1]!)} TEXT fresh`);
  assert.equal(await second, 'fresh');
});

test('ask times out and stops with the turn', async () => {
  const mock = mockTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: mock.transport, files, answerMillis: 30 });
  await assert.rejects(link.ask('hi', signal()), /did not answer in time/);
  const controller = new AbortController();
  const stopped = link.ask('hi', controller.signal);
  controller.abort(new Error('Stopped.'));
  await assert.rejects(stopped, /Stopped/);
});

test('file requests only work inside an open ask, and edit needs approval', async () => {
  const mock = mockTransport();
  const { root } = await project();
  const asked: string[] = [];
  const files = await createProjectFiles({
    root,
    approve: async (request) => {
      asked.push(request.summary);
      return asked.length > 1;
    },
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  mock.receive('NOD#aaaaaaaa READ a.txt');
  await tick();
  assert.equal(mock.sent.length, 0);
  const pending = link.ask('go', signal());
  await tick();
  const id = idOf(mock.sent[0]!);
  mock.receive(`NOD#${id} READ a.txt`);
  await tick();
  assert.equal(mock.sent[1], `NOD#${id} RESULT hello world`);
  const edit = JSON.stringify({ path: 'a.txt', edits: [{ oldText: 'world', newText: 'there' }] });
  mock.receive(`NOD#${id} EDIT ${edit}`);
  await tick();
  assert.match(mock.sent[2]!, /DENIED The owner did not approve this edit/);
  assert.equal(await readFile(nodePath.join(root, 'a.txt'), 'utf8'), 'hello world');
  mock.receive(`NOD#${id} EDIT ${edit}`);
  await tick();
  assert.match(mock.sent[3]!, /RESULT Edited a.txt/);
  assert.equal(await readFile(nodePath.join(root, 'a.txt'), 'utf8'), 'hello there');
  mock.receive(`NOD#${id} TEXT done`);
  assert.equal(await pending, 'done');
});

test('paths outside the folder, hidden files, secrets and symlinks are refused', async () => {
  const { root, outside } = await project();
  const files = await createProjectFiles({ root, approve: async () => true });
  for (const bad of [
    '../x',
    nodePath.join(outside, 'secret.txt'),
    '.env',
    'escape/secret.txt',
    'link.txt',
    'sub/../../x',
  ])
    await assert.rejects(files.read(bad), /outside|hidden|symbolic|secrets|does not exist/, bad);
  await assert.rejects(
    files.edit('link.txt', [{ oldText: 'outside', newText: 'x' }], signal()),
    /symbolic/,
  );
  assert.equal(await readFile(nodePath.join(outside, 'secret.txt'), 'utf8'), 'outside');
  assert.match(await files.read('sub'), /^$/);
});

test('edit refuses ambiguous or missing text and a file changed during approval', async () => {
  const { root } = await project();
  await writeFile(nodePath.join(root, 'dup.txt'), 'aa');
  let files: Awaited<ReturnType<typeof createProjectFiles>>;
  files = await createProjectFiles({
    root,
    approve: async () => {
      await writeFile(nodePath.join(root, 'a.txt'), 'changed');
      return true;
    },
  });
  await assert.rejects(
    files.edit('dup.txt', [{ oldText: 'a', newText: 'b' }], signal()),
    /more than once/,
  );
  await assert.rejects(
    files.edit('dup.txt', [{ oldText: 'z', newText: 'b' }], signal()),
    /not found/,
  );
  await assert.rejects(
    files.edit('a.txt', [{ oldText: 'hello', newText: 'bye' }], signal()),
    /changed while waiting/,
  );
  assert.equal(await readFile(nodePath.join(root, 'a.txt'), 'utf8'), 'changed');
});

test('run needs approval, runs in the folder and is never run on denial', async () => {
  const { root } = await project();
  let allow = false;
  const files = await createProjectFiles({ root, approve: async () => allow });
  await assert.rejects(files.run('echo hi > ran.txt', signal()), /did not approve/);
  await assert.rejects(readFile(nodePath.join(root, 'ran.txt')));
  allow = true;
  const output = await files.run(`node -e "console.log(process.cwd())"`, signal());
  assert.match(output, /^exit 0/);
  assert.ok(output.includes(nodePath.basename(root)));
});

test('approvals notify the chat, wait for the owner and fail closed', async () => {
  const approvals = createApprovals({ millis: 50 });
  const none = await approvals.approve({ kind: 'run', summary: 's' }, signal());
  assert.equal(none, false);
  const messages: string[] = [];
  approvals.setNotify(async (text) => void messages.push(text));
  const yes = approvals.approve({ kind: 'run', summary: 'Run: ls' }, signal());
  await tick();
  const [{ code }] = approvals.pending() as [{ code: string }];
  assert.match(messages[0]!, new RegExp(`Approval code: ${code}`));
  assert.equal(approvals.decide(code, true), true);
  assert.equal(await yes, true);
  assert.equal(approvals.decide(code, true), false);
  assert.equal(await approvals.approve({ kind: 'edit', summary: 'e' }, signal()), false);
  assert.equal(approvals.pending().length, 0);
});

test('only plain owner chat turns go to Instinct; the rest use the model', async () => {
  const base = { channel: 'web', currentMessageId: 'm1', prompt: 'hi' } as never;
  assert.equal(routesToInstinct(base), true);
  for (const extra of [
    { background: true },
    { automatic: true },
    { resumed: true },
    { channel: 'telegram' },
    { currentMessageId: undefined },
    { prompt: '  ' },
    { taskContext: {} },
  ])
    assert.equal(routesToInstinct({ ...(base as object), ...extra } as never), false);

  const mock = mockTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  const route = createInstinctRoute({ link, approvals: createApprovals() });
  const replies: string[] = [];
  const context = {
    ...(base as object),
    signal: signal(),
    reply: async (t: string) => void replies.push(t),
  } as never;
  let modelCalls = 0;
  const fallback = async () => {
    modelCalls++;
    return { status: 'succeeded' as const };
  };
  const turn = route.runTurn(context, fallback);
  await tick();
  mock.receive(`NOD#${idOf(mock.sent[0]!)} TEXT hello from Instinct`);
  assert.deepEqual(await turn, { status: 'succeeded' });
  assert.deepEqual(replies, ['hello from Instinct']);
  assert.equal(modelCalls, 0);
  await route.runTurn({ ...(context as object), channel: 'telegram' } as never, fallback);
  assert.equal(modelCalls, 1);
});

test('stdio transport escapes newlines both ways', async () => {
  const script = `process.stdin.on('data',d=>process.stdout.write(d))`;
  const transport = createStdioTransport({ command: process.execPath, args: ['-e', script] });
  const got = new Promise<string>((resolve) => transport.onLine(resolve));
  await transport.send('NOD#0123abcd ASK line one\nline two \\ end');
  assert.equal(await got, 'NOD#0123abcd ASK line one\nline two \\ end');
  await transport.close();
});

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
  createModeStore,
  routesToInstinct,
} from '../src/server/instinct-link/index.ts';
import { createInstinctLink } from '../src/server/instinct-link/link.ts';
import {
  chunkFrames,
  formatFrame,
  parseFrame,
  maxFrameBytes,
} from '../src/server/instinct-link/protocol.ts';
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
  const code = approvals.pending()[0]!.code;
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

test('long messages are split into MORE frames that rejoin exactly, in both directions', async () => {
  const text = `${'word '.repeat(300)}\n  indented \u00e9\u4e2d\u{1f600} ${'x'.repeat(9000)}end`;
  const lines = chunkFrames('0123abcd', 'ASK', text);
  assert.ok(lines.length > 2);
  for (const line of lines) assert.ok(Buffer.byteLength(line) <= maxFrameBytes);
  const frames = lines.map((line) => parseFrame(line)!);
  assert.deepEqual(
    frames.slice(0, -1).map((f) => f.kind),
    Array(lines.length - 1).fill('MORE'),
  );
  assert.equal(frames.at(-1)!.kind, 'ASK');
  assert.equal(frames.map((f) => f.payload).join(''), text);

  const mock = mockTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  const pending = link.ask(text, signal());
  await tick();
  const id = idOf(mock.sent[0]!);
  assert.deepEqual(mock.sent.map((line) => parseFrame(line)!.payload).join(''), text);
  for (const line of chunkFrames(id, 'TEXT', text)) mock.receive(line);
  assert.equal(await pending, text);
});

test('a long file is returned in chunks and a long EDIT payload is reassembled', async () => {
  const mock = mockTransport();
  const { root } = await project();
  const big = Array.from({ length: 1000 }, (_, i) => `line ${i} of text`).join('\n');
  await writeFile(nodePath.join(root, 'big.txt'), big);
  const files = await createProjectFiles({ root, approve: async () => true });
  const link = createInstinctLink({ transport: mock.transport, files });
  const pending = link.ask('go', signal());
  await tick();
  const id = idOf(mock.sent[0]!);
  mock.receive(`NOD#${id} READ big.txt`);
  await tick();
  const reply = mock.sent.slice(1).map((line) => parseFrame(line)!);
  assert.equal(reply.at(-1)!.kind, 'RESULT');
  assert.equal(reply.map((f) => f.payload).join(''), big);
  const edit = JSON.stringify({
    path: 'big.txt',
    edits: [{ oldText: 'line 1 of text\nline 2 of text\n', newText: `${'y'.repeat(6000)}\n` }],
  });
  const before = mock.sent.length;
  const first = edit.indexOf('line 1');
  const lines = chunkFrames(id, 'EDIT', edit);
  assert.ok(first > 0 && lines.length > 1);
  for (const line of lines) mock.receive(line);
  await tick();
  assert.equal(parseFrame(mock.sent[before]!)!.kind, 'RESULT');
  assert.ok((await readFile(nodePath.join(root, 'big.txt'), 'utf8')).includes('y'.repeat(6000)));
  mock.receive(`NOD#${id} TEXT ok`);
  await pending;
});

test('mode switch decides who answers, persists, and denies waiting approvals', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'nod-mode-'));
  const file = nodePath.join(dir, 'sub', 'mode.json');
  const store = createModeStore(file);
  assert.equal(store.get(), 'instinct');
  store.set('nod');
  assert.equal(createModeStore(file).get(), 'nod');
  assert.equal(createModeStore(nodePath.join(dir, 'missing.json')).get(), 'instinct');

  const mock = mockTransport();
  const files = await createProjectFiles({
    root: (await project()).root,
    approve: async () => false,
  });
  const link = createInstinctLink({ transport: mock.transport, files });
  const route = createInstinctRoute({ link, approvals: createApprovals(), mode: store });
  const replies: string[] = [];
  const context = {
    channel: 'web',
    currentMessageId: 'm1',
    prompt: 'hi',
    signal: signal(),
    reply: async (t: string) => void replies.push(t),
  } as never;
  let modelCalls = 0;
  await route.runTurn(context, async () => {
    modelCalls++;
    return { status: 'succeeded' as const };
  });
  assert.equal(modelCalls, 1);
  assert.equal(mock.sent.length, 0);
  store.set('instinct');
  const turn = route.runTurn(context, async () => ({ status: 'succeeded' as const }));
  await tick();
  assert.equal(mock.sent.length, 1);
  mock.receive(`NOD#${idOf(mock.sent[0]!)} TEXT from Instinct`);
  await turn;
  assert.deepEqual(replies, ['from Instinct']);
});

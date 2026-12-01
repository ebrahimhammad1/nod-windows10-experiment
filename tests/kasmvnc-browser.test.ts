import assert from 'node:assert/strict';
import test from 'node:test';
import type { Computer } from '../src/ports/computer.ts';
import {
  createSelectableBrowserComputer,
  probeKasmvncBrowser,
  resolveBrowserBackend,
} from '../src/providers/kasmvnc-browser/index.ts';

function recorder(name: string, calls: string[]): Computer {
  return new Proxy({} as Computer, {
    get: (_target, method: string) => {
      if (['then', 'signInMethods', 'selectSignInMethod'].includes(method)) return undefined;
      return async (...args: unknown[]) => {
        calls.push(`${name}.${method}`);
        void args;
        return method === 'act' ? { text: name, url: 'https://example.com' } : undefined;
      };
    },
  });
}

test('the Nod browser is the default and a bad setting falls back to it', () => {
  assert.deepEqual(resolveBrowserBackend({}), { backend: 'nod' });
  assert.deepEqual(resolveBrowserBackend({ NOD_BROWSER_BACKEND: 'nod' }), { backend: 'nod' });
  const unknown = resolveBrowserBackend({ NOD_BROWSER_BACKEND: 'selkies' });
  assert.equal(unknown.backend, 'nod');
  const remote = resolveBrowserBackend({
    NOD_BROWSER_BACKEND: 'kasmvnc',
    KASMVNC_CDP_URL: 'http://192.168.1.20:9222',
  });
  assert.equal(remote.backend, 'nod');
  assert.match(remote.backend === 'nod' ? (remote.fallbackReason ?? '') : '', /this computer/);
  const credentials = resolveBrowserBackend({
    NOD_BROWSER_BACKEND: 'kasmvnc',
    KASMVNC_CDP_URL: 'http://user:pw@127.0.0.1:9222',
  });
  assert.equal(credentials.backend, 'nod');
});

test('kasmvnc uses loopback defaults', () => {
  assert.deepEqual(resolveBrowserBackend({ NOD_BROWSER_BACKEND: 'KasmVNC' }), {
    backend: 'kasmvnc',
    cdpUrl: 'http://127.0.0.1:9222',
    viewerUrl: 'http://localhost:6901',
  });
});

test('the probe reports a missing or non-browser endpoint', async () => {
  const down = await probeKasmvncBrowser('http://127.0.0.1:9', {
    fetch: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  assert.equal(down.ok, false);
  const wrong = await probeKasmvncBrowser('http://127.0.0.1:9222', {
    fetch: async () => new Response('{}'),
  });
  assert.equal(wrong.ok, false);
  const up = await probeKasmvncBrowser('http://127.0.0.1:9222', {
    fetch: async () => new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://x' })),
  });
  assert.equal(up.ok, true);
});

test('a running KasmVNC browser is used and the choice stays for the task', async () => {
  const calls: string[] = [];
  let probes = 0;
  const computer = createSelectableBrowserComputer({
    nod: recorder('nod', calls),
    kasmvnc: recorder('kasm', calls),
    probe: async () => {
      probes += 1;
      return { ok: true };
    },
  });
  await computer.act('t1', { action: 'open', url: 'https://example.com' });
  await computer.act('t1', { action: 'snapshot' });
  await computer.screenshot('t1');
  assert.equal(probes, 1);
  assert.deepEqual(calls, ['kasm.act', 'kasm.act', 'kasm.screenshot']);
});

test('a KasmVNC browser that is not running falls back to Nod and does not switch mid-task', async () => {
  const calls: string[] = [];
  const reasons: string[] = [];
  let running = false;
  const computer = createSelectableBrowserComputer({
    nod: recorder('nod', calls),
    kasmvnc: recorder('kasm', calls),
    probe: async () => (running ? { ok: true } : { ok: false, reason: 'not running' }),
    onFallback: (reason) => reasons.push(reason),
  });
  await computer.act('t1', { action: 'open', url: 'https://example.com' });
  running = true;
  await computer.act('t1', { action: 'snapshot' });
  assert.deepEqual(calls, ['nod.act', 'nod.act']);
  assert.deepEqual(reasons, ['not running']);
  await computer.close('t1');
  await computer.act('t1', { action: 'open', url: 'https://example.com' });
  assert.equal(calls.at(-1), 'kasm.act');
});

test('a thread that never acted uses the Nod browser', async () => {
  const calls: string[] = [];
  const computer = createSelectableBrowserComputer({
    nod: recorder('nod', calls),
    kasmvnc: recorder('kasm', calls),
    probe: async () => ({ ok: true }),
  });
  await computer.screenshot('idle');
  assert.deepEqual(calls, ['nod.screenshot']);
});

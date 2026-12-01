import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { InstinctTransport } from '../../ports/instinct-link.ts';

const escapeLine = (line: string) => line.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n');
const unescapeLine = (line: string) =>
  line.replace(/\\(\\|n)/g, (_, char: string) => (char === 'n' ? '\n' : '\\'));

export function createStdioTransport(options: {
  command: string;
  args?: string[];
  cwd?: string;
}): InstinctTransport {
  const child = spawn(options.command, options.args ?? [], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const listeners = new Set<(line: string) => void>();
  let failure: Error | undefined;
  let failedAt = Date.now();
  const startedAt = Date.now();
  const fail = (error: Error) => {
    failure ??= error;
    failedAt = Date.now();
  };
  child.on('error', (error) => {
    fail(new Error(`The Instinct bridge process failed: ${error.message}`));
  });
  child.on('exit', (code) => {
    fail(new Error(`The Instinct bridge process exited with code ${code}.`));
  });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    for (const listener of listeners) listener(unescapeLine(line));
  });
  return {
    async send(line) {
      if (failure) throw failure;
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(`${escapeLine(line)}\n`, (error) => (error ? reject(error) : resolve())),
      );
    },
    onLine(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    state() {
      return failure
        ? { state: 'unreachable' as const, detail: failure.message, at: failedAt }
        : { state: 'connected' as const, detail: '', at: startedAt };
    },
    async close() {
      listeners.clear();
      child.kill();
    },
  };
}

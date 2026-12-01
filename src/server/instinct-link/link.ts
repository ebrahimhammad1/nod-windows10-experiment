import { randomBytes } from 'node:crypto';
import type { InstinctTransport } from '../../ports/instinct-link.ts';
import { formatFrame, maxFrameBytes, parseFrame, type Frame } from './protocol.ts';
import { ApprovalDenied, ProjectFileError, type ProjectFiles } from './project-files.ts';

const defaultAnswerMillis = 5 * 60_000;
const resultBytes = maxFrameBytes - 200;

function fit(text: string) {
  if (Buffer.byteLength(text) <= resultBytes) return text;
  const cut = Buffer.from(text)
    .subarray(0, resultBytes - 60)
    .toString('utf8')
    .replace(/\uFFFD$/, '');
  return `${cut}\n(cut: ${Buffer.byteLength(text)} bytes in total)`;
}

export interface InstinctLink {
  ask(text: string, signal: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export function createInstinctLink(options: {
  transport: InstinctTransport;
  files: ProjectFiles;
  answerMillis?: number;
  newId?: () => string;
}): InstinctLink {
  const pending = new Map<string, { answer: (text: string) => void; signal: AbortSignal }>();
  const newId = options.newId ?? (() => randomBytes(4).toString('hex'));

  async function respond(frame: Frame, signal: AbortSignal) {
    try {
      let text: string;
      if (frame.kind === 'READ') text = await options.files.read(frame.payload.trim());
      else if (frame.kind === 'RUN') text = await options.files.run(frame.payload, signal);
      else {
        const input = JSON.parse(frame.payload) as { path?: unknown; edits?: unknown };
        if (typeof input.path !== 'string' || !Array.isArray(input.edits))
          throw new ProjectFileError('EDIT needs {"path": string, "edits": [{oldText, newText}]}.');
        const edits = input.edits.map((item: Record<string, unknown>) => {
          if (typeof item?.oldText !== 'string' || typeof item?.newText !== 'string')
            throw new ProjectFileError('Each edit needs string oldText and newText.');
          return { oldText: item.oldText, newText: item.newText };
        });
        text = await options.files.edit(input.path, edits, signal);
      }
      await options.transport.send(formatFrame(frame.id, 'RESULT', fit(text)));
    } catch (error) {
      const denied = error instanceof ApprovalDenied;
      const reason =
        error instanceof ProjectFileError || denied
          ? error.message
          : error instanceof SyntaxError
            ? 'The payload is not valid JSON.'
            : `The request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
      await options.transport.send(formatFrame(frame.id, 'DENIED', fit(reason))).catch(() => {});
    }
  }

  const stop = options.transport.onLine((line) => {
    const frame = parseFrame(line);
    const entry = frame ? pending.get(frame.id) : undefined;
    if (!frame || !entry) return;
    if (frame.kind === 'TEXT') entry.answer(frame.payload);
    else if (frame.kind === 'READ' || frame.kind === 'EDIT' || frame.kind === 'RUN')
      void respond(frame, entry.signal);
  });

  async function ask(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = newId();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), options.answerMillis ?? defaultAnswerMillis);
    const either = AbortSignal.any([signal, timeout.signal]);
    const answer = new Promise<string>((resolve, reject) => {
      pending.set(id, { answer: resolve, signal: either });
      either.addEventListener(
        'abort',
        () =>
          reject(
            signal.aborted
              ? signal.reason
              : new Error(
                  'Instinct did not answer in time. The request may still arrive later; it will be ignored.',
                ),
          ),
        { once: true },
      );
    });
    try {
      await options.transport.send(formatFrame(id, 'ASK', text.replace(/\r?\n/g, '\n')));
      return await answer;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  return {
    ask,
    async close() {
      stop();
      pending.clear();
      await options.transport.close();
    },
  };
}

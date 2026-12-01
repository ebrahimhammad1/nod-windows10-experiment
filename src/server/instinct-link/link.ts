import { randomBytes } from 'node:crypto';
import type { InstinctTransport } from '../../ports/instinct-link.ts';
import { chunkFrames, maxMessageBytes, parseFrame, type Frame } from './protocol.ts';
import { ApprovalDenied, ProjectFileError, type ProjectFiles } from './project-files.ts';

const defaultAnswerMillis = 5 * 60_000;
const resultBytes = 64 * 1024;
const recentLimit = 8;

/* The stdio adapter answers its own failures with a TEXT frame ("Instinct link failed: ..."),
   so Nod never waits on a bridge that cannot reach Telegram. The link turns that answer back
   into a failure, which is what makes the resend state in the UI possible. */
const bridgeFailurePrefix = 'Instinct link failed:';

export type LinkFailureReason = 'timeout' | 'bridge' | 'transport' | 'aborted' | 'unknown';

export class LinkFailure extends Error {
  readonly requestId: string;
  readonly reason: LinkFailureReason;

  constructor(message: string, requestId: string, reason: LinkFailureReason) {
    super(message);
    this.name = 'LinkFailure';
    this.requestId = requestId;
    this.reason = reason;
  }
}

export interface LinkHealth {
  state: 'connected' | 'unreachable';
  detail: string;
  at: number;
}

export interface InstinctLink {
  ask(text: string, signal: AbortSignal, onRequestId?: (id: string) => void): Promise<string>;
  resend(requestId: string, signal: AbortSignal): Promise<string>;
  status(): LinkHealth;
  close(): Promise<void>;
}

function fit(text: string) {
  if (Buffer.byteLength(text) <= resultBytes) return text;
  const cut = Buffer.from(text)
    .subarray(0, resultBytes - 60)
    .toString('utf8')
    .replace(/\uFFFD$/, '');
  return `${cut}\n(cut: ${Buffer.byteLength(text)} bytes in total)`;
}

export function createInstinctLink(options: {
  transport: InstinctTransport;
  files: ProjectFiles;
  answerMillis?: number;
  newId?: () => string;
  now?: () => number;
}): InstinctLink {
  const pending = new Map<string, { answer: (text: string) => void; signal: AbortSignal }>();
  const more = new Map<string, string[]>();
  const recent = new Map<string, { text: string; at: number }>();
  const now = options.now ?? (() => Date.now());
  let health: LinkHealth = { state: 'connected', detail: '', at: now() };
  const mark = (state: LinkHealth['state'], detail: string) => {
    health = { state, detail, at: now() };
  };
  const sendFrames = async (
    id: string,
    kind: Parameters<typeof chunkFrames>[1],
    payload: string,
  ) => {
    for (const line of chunkFrames(id, kind, payload)) await options.transport.send(line);
  };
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
      await sendFrames(frame.id, 'RESULT', fit(text));
    } catch (error) {
      const denied = error instanceof ApprovalDenied;
      const reason =
        error instanceof ProjectFileError || denied
          ? error.message
          : error instanceof SyntaxError
            ? 'The payload is not valid JSON.'
            : `The request failed: ${error instanceof Error ? error.message : 'unknown error'}`;
      await sendFrames(frame.id, 'DENIED', fit(reason)).catch(() => {});
    }
  }

  const stop = options.transport.onLine((line) => {
    const first = parseFrame(line);
    const entry = first ? pending.get(first.id) : undefined;
    if (!first || !entry) return;
    if (first.kind === 'MORE') {
      const parts = more.get(first.id) ?? [];
      parts.push(first.payload);
      if (Buffer.byteLength(parts.join('')) > maxMessageBytes) {
        more.delete(first.id);
        return;
      }
      more.set(first.id, parts);
      return;
    }
    const frame = { ...first, payload: [...(more.get(first.id) ?? []), first.payload].join('') };
    more.delete(first.id);
    if (frame.kind === 'TEXT') entry.answer(frame.payload);
    else if (frame.kind === 'READ' || frame.kind === 'EDIT' || frame.kind === 'RUN')
      void respond(frame, entry.signal);
  });

  async function request(id: string, text: string, signal: AbortSignal) {
    signal.throwIfAborted();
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
              : new LinkFailure(
                  'Instinct did not answer in time. The request may still arrive later; it will be ignored.',
                  id,
                  'timeout',
                ),
          ),
        { once: true },
      );
    });
    try {
      await sendFrames(id, 'ASK', text);
      const reply = await answer;
      if (reply.startsWith(bridgeFailurePrefix)) {
        const detail = reply.slice(bridgeFailurePrefix.length).trim();
        mark('unreachable', detail || 'The Instinct bridge reported a failure.');
        throw new LinkFailure(reply, id, 'bridge');
      }
      mark('connected', '');
      return reply;
    } catch (error) {
      if (error instanceof LinkFailure) throw error;
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : 'unknown error';
      mark('unreachable', detail);
      throw new LinkFailure(detail, id, 'transport');
    } finally {
      clearTimeout(timer);
      pending.delete(id);
      more.delete(id);
    }
  }

  async function ask(text: string, signal: AbortSignal, onRequestId?: (id: string) => void) {
    const id = newId();
    recent.set(id, { text, at: now() });
    for (const key of recent.keys()) {
      if (recent.size <= recentLimit) break;
      recent.delete(key);
    }
    onRequestId?.(id);
    return request(id, text, signal);
  }

  async function resend(requestId: string, signal: AbortSignal) {
    const entry = recent.get(requestId);
    if (!entry)
      throw new LinkFailure(
        'That request is no longer waiting to be resent. Send the message again.',
        requestId,
        'unknown',
      );
    return request(requestId, entry.text, signal);
  }

  function status(): LinkHealth {
    const transport = options.transport.state?.();
    if (transport?.state === 'unreachable') return transport;
    return health;
  }

  return {
    ask,
    resend,
    status,
    async close() {
      stop();
      pending.clear();
      await options.transport.close();
    },
  };
}

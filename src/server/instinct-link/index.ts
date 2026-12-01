import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import nodePath from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Approver, InstinctTransport } from '../../ports/instinct-link.ts';
import type { RuntimeContext, RuntimeResult } from '../../ports/agent.ts';
import { LinkFailure, createInstinctLink, type InstinctLink } from './link.ts';
import { ProjectFileError } from './project-files.ts';
import {
  createProjectSession,
  sessionFiles,
  type ProjectSession,
  type SharedProject,
} from './project-session.ts';

const approvalMillis = 10 * 60_000;

export type LinkMode = 'instinct' | 'nod';

export interface ModeStore {
  get(): LinkMode;
  set(mode: LinkMode): void;
}

export function createModeStore(
  file: string | undefined,
  initial: LinkMode = 'instinct',
): ModeStore {
  let mode: LinkMode = initial;
  if (file) {
    try {
      const saved = (JSON.parse(readFileSync(file, 'utf8')) as { mode?: unknown }).mode;
      if (saved === 'instinct' || saved === 'nod') mode = saved;
    } catch {
      mode = initial;
    }
  }
  return {
    get: () => mode,
    set(next) {
      if (file) {
        mkdirSync(nodePath.dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ mode: next }), { mode: 0o600 });
        renameSync(temporary, file);
      }
      mode = next;
    },
  };
}

export interface PendingApproval {
  code: string;
  kind: 'edit' | 'run';
  summary: string;
}

export function createApprovals(options: { millis?: number } = {}) {
  const waiting = new Map<
    string,
    PendingApproval & {
      settle: (allow: boolean) => void;
      notify?: (text: string) => Promise<unknown>;
    }
  >();
  let notify: ((text: string) => Promise<unknown>) | undefined;

  const approve: Approver = (request, signal) =>
    new Promise<boolean>((resolve) => {
      const code = randomBytes(3).toString('hex');
      const settle = (allow: boolean) => {
        if (!waiting.delete(code)) return;
        clearTimeout(timer);
        resolve(allow);
      };
      const timer = setTimeout(() => settle(false), options.millis ?? approvalMillis);
      signal.addEventListener('abort', () => settle(false), { once: true });
      waiting.set(code, { code, ...request, settle });
      const label = request.kind === 'edit' ? 'edit a file' : 'run a command';
      void notify?.(
        `Instinct asks to ${label}. Nothing happens unless you approve.\n\n${request.summary}\n\nApproval code: ${code}`,
      )?.catch(() => settle(false));
      if (!notify) settle(false);
    });

  return {
    approve,
    setNotify(next: ((text: string) => Promise<unknown>) | undefined) {
      notify = next;
    },
    pending: (): PendingApproval[] =>
      [...waiting.values()].map(({ code, kind, summary }) => ({ code, kind, summary })),
    decide(code: string, allow: boolean) {
      const entry = waiting.get(code);
      if (!entry) return false;
      entry.settle(allow);
      return true;
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;

export function routesToInstinct(context: RuntimeContext) {
  return Boolean(
    context.channel === 'web' &&
    context.currentMessageId &&
    !context.background &&
    !context.automatic &&
    !context.resumed &&
    !context.taskContext &&
    !context.proactivity &&
    context.prompt.trim(),
  );
}

/** The shared folder travels with every message while it is open, so Instinct knows its scope. */
export function sharedPrompt(shared: SharedProject | null | undefined, prompt: string) {
  if (!shared) return prompt;
  return `Project folder: ${shared.name} at ${shared.path}. Read, edit and run are relative to it and need my approval.\n\n${prompt}`;
}

export interface Resendable {
  id: string;
  reason: string;
  message: string;
  at: number;
  reply: (text: string) => Promise<unknown>;
}

export function createInstinctRoute(options: {
  link: InstinctLink;
  approvals: Approvals;
  mode?: ModeStore;
  project?: string;
  folder?: ProjectSession;
}) {
  const mode = options.mode ?? createModeStore(undefined);
  let resendable: Resendable | undefined;
  let resending = false;

  async function runTurn(
    context: RuntimeContext,
    fallback: (context: RuntimeContext) => Promise<RuntimeResult>,
  ): Promise<RuntimeResult> {
    if (mode.get() !== 'instinct' || !routesToInstinct(context)) return fallback(context);
    options.approvals.setNotify((text) => context.reply(text));
    try {
      const answer = await options.link.ask(
        sharedPrompt(options.folder?.state(), context.prompt),
        context.signal,
      );
      resendable = undefined;
      await context.reply(answer.trim() || 'Instinct answered with an empty message.');
      return { status: 'succeeded' };
    } catch (error) {
      if (error instanceof LinkFailure && !context.signal.aborted)
        resendable = {
          id: error.requestId,
          reason: error.reason,
          message: error.message,
          at: Date.now(),
          reply: (text: string) => context.reply(text),
        };
      throw error;
    } finally {
      options.approvals.setNotify(undefined);
    }
  }

  const status = () => ({
    available: true,
    mode: mode.get(),
    project: options.folder?.state()?.name ?? options.project ?? null,
    shared: options.folder?.state() ?? null,
    suggested: options.folder?.suggested() ?? null,
    approvals: options.approvals.pending(),
    link: options.link.status(),
    resend: resendable
      ? {
          id: resendable.id,
          reason: resendable.reason,
          message: resendable.message,
          at: resendable.at,
        }
      : null,
  });

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/instinct-link', async () => status());
    app.put('/api/instinct-link/mode', async (request, reply) => {
      const next = (request.body as { mode?: unknown } | null)?.mode;
      if (next !== 'instinct' && next !== 'nod')
        return reply.code(400).send({ error: 'Send mode as "instinct" or "nod".' });
      mode.set(next);
      if (next === 'nod') {
        options.folder?.close();
        for (const item of options.approvals.pending()) options.approvals.decide(item.code, false);
      }
      return status();
    });
    app.get('/api/instinct-link/approvals', async () => ({
      approvals: options.approvals.pending(),
    }));
    app.post('/api/instinct-link/approvals/:code', async (request, reply) => {
      const { code } = request.params as { code: string };
      const decision = (request.body as { decision?: unknown } | null)?.decision;
      if (decision !== 'approve' && decision !== 'deny')
        return reply.code(400).send({ error: 'Send decision as "approve" or "deny".' });
      if (!options.approvals.decide(code, decision === 'approve'))
        return reply.code(404).send({ error: 'No pending approval has this code.' });
      return status();
    });
    app.post('/api/instinct-link/resend', async (request, reply) => {
      const id = (request.body as { id?: unknown } | null)?.id;
      if (typeof id !== 'string' || !/^[a-f0-9]{8,32}$/.test(id))
        return reply.code(400).send({ error: 'Send the id of the request to resend.' });
      const entry = resendable;
      if (!entry || entry.id !== id)
        return reply.code(404).send({ error: 'That request is no longer waiting to be resent.' });
      if (resending) return reply.code(409).send({ error: 'A resend is already running.' });
      resending = true;
      try {
        const answer = await options.link.resend(id, new AbortController().signal);
        resendable = undefined;
        await entry.reply(answer.trim() || 'Instinct answered with an empty message.');
        return status();
      } catch (error) {
        if (error instanceof LinkFailure)
          resendable = { ...entry, reason: error.reason, message: error.message, at: Date.now() };
        return reply
          .code(502)
          .send({ error: error instanceof Error ? error.message : 'The resend failed.' });
      } finally {
        resending = false;
      }
    });
    app.post('/api/instinct-link/folder', async (request, reply) => {
      if (!options.folder)
        return reply.code(409).send({ error: 'This Nod build has no Instinct folder to share.' });
      const path = (request.body as { path?: unknown } | null)?.path;
      if (typeof path !== 'string' || !path.trim())
        return reply.code(400).send({ error: 'Send the folder path to share.' });
      try {
        await options.folder.open(path);
      } catch (error) {
        if (error instanceof ProjectFileError)
          return reply.code(400).send({ error: error.message });
        throw error;
      }
      return status();
    });
    app.delete('/api/instinct-link/folder', async (request, reply) => {
      if (!options.folder)
        return reply.code(409).send({ error: 'This Nod build has no Instinct folder to share.' });
      options.folder.close();
      for (const item of options.approvals.pending()) options.approvals.decide(item.code, false);
      return status();
    });
  }

  return { runTurn, registerRoutes };
}

export async function createInstinctRouteFromEnvironment(
  env: NodeJS.ProcessEnv,
  makeTransport: (command: string, args: string[]) => InstinctTransport,
  stateFile?: string,
) {
  const command = env.NOD_INSTINCT_LINK_COMMAND;
  const root = env.NOD_INSTINCT_LINK_ROOT;
  if (!command) return undefined;
  if (!root)
    throw new Error('NOD_INSTINCT_LINK_ROOT must name the project folder Instinct may use.');
  let args: string[] = [];
  if (env.NOD_INSTINCT_LINK_ARGS) {
    const parsed: unknown = JSON.parse(env.NOD_INSTINCT_LINK_ARGS);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
      throw new Error('NOD_INSTINCT_LINK_ARGS must be a JSON array of strings.');
    args = parsed;
  }
  const approvals = createApprovals();
  // The env folder is only suggested in the UI: nothing is shared until the user turns the
  // mode on, and the share ends with the chat, the switch back to Nod's model, or a restart.
  const folder = await createProjectSession({ approve: approvals.approve, suggested: root });
  const link = createInstinctLink({
    transport: makeTransport(command, args),
    files: sessionFiles(folder),
  });
  return createInstinctRoute({
    link,
    approvals,
    mode: createModeStore(stateFile),
    folder,
    project: nodePath.basename(root),
  });
}

export type LinkMode = 'instinct' | 'nod';

export interface LinkApproval {
  code: string;
  kind: 'edit' | 'run';
  summary: string;
}

export interface LinkHealth {
  state: 'connected' | 'unreachable';
  detail: string;
  at: number;
}

export interface PendingResend {
  id: string;
  reason: string;
  message: string;
  at: number;
}

export interface SharedProject {
  name: string;
  path: string;
  since: number;
}

export interface LinkState {
  available: boolean;
  mode: LinkMode;
  project?: string | null;
  approvals: LinkApproval[];
  link?: LinkHealth;
  resend?: PendingResend | null;
  shared?: SharedProject | null;
  suggested?: string | null;
}

/**
 * The one line the status pill shows. Empty means nothing to show: either the link is
 * healthy or this build has no Instinct link at all. It covers both ways a chat can go
 * quiet: Nod's own backend unreachable, or the bridge behind Instinct unreachable.
 */
export function linkStatusMessage(state: LinkState | null, error: string): string {
  if (!state) return error ? `Nod's backend is unreachable (${error}). Retrying.` : '';
  if (!state.available || state.mode !== 'instinct') return '';
  if (state.link?.state !== 'unreachable') return '';
  return `Instinct link unreachable: ${sentence(state.link.detail || 'no connection')} Messages will fail until the bridge is back.`;
}

/** A detail line as one sentence, so two of them never end up as "..". */
export function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

/** What the composer says while a folder is shared: the folder, and that it ends with the chat. */
export function sharedFolderLabel(shared: SharedProject | null | undefined): string {
  return shared ? `${shared.name} shared` : '';
}

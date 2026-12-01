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

export interface LinkState {
  available: boolean;
  mode: LinkMode;
  project?: string | null;
  approvals: LinkApproval[];
  link?: LinkHealth;
  resend?: PendingResend | null;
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

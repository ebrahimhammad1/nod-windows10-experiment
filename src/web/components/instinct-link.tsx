import { useEffect, useState } from 'react';
import { Bot, Sparkles } from './icons';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';
import { pageDataCache } from '../lib/page-data-cache';
import {
  linkStatusMessage,
  type LinkApproval,
  type LinkMode,
  type LinkState,
} from '../lib/instinct-status';
import { ActionMenu, ActionMenuItem } from './action-menu';
import { Button, Notice } from './ui';

type Mode = LinkMode;
type Approval = LinkApproval;

const path = '/api/instinct-link';
const pollMillis = 2000;

function useLinkState() {
  const page = usePageData<LinkState>(path);
  return { state: page.data, error: page.error, refresh: page.refresh };
}

/**
 * Shows a dead link instead of a chat that silently never answers: either Nod's own
 * backend cannot be reached, or the Instinct bridge behind it is down.
 */
export function InstinctLinkStatus() {
  const { state, error } = useLinkState();
  const message = linkStatusMessage(state, error);
  if (!message) return null;
  return (
    <p className="instinct-status" data-state="unreachable" role="status">
      {message}
    </p>
  );
}

export function InstinctModePicker() {
  const { state } = useLinkState();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!state?.available) return null;
  const label = state.mode === 'instinct' ? 'Instinct' : 'Nod model';

  async function choose(mode: Mode) {
    if (saving || mode === state?.mode) return;
    setSaving(true);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/mode`, {
        method: 'PUT',
        body: JSON.stringify({ mode }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ActionMenu
      label={`Answered by: ${label}`}
      side="top"
      disabled={saving}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="instinct-mode-toggle"
          data-mode={state.mode}
          disabled={saving}
          title={error || `Answered by ${label}. Choose who answers your messages.`}
          aria-label={`Answered by: ${label}`}
        >
          {state.mode === 'instinct' ? (
            <Sparkles size={16} aria-hidden="true" />
          ) : (
            <Bot size={16} aria-hidden="true" />
          )}
          <span>{label}</span>
        </Button>
      }
    >
      {(close) => (
        <>
          <ActionMenuItem
            checked={state.mode === 'nod'}
            textValue="Nod model"
            onClick={() => {
              close();
              void choose('nod');
            }}
          >
            <span>
              Nod model
              <small>Nod's own model answers and uses Nod's tools</small>
            </span>
          </ActionMenuItem>
          <ActionMenuItem
            checked={state.mode === 'instinct'}
            textValue="Instinct"
            onClick={() => {
              close();
              void choose('instinct');
            }}
          >
            <span>
              Instinct
              <small>Your messages go to Instinct, no model runs in Nod</small>
            </span>
          </ActionMenuItem>
        </>
      )}
    </ActionMenu>
  );
}

export function InstinctLinkPanel() {
  const { state, refresh } = useLinkState();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const instinct = Boolean(state?.available && state.mode === 'instinct');

  useEffect(() => {
    if (!instinct) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, pollMillis);
    return () => window.clearInterval(timer);
  }, [instinct, refresh]);

  if (!state?.available || !instinct) return null;

  async function resend(id: string) {
    setBusy('resend');
    setError('');
    try {
      const next = await api<LinkState>(`${path}/resend`, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  async function decide(code: string, decision: 'approve' | 'deny') {
    setBusy(code);
    setError('');
    try {
      const next = await api<LinkState>(`${path}/approvals/${code}`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      pageDataCache.update(path, () => next);
    } catch (cause) {
      setError(errorMessage(cause));
      void refresh();
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="instinct-panel">
      {state.link?.state !== 'unreachable' && (
        <Notice kind="info">
          Instinct is answering this chat. No model runs in Nod.
          {state.project ? ` Project folder: ${state.project}.` : ''}
        </Notice>
      )}
      {state.resend && (
        <Notice kind="error">
          {state.resend.message}
          <div className="instinct-approval-actions">
            <Button
              size="sm"
              disabled={busy === 'resend'}
              onClick={() => void resend(state.resend!.id)}
            >
              {busy === 'resend' ? 'Resending' : 'Resend'}
            </Button>
            <small className="instinct-resend-note">
              Resend sends the same request id, so nothing is asked twice.
            </small>
          </div>
        </Notice>
      )}
      {error && (
        <Notice kind="error" onDismiss={() => setError('')}>
          {error}
        </Notice>
      )}
      {state.approvals.map((item) => (
        <div className="instinct-approval" key={item.code} role="group" aria-label="Instinct asks">
          <p className="instinct-approval-title">
            {item.kind === 'edit'
              ? 'Instinct wants to edit a file'
              : 'Instinct wants to run a command'}
          </p>
          <pre className="instinct-approval-body">{item.summary}</pre>
          <div className="instinct-approval-actions">
            <Button disabled={busy === item.code} onClick={() => void decide(item.code, 'approve')}>
              Approve
            </Button>
            <Button
              variant="outline"
              disabled={busy === item.code}
              onClick={() => void decide(item.code, 'deny')}
            >
              Deny
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

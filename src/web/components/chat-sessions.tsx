import { useEffect, useRef, useState } from 'react';
import type { ChatSessionSummary } from '../../shared/contracts';
import { Check, Pencil, Plus, Trash2, X } from './icons';

export function ChatSessions({
  sessions,
  onNew,
  onOpen,
  onRename,
  onDelete,
}: {
  sessions: ChatSessionSummary[];
  onNew(): Promise<unknown>;
  onOpen(id: string): Promise<unknown>;
  onRename(id: string, name: string): Promise<unknown>;
  onDelete(id: string): Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const editInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) {
      editInput.current?.focus();
      editInput.current?.select();
    }
  }, [editing]);
  const run = (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    void action()
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  const startRename = (session: ChatSessionSummary) => {
    setConfirming(null);
    setDraft(session.customName ? session.name : '');
    setEditing(session.id);
  };
  const commitRename = (session: ChatSessionSummary) => {
    const name = draft.trim();
    setEditing(null);
    if (name === (session.customName ? session.name : '')) return;
    run(() => onRename(session.id, name));
  };
  return (
    <div className="chat-sessions">
      <button
        type="button"
        className="chat-sessions-new"
        disabled={busy}
        onClick={() => {
          setEditing(null);
          setConfirming(null);
          run(onNew);
        }}
      >
        <Plus size={15} aria-hidden="true" />
        New chat
      </button>
      <ul className="chat-sessions-list" aria-label="Chats">
        {sessions.map((session) => (
          <li key={session.id}>
            {editing === session.id ? (
              <div className="chat-session chat-session-editing">
                <input
                  ref={editInput}
                  value={draft}
                  maxLength={80}
                  placeholder={session.name}
                  aria-label="Chat name"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitRename(session);
                    if (event.key === 'Escape') setEditing(null);
                  }}
                  onBlur={() => commitRename(session)}
                />
              </div>
            ) : (
              <div
                className={`chat-session ${session.active ? 'chat-session-active' : ''} ${
                  confirming === session.id ? 'chat-session-confirming' : ''
                }`}
              >
                <button
                  type="button"
                  className="chat-session-open"
                  aria-current={session.active ? 'true' : undefined}
                  disabled={busy}
                  title={session.name}
                  onClick={() => {
                    setConfirming(null);
                    run(() => onOpen(session.id));
                  }}
                >
                  <span className="chat-session-name">{session.name}</span>
                  {session.active && <span className="chat-session-dot" aria-hidden="true" />}
                </button>
                {confirming === session.id ? (
                  <span className="chat-session-actions chat-session-confirm">
                    <button
                      type="button"
                      aria-label={`Delete ${session.name}`}
                      title="Delete chat"
                      disabled={busy}
                      onClick={() => {
                        setConfirming(null);
                        run(() => onDelete(session.id));
                      }}
                    >
                      <Check size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label="Keep chat"
                      title="Keep chat"
                      onClick={() => setConfirming(null)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </span>
                ) : (
                  <span className="chat-session-actions">
                    <button
                      type="button"
                      aria-label={`Rename ${session.name}`}
                      title="Rename chat"
                      disabled={busy}
                      onClick={() => startRename(session)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${session.name}`}
                      title="Delete chat"
                      disabled={busy}
                      onClick={() => setConfirming(session.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </span>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

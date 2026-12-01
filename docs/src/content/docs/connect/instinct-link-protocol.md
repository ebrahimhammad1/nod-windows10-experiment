---
title: Instinct link protocol
description: The wire protocol behind the Instinct link, from the Telegram grammar Instinct answers to the frames Nod reads, with timeouts, resend behaviour and what a phone-initiated request still needs.
sidebar:
  order: 7
---

This page is for the Instinct side: the agent that answers Nod's messages in a Telegram chat. It states what is implemented today, not what is planned, and it names the one piece that is missing (a request that starts on the phone).

## The path a message takes

```
Nod web chat
  -> Nod server (src/server/instinct-link)
  -> stdio frames  NOD#<id> KIND payload      (one line per frame)
  -> python -m nodbridge                      (stdio adapter, launched by Nod)
  -> Telegram chat with Instinct              (#nod:<id> <kind> on the first line)
  -> Instinct answers in the same chat
  -> ... back the same way, matched by the id
```

Two grammars sit on either side of the adapter. Nod speaks frames; Telegram speaks tagged text. The adapter is the only translator, and it is the only component that touches the Telegram session.

## Request ids

- 8 hex characters by default (`crypto.randomBytes(4)` in Nod, `secrets.token_hex(4)` in Python). The grammar accepts 8 to 32 characters of `[A-Za-z0-9_-]`.
- One id per user message. It is generated before the first frame goes out, so a failure can name the id that failed.
- A retry reuses the id. Nothing else in the protocol makes a retry safe: the id is what tells Instinct and the adapter that two messages are one request.
- Nod ignores any frame whose id it is not waiting for. That is why a late answer to an abandoned request cannot land in the wrong place.

## Telegram grammar (Instinct side)

First line of every message, both directions:

```
#nod:<id> <token>
```

Outbound from the adapter (what Instinct receives):

| Token                      | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `chat`                     | A message the user typed in Nod's chat. Answer it.                                          |
| `ask`                      | Same shape, a question rather than chat.                                                    |
| `memory`, `tasks`, `gmail` | Lookup requests from the MCP side of the bridge.                                            |
| `read`, `edit`, `run`      | A file request Instinct is making of Nod. Only used on the bridge path, not by the adapter. |
| `result`, `denied`         | Nod's answer to a file request Instinct made. Sent by the adapter only.                     |
| `cont`                     | A continuation part of a long request (see below).                                          |

Inbound to the adapter (what Instinct sends back):

| Token | Meaning                                                                                                   |
| ----- | --------------------------------------------------------------------------------------------------------- |
| `OK`  | The answer. Text follows on the same line and in the rest of the message.                                 |
| `ERR` | A refusal or failure. The reason follows; the adapter shows it as `Instinct reported an error: <reason>`. |

Long messages:

- One Telegram message holds up to 4000 characters. A longer payload becomes `#nod:<id> <kind>` followed by `#nod:<id> cont` parts, in order.
- More than 6 parts is refused locally, before sending, because Telegram flood limits are real.
- A reply longer than one message is joined by the adapter: same-id messages that arrive within 10 seconds of the first one are appended, in order. After that window the answer is closed and sent to Nod.

## Nod frames (Nod side)

One line per frame on stdin/stdout. A line break inside a payload is written `\n`, and a backslash as `\\`.

| Frame                      | Direction     | Meaning                                                                              |
| -------------------------- | ------------- | ------------------------------------------------------------------------------------ |
| `NOD#<id> ASK <text>`      | Nod → adapter | The user's message.                                                                  |
| `NOD#<id> TEXT <text>`     | adapter → Nod | The final answer for that id, or the failure text.                                   |
| `NOD#<id> READ <path>`     | adapter → Nod | Instinct asks to read a path in the project folder.                                  |
| `NOD#<id> EDIT <json>`     | adapter → Nod | Instinct asks to apply edits: `{"path": string, "edits": [{"oldText", "newText"}]}`. |
| `NOD#<id> RUN <command>`   | adapter → Nod | Instinct asks to run one command in the project folder.                              |
| `NOD#<id> RESULT <text>`   | Nod → adapter | The outcome of a READ/EDIT/RUN, sent back to Instinct.                               |
| `NOD#<id> DENIED <reason>` | Nod → adapter | Refused, or failed. Sent back to Instinct as `denied`.                               |
| `NOD#<id> MORE <part>`     | both          | A part of a longer message; the final frame of the group carries the real kind.      |

Limits: a frame is at most 3500 bytes, a whole message at most 1 MB, and a read result is cut at 64 KB with a note saying how much was cut.

## Who executes what

- **Nod executes read, edit and run.** The adapter never reads, edits or runs anything. It passes the request through and waits for Nod's answer.
- **Nod's approval buttons are the only gate.** Instinct cannot approve its own request. A pending approval expires after 10 minutes, and is denied if the turn is stopped or the mode switches to the Nod model.
- **The Python local executor is not on this path.** `nodbridge/bridge.py` can read, edit and run locally, but only `nodbridge/cli.py` reaches that code. `python -m nodbridge` starts the stdio adapter, which has no code path to it. One executor, one gate.

## Timeouts

| Clock                 | Length | What happens                                                                                                                                                              |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adapter reply timeout | 180 s  | No answer from Instinct: the adapter sends `TEXT Instinct link failed: no reply from Instinct in 180s. Send the message again.` Nod fails the request instead of hanging. |
| Nod answer timeout    | 5 min  | The server gives up and fails the turn with `Instinct did not answer in time. The request may still arrive later; it will be ignored.`                                    |
| Append window         | 10 s   | Same-id messages from Instinct inside this window are joined into one answer.                                                                                             |
| Approval              | 10 min | An unanswered approval request is denied.                                                                                                                                 |
| Telegram connect      | 60 s   | The adapter refuses to start silently: a missing login, missing api id/hash or an unreachable Telegram becomes a failure answer inside the normal timeout.                |

A bridge that cannot reach Telegram answers the frame itself. The exact text starts with `Instinct link failed:`; Nod treats that prefix as a failure, not as an answer, so the chat never shows a bridge error as if Instinct had said it.

## Resend

When a request fails or times out, Nod keeps it resendable and the UI shows the failure with a **Resend** button:

- The server keeps the last 8 requests, keyed by id, with the text that was sent.
- `GET /api/instinct-link` returns `resend: {id, reason, message, at} | null` and `link: {state, detail, at}`.
- `POST /api/instinct-link/resend` with `{"id": "<id>"}` re-sends the same frames with the same id and posts the answer as the chat reply. A resend of an unknown or already-answered id answers 404, a second resend while one runs answers 409.
- A delivered answer clears the resend state. A failed resend keeps it, with the new reason.
- Because the id is unchanged, the far side can treat it as the same request rather than a second one.

## Project folder mode

The folder Instinct may touch is chosen in the composer, one at a time, and only while the mode is on.

- **Share folder** opens a small panel: an absolute path, prefilled with `NOD_INSTINCT_LINK_ROOT` when it is set. Sharing validates that the path exists, is a folder, and is not a whole drive.
- While it is on, the composer shows a chip with the folder's name next to the send control, with an X that closes it. The panel above the composer names the folder too.
- Every message sent while it is on carries `Project folder: <name> at <path>. Read, edit and run are relative to it and need my approval.` in front of the text, so Instinct always knows its scope.
- Read, edit and run stay behind Nod's approval buttons. Sharing changes what Instinct may ask for, never who approves it.
- **Nothing is persisted.** The share is in memory only: closing the chip ends it, switching back to the Nod model ends it (and denies anything waiting), and restarting Nod ends it. There is no standing grant to revoke later.
- API: `POST /api/instinct-link/folder` with `{"path": "<absolute path>"}` shares, `DELETE /api/instinct-link/folder` closes. `GET /api/instinct-link` returns `shared: {name, path, since} | null` and `suggested`.

## Connection status

`GET /api/instinct-link` also reports whether the link is alive:

- `link.state` is `connected` or `unreachable`, with a human-readable `detail`.
- Nod marks the link unreachable when the bridge process fails to spawn, exits, or answers with the failure prefix. A real answer marks it connected again.
- The chat shows a status line above the composer when the link is unreachable, and a different one when Nod's own backend cannot be reached at all. A quiet chat with a dead link is not possible any more.

## What the phone-to-Nod direction still needs

Today every request starts in Nod's chat. A message the user sends to Instinct on their phone is ordinary conversation: the adapter only listens for ids it is already waiting for, and Nod only answers `READ`/`EDIT`/`RUN` frames for a request it sent. Nothing routes a phone request into Nod.

To make that work, four things are missing:

1. **An inbound request id.** Instinct would have to open a request with an id of its own and send `#nod:<id> read|edit|run` without Nod having asked. The adapter would register it as an inbound request instead of dropping it.
2. **A Nod-side surface.** Nod needs a place to show a request it did not start: the project folder it may use, the exact edit or command, and its own approval buttons, with the same 10-minute expiry.
3. **A return path.** Nod answers `RESULT`/`DENIED` for that id, and the adapter forwards it to Telegram as `result`/`denied`. The adapter must keep the id alive long enough for that answer, which today it does only for ids it originated.
4. **A destination for the answer.** A phone message has no Nod thread. The answer needs a session, or a rule that says which chat it belongs to, otherwise the result lands in whichever chat happens to be open.

Until those exist, the phone direction is a new feature, not a configuration change. The wire format is already able to carry it: no frame shape has to change, only who is allowed to start a request.

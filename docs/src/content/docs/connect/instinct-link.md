---
title: Instinct link
description: Send your chat messages to your Instinct through a local bridge, let it read, edit and run things in one project folder with your approval, and see which route owns what.
sidebar:
  order: 6
---

The Instinct link sends your chat messages to your Instinct instead of to a model in Nod. Instinct's reply appears in the chat as Nod's answer. No second model runs for these messages.

## Two routes, two jobs

| Route                               | Owns                                                                                    | Used by                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Instinct link (this page)           | Talking to Instinct, and Instinct's requests to read, edit or run in the project folder | Plain chat messages you type in Nod's web chat while the link is on |
| MCP server (`instinct-link-bridge`) | Read-only lookups: memory search, task list, Gmail search                               | Nod's own model, when the link is off or for background work        |

The MCP server must not offer an "ask Instinct" tool while the link is on. Asking Instinct goes only through the link, so there is one path for a conversation.

## Choose who answers

When the link is set up, the chat composer shows a control that names who answers: **Instinct** or **Nod model**. Pick one to switch at any time. The choice applies to the whole chat and is kept in `instinct-link.json` in Nod's data folder. While Instinct answers, a notice above the composer says so and names the project folder. Switching to Nod model denies any approval that is still waiting.

## Set it up

Set these before starting Nod. The link is off when `NOD_INSTINCT_LINK_COMMAND` is unset.

- `NOD_INSTINCT_LINK_COMMAND`: the bridge program that talks to Telegram. The bridge ships in this repository as `instinct-bridge/`: run `python -m nodbridge login` once in that folder, then set the command to `python` with `NOD_INSTINCT_LINK_ARGS` `["-m","nodbridge"]`, run from that folder.
- `NOD_INSTINCT_LINK_ARGS`: optional JSON array of its arguments.
- `NOD_INSTINCT_LINK_ROOT`: the one absolute project folder Instinct may use.

The bridge needs `NOD_TG_API_ID`, `NOD_TG_API_HASH` and optionally `NOD_TG_PEER` (default `@instinct_telegram_bot`) and `NOD_TG_SESSION`. It holds its own Telegram session, never asks for a code when Nod launches it, and answers with a failure instead of hanging when Telegram is unreachable or not logged in.

Nod runs the program and exchanges one line per message with it on standard input and output. Line breaks inside a message are written as `\n`, and a backslash as `\\`.

## Messages

Every request has an eight-character id.

- `NOD#<id> ASK <text>`: Nod sends your message.
- `NOD#<id> TEXT <text>`: Instinct's final answer for that id.
- `NOD#<id> READ <path>`, `EDIT {"path","edits":[{"oldText","newText"}]}`, `RUN <command>`: Instinct asks for a file action.
- `NOD#<id> RESULT <text>` or `NOD#<id> DENIED <reason>`: Nod's reply to a file request.
- `NOD#<id> MORE <part>`: a piece of a longer message that continues in the next frame with the same id.

Nod ignores any line with an unknown id. File requests count only while your message with that id is waiting for an answer. A message longer than one Telegram message is sent as `NOD#<id> MORE <part>` frames followed by the normal final frame. The receiver joins the parts in order. Read results are cut at 64 KB and messages at 1 MB. Telegram may slow down very long messages.

## Share a folder

The composer has a **Share folder** button. It takes one absolute folder path at a time; while it is on, the folder's name sits next to the send control with an X to close it, and a notice above the composer names the folder. Every message you send carries that folder as its scope.

Access is temporary by design. Closing the chip ends it, switching back to the Nod model ends it, and restarting Nod ends it. Nothing about it is saved. Inside the folder, read, edit and run still wait for your approval on each request.

## Files and commands

- Read lists a folder or reads up to 256 KB of text.
- Edit replaces exact text that appears once, in a file up to 1 MB. It needs your approval, and nothing is written if the file changed while you decided.
- Run executes one command with the project folder as its working directory, for up to 60 seconds, with a small environment and capped output. It needs your approval for that exact command.

Paths outside the folder, hidden files and folders, files that usually hold secrets, symbolic links anywhere along the path, and paths that resolve outside the folder are refused.

A command you approve is not confined to the folder: it can reach whatever your account can. Read the command before you approve it.

## Approvals

When Instinct asks to edit or run, Nod shows the exact edit or command in a card above the composer with **Approve** and **Deny** buttons. Nothing happens until you press one. A request with no decision in 10 minutes, or one made when you stop the turn or switch to Nod model, is denied.

The same decision is available through the local API with your owner access:

- `GET /api/instinct-link` shows the mode, what is waiting, whether the link is alive (`link.state` is `connected` or `unreachable`) and the last request that can be resent (`resend`).
- `PUT /api/instinct-link/mode` with `{"mode":"instinct"}` or `{"mode":"nod"}`.
- `POST /api/instinct-link/approvals/<code>` with `{"decision":"approve"}` or `{"decision":"deny"}`.
- `POST /api/instinct-link/resend` with `{"id":"<request id>"}` re-sends a failed or timed-out request with the same id.

When the link is unreachable, the chat says so above the composer instead of going quiet, and a failed request shows **Resend** next to the reason. The full wire protocol is on [Instinct link protocol](/connect/instinct-link-protocol/).

## What stays on the model

Scheduled runs, background work, tasks and messages from other channels still use Nod's model.

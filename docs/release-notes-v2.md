# Nod v2 for Windows

This build is the Windows 10 fork of Nod with everything from the merge on top of it, built from the `integration-all` branch rather than from the pinned upstream tree the older `win10-*` releases were built from.

## What is in it

- **Instinct link**: a chat message can go to your Instinct instead of a model in Nod, over the Telegram bridge that ships inside this repo (`instinct-bridge/`). One route owns a conversation at a time, and you choose who answers from the composer.
- **Project-folder mode**: share one folder from the composer, see its name next to the send control while it is on, and close it to end access. Read, edit and run inside that folder always wait for your approval buttons. Nothing about it is saved: closing it, switching back to the Nod model, or restarting Nod ends it.
- **A dead link looks dead**: if the bridge or Nod's own backend is unreachable, the chat says so instead of going quiet, and a failed or timed-out request shows the reason with a **Resend** that reuses the same request id.
- **Chat sessions**: New chat button, a session list with rename and delete, one session's context at a time, and no database migration.
- **Agent Chat look** applied to Nod's own UI, with every existing Nod button kept.
- **Browser backend choice**: KasmVNC as a selectable backend with a probe and fallback to Nod's default browser.
- **Token work from before** stays in: deferred tools, the payload fixes, the Arabic history search fix.

## What is not tested on Windows yet

Be aware before you install:

- The installer is **unsigned**. Windows SmartScreen will warn; choose "More info" then "Run anyway".
- This exact build has never run on a Windows machine. The branch builds and typechecks on Linux, and 1243 tests pass there (25 fail identically on the untouched main, none of them new).
- The KasmVNC browser backend and the WSL browser share have not been run anywhere yet.
- The Telegram bridge has been tested live against a real account from a Linux sandbox, not from this build on Windows.
- The PowerShell check script (`scripts\check-nod-instinct.ps1 -Tests`) has never been executed; run it first and send what it prints.

## First run

1. Install with `nod-Setup-x64.exe`.
2. Open PowerShell in the folder you unpacked or cloned and run `powershell -ExecutionPolicy Bypass -File scripts\check-nod-instinct.ps1 -Tests`.
3. For the Instinct link, set `NOD_INSTINCT_LINK_COMMAND`, `NOD_INSTINCT_LINK_ARGS` and `NOD_INSTINCT_LINK_ROOT`, then run `python -m nodbridge login` once in `instinct-bridge/`.

`SHA256SUMS` next to the installer lists the checksums of every asset in this release.

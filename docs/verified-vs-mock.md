# Nod + Instinct merge: what is verified, what is mock, what needs your machine

Legend: REAL = ran for real in the build box. MOCK = ran against a fake Telegram/browser/DB. NOT RUN = needs your machine.

| # | Item | Result | Where it ran |
|---|------|--------|--------------|
| 1 | Telegram bridge protocol, parser, chunking, cont handling | 37/37 Python tests | MOCK transport |
| 2 | Python stdio adapter (NOD# frames, fail-visible, 180 s timeout, no local exec) | 15 tests, pass | MOCK transport |
| 3 | Nod link (TS) <-> Python adapter over real stdio frames, incl. READ via Nod project files | 1 throwaway test, pass | REAL stdio, MOCK Telegram |
| 4 | Telegram network reachability (DNS, Bot API, MTProto handshake) | pass | REAL network from build box (not your network) |
| 5 | Telegram login, send, receive with your account | NOT RUN | needs api_id/hash + login code via vault |
| 6 | Nod instinct-link unit tests | 13/13 | MOCK |
| 7 | Vault (incl. chat-code) tests | 19/19 + 1/1 | MOCK |
| 8 | Agent Chat look applied to Nod UI (all Nod buttons kept) | rendered via DOM tests only | headless DOM; no visual check |
| 9 | Sessions patch (switch/rename/delete, New chat button) | NO TESTS exist in the patch; sessions.ts needs Postgres | NOT RUN, build box has no Postgres |
| 10 | KasmVNC browser backend, WSL distro browser-share | NOT RUN | needs your Windows machine |
| 11 | Hermes patches 0001/0002 | applied clean; full suite no new failures vs main | MOCK |
| 12 | Full suite on integration-all | 1205 pass / 41 fail before sessions patch; all 41 fail identically on clean main (no browser in box) | MOCK |
| 13 | tsc, vite build, lint, test:integration | NOT RUN (tsc out of memory in build box) | needs your machine |
| 14 | Windows one-command check | scripts/check-nod-instinct.ps1, written, not executed (no PowerShell in build box) | NOT RUN |

Honest summary: logic and wire formats are verified against mocks. Nothing has talked to real Telegram, real Nod on Windows, or KasmVNC yet. Run `scripts\check-nod-instinct.ps1 -Tests` first.

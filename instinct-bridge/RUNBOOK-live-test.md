# Live test runbook (run only after main confirms the vault entry is saved)

Needs from him: the api_id and api_hash (vault entry "Telegram bridge app", api_id in the username field, api_hash in the password field), and ONE login code that Telegram sends to his Telegram app, at step 3. If he has two-step verification, also his Telegram cloud password, through a vault link, never chat.

0. Precondition: check_telegram.py passed on his network (or the test runs from our sandbox, where it passed).
1. Copy the login into the sandbox (tools vault write-file / sandbox access). pip install telethon.
2. Dry run against the mock: python -m unittest discover -s tests (must be 12/12 or the updated count).
3. First login: run the CLI once with --api-id/--api-hash/--peer <Instinct bot username> (ask main for the exact username). Telethon asks for his phone number and sends a code to his Telegram app. STOP here and ask him for that code once. It is single use; the session file then keeps the login. The session file is a credential: keep it in the sandbox only, delete it at the end of the test unless he says keep.
4. Send one tagged message: #nod:<id> chat "ping". Main (Instinct side) must be told the id so it replies with the same tag. Confirm the reply arrives in the bridge output with the tag stripped. Untagged messages in the chat must be ignored (send one ordinary message from main to check).
5. Timing: 5 runs, each a fresh id. Record t_send (Telethon send returns) and t_reply (incoming handler fires). Report min / median / max and each run. The Instinct side latency is included, so also note whether main answered at once or was busy.
6. Failure check: send a tag nobody answers; the bridge must show a failed state after the timeout with a resend option, not a silent drop.
7. Approval check: send edit and run requests; confirm nothing executes until approve is pressed, and that denial returns "denied".
8. Cleanup: disconnect, delete session file (unless kept by request), report results to main.
Do not log in before main confirms the values are saved.

---
# Results: live test, Dec 1 2026, 20:34 to 20:36 Cairo (commit bb760ea)
Setup: Telethon 1.46.0, his personal account, login via Telegram in-app code, two-step verification off, peer @instinct_telegram_bot (resolved as a bot). Run from the Instinct sandbox, not his laptop. His laptop network was not tested by this run.

| run | id | result | send to tagged reply |
|---|---|---|---|
| 1 | live0001 | ok, text "pong" | 4.09 s |
| 2 | live0002 | ok | 4.11 s |
| 3 | live0003 | ok | 4.48 s |
| 4 | live0004 | ok | 4.77 s |
| 5 | live0005 | ok | 4.31 s |
| 6 | live0006 | ok | 3.84 s |

Runs 2-6 (the timed set): min 3.84 s, median 4.31 s, max 4.77 s.
How to read the number: it is NOT the latency of the link. The Instinct side answered each run about 1.5 to 2.5 s after it arrived (it is an agent replying by hand), so roughly half of each figure is the replier. The Telegram transport itself looks like sub-second; this test cannot separate the two more precisely.

Other checks:
- Tag stripped, matched by id: pass (reply text was "pong", no tag).
- Timeout: live0007 got no reply, showed state failed after 20 s with "No reply in 20s. Resend is available.", can_resend true. Pass.
- Approval gate (local, nothing sent to Telegram): edit with no approver denied, no file; run with approver returning False denied, no side effect; with approval edit, run and read all executed. Pass.
- Untagged messages: first attempt unproven (two plain messages arrived before the bridge client connected). Second window, run live0008 at 20:37: client connected first; the bridge handler received the untagged message "ordinary message, ignore me 2" (tagged=False, +1.2 s after connect), the bridge dropped it, and only the tagged reply "#nod:live0008 OK" was matched (ok, "pong", 3.98 s). The bridge's request table held only live0008. Pass.
- Bug found and fixed in this run: TelethonTransport.close() crashed on disconnect (commit bb760ea).
- Not tested: his laptop network (use check_telegram.py), Windows, flood limits, chunked sends over the real link, Nod UI hookup.

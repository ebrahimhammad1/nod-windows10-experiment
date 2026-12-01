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

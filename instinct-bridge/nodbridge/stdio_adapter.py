"""The command Nod launches (NOD_INSTINCT_LINK_COMMAND). Nod <-> this adapter: one line
per frame on stdin/stdout, `NOD#<id> <KIND> <payload>`, newline written as \\n and a
backslash as \\\\. This adapter <-> Instinct: Telegram messages in the `#nod:<id>` grammar.

ONE EXECUTOR: this adapter never reads, edits or runs anything. A READ/EDIT/RUN that
Instinct asks for is passed to Nod unchanged; Nod's own approval buttons are the only gate.
The local exec code in bridge.py is reachable only from cli.py, never from here.

Fail visibly: every ASK ends with a TEXT frame inside REPLY_TIMEOUT (< Nod's 5 minutes),
whether Telegram is down, the login is missing, the send fails or nobody answers.
"""
import queue
import re
import sys
import threading
import time

from .protocol import (ID_RE, ProtocolError, peek_id, split_request, strip_continuation)

REPLY_TIMEOUT = 180.0
APPEND_WINDOW = 10.0
FRAME_BYTES = 3500
MAX_PARTS = 6
_FRAME = re.compile(r"^NOD#([a-f0-9]{8,32}) (ASK|TEXT|READ|EDIT|RUN|RESULT|DENIED|MORE)(?: ([\s\S]*))?$")
_REPLY = re.compile(r"^#nod:(" + ID_RE + r")[ \t]+(\S+)[ \t]*(.*?)(?:\r?\n(.*))?\Z", re.S)


def escape(line):
    return line.replace("\\", "\\\\").replace("\r\n", "\\n").replace("\n", "\\n")


def unescape(line):
    return re.sub(r"\\(\\|n)", lambda m: "\n" if m.group(1) == "n" else "\\", line)


def frames(rid, kind, payload):
    """Frames for Nod: MORE parts, then the final one. Each frame <= FRAME_BYTES bytes."""
    room = FRAME_BYTES - len(f"NOD#{rid} DENIED ".encode())
    parts, cur, size = [], "", 0
    for ch in payload:
        n = len(ch.encode())
        if size + n > room:
            parts.append(cur)
            cur, size = "", 0
        cur += ch
        size += n
    parts.append(cur)
    out = [f"NOD#{rid} MORE {p}" for p in parts[:-1]]
    out.append(f"NOD#{rid} {kind} {parts[-1]}")
    return out


class Adapter:
    def __init__(self, transport, emit, reply_timeout=REPLY_TIMEOUT,
                 append_window=APPEND_WINDOW, startup_error=None):
        """transport: send(text)/next_message(timeout) or None when Telegram is unusable
        (startup_error says why). emit(line): writes one frame line to Nod."""
        self.t, self.emit = transport, emit
        self.startup_error = startup_error
        self.reply_timeout, self.append_window = reply_timeout, append_window
        self.more = {}          # id -> parts of a multi-frame message from Nod
        self.active = {}        # id -> {"deadline", "first_reply", "text", "done"}
        self.lock = threading.Lock()
        self.stop = False
        if self.t:
            threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._watch, daemon=True).start()

    def _say(self, rid, kind, text):
        for line in frames(rid, kind, text):
            self.emit(line)

    def _fail(self, rid, why):
        with self.lock:
            self.active.pop(rid, None)
        self._say(rid, "TEXT", f"Instinct link failed: {why}")

    # -- from Nod ---------------------------------------------------------
    def handle_line(self, line):
        m = _FRAME.match(line.rstrip("\r\n"))
        if not m:
            return
        rid, kind, payload = m.group(1), m.group(2), m.group(3) or ""
        if kind == "MORE":
            self.more.setdefault(rid, []).append(payload)
            return
        payload = "".join(self.more.pop(rid, [])) + payload
        if kind == "ASK":
            return self._ask(rid, payload)
        if kind in ("RESULT", "DENIED"):
            with self.lock:
                if rid in self.active:
                    self.active[rid]["deadline"] = time.monotonic() + self.reply_timeout
            return self._to_telegram(rid, kind.lower(), payload)

    def _ask(self, rid, text):
        if not self.t:
            return self._fail(rid, self.startup_error or "Telegram is not available.")
        with self.lock:
            self.active[rid] = {"deadline": time.monotonic() + self.reply_timeout,
                                "first": None, "text": ""}
        self._to_telegram(rid, "chat", text, ask=True)

    def _to_telegram(self, rid, kind, text, ask=False):
        if not self.t:
            return self._fail(rid, self.startup_error or "Telegram is not available.")
        try:
            parts = split_request(rid, kind, text or "(empty)", 4000, allow_reply=True)
            if len(parts) > MAX_PARTS:
                raise ProtocolError(f"message too long for Telegram ({len(parts)} parts, max {MAX_PARTS})")
            for part in parts:
                self.t.send(part)
        except Exception as e:  # send failure, flood limit, not logged in
            if ask:
                self._fail(rid, f"could not send to Telegram: {e}")
            else:
                self._fail(rid, f"could not answer Instinct's file request: {e}")

    # -- from Instinct (Telegram) ------------------------------------------
    def _pump(self):
        while not self.stop:
            try:
                raw = self.t.next_message(0.2)
            except Exception as e:
                self._fail_all(f"Telegram connection lost: {e}")
                return
            if raw is None:
                continue
            rid = peek_id(raw)
            if rid is None:
                continue                       # ordinary conversation
            with self.lock:
                st = self.active.get(rid)
            if st is None:
                continue                       # id we are not waiting for (late/unknown)
            self._reply(rid, st, raw)

    def _reply(self, rid, st, raw):
        now = time.monotonic()
        if st["first"] is not None:            # continuation of an earlier reply
            if now - st["first"] <= self.append_window:
                st["text"] = (st["text"] + "\n" + strip_continuation(raw)).strip()
            return
        m = _REPLY.match(raw.strip())
        if not m:
            return self._fail(rid, "Instinct sent a malformed reply.")
        status, same, rest = m.group(2), m.group(3), m.group(4) or ""
        body = "\n".join(p for p in (same, rest) if p != "").strip()
        up = status.upper()
        if up in ("READ", "EDIT", "RUN"):      # a request for Nod to act: pass through, Nod decides
            st["deadline"] = float("inf")      # Nod owns the clock while it asks the user
            self.emit(f"NOD#{rid} {up} {body}")
            return
        if up not in ("OK", "ERR"):
            return self._fail(rid, f"Instinct sent an unknown status '{status}'.")
        st["first"] = now
        st["text"] = body if up == "OK" else f"Instinct reported an error: {body}"
        threading.Timer(self.append_window, self._finish, (rid,)).start()

    def _finish(self, rid):
        with self.lock:
            st = self.active.pop(rid, None)
        if st:
            self._say(rid, "TEXT", st["text"] or "Instinct answered with an empty message.")

    def _fail_all(self, why):
        with self.lock:
            ids = list(self.active)
        for rid in ids:
            self._fail(rid, why)

    def _watch(self):
        while not self.stop:
            time.sleep(0.2)
            now = time.monotonic()
            with self.lock:
                late = [r for r, s in self.active.items()
                        if s["first"] is None and now > s["deadline"]]
            for rid in late:
                self._fail(rid, f"no reply from Instinct in {self.reply_timeout:g}s. Send the message again.")


def build_transport(env):
    """Returns (transport or None, error). Never prompts: no terminal is available."""
    try:
        api_id, api_hash = int(env.get("NOD_TG_API_ID", "")), env.get("NOD_TG_API_HASH", "")
    except ValueError:
        api_id, api_hash = 0, ""
    if not api_id or not api_hash:
        return None, "Telegram app id/hash are not set (NOD_TG_API_ID, NOD_TG_API_HASH)."
    from .transport import TelethonTransport
    try:
        t = TelethonTransport(api_id, api_hash, env.get("NOD_TG_PEER", "@instinct_telegram_bot"),
                              session=env.get("NOD_TG_SESSION", "nod-bridge"), interactive=False)
    except Exception as e:
        return None, str(e)
    return t, None


def main(stdin=None, stdout=None, env=None):
    import os
    stdin, stdout, env = stdin or sys.stdin, stdout or sys.stdout, env or os.environ
    out_lock = threading.Lock()

    def emit(line):
        with out_lock:
            stdout.write(escape(line) + "\n")
            stdout.flush()

    t, err = build_transport(env)
    a = Adapter(t, emit, startup_error=err)
    for line in stdin:
        a.handle_line(unescape(line))
    a.stop = True


if __name__ == "__main__":
    main()

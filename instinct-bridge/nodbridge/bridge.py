"""Nod -> Telegram -> Instinct -> Nod. One request, one reply, matched by id."""
import os
import subprocess
import threading
import time

from .protocol import (ProtocolError, format_request, new_request_id, parse_reply,
                       peek_id, split_request, strip_continuation)

APPEND_WINDOW = 10.0   # seconds after the first reply in which same-id messages are appended
REPLY_TIMEOUT = 180.0
MAX_TELEGRAM_CHARS = 4000   # per Telegram message (limit is 4096)
MAX_PARTS = 6               # more than this is refused locally (flood limits)
EXCERPT_CHARS = 3500        # a file longer than this is sent as an excerpt
MAX_LOCAL_READ = 200_000
RUN_TIMEOUT = 120
REMOTE_KINDS = ("chat", "ask", "memory", "tasks", "gmail")
LOCAL_KINDS = ("read", "edit", "run")


class BridgeError(Exception):
    pass


def inside(root, path):
    """True if absolute `path` resolves inside `root` (blocks .., symlink escapes)."""
    if not os.path.isabs(path):
        return False
    r = os.path.realpath(root)
    p = os.path.realpath(path)
    return p == r or p.startswith(r + os.sep)


class Request:
    def __init__(self, rid, kind, payload):
        self.id, self.kind, self.payload = rid, kind, payload
        self.state = "pending"       # pending | ok | err | failed | denied
        self.text = ""
        self.sent_at = None
        self.replied_at = None
        self.first_reply_at = None
        self.done = threading.Event()

    @property
    def can_resend(self):
        return self.state == "failed"

    @property
    def latency(self):
        return None if self.replied_at is None else self.replied_at - self.sent_at


class Bridge:
    def __init__(self, transport, project_dir=None, approve=None, on_update=None,
                 reply_timeout=REPLY_TIMEOUT, append_window=APPEND_WINDOW):
        """approve(kind, detail)->bool gates edit and run; missing callback = denied."""
        self.t = transport
        self.project = project_dir
        self.approve = approve
        self.on_update = on_update or (lambda req: None)
        self.reply_timeout = reply_timeout
        self.append_window = append_window
        self.reqs = {}
        self._lock = threading.Lock()
        self._stop = False
        threading.Thread(target=self._pump, daemon=True).start()

    # -- public ---------------------------------------------------------
    def request(self, kind, payload, rid=None, wait=True, files=None):
        """chat/ask/memory/tasks/gmail go to Instinct over Telegram (chat and ask may
        carry `files`: absolute paths in the project folder whose text is added to the
        payload). read/edit/run execute locally in the project folder, never sent."""
        rid = rid or new_request_id()
        req = Request(rid, kind, payload)
        with self._lock:
            self.reqs[rid] = req
        if kind in LOCAL_KINDS:
            self._run_local(req)
        elif kind in REMOTE_KINDS:
            self._prepare_remote(req, files or [])
            if req.state == "pending":
                self._send(req)
                if wait:
                    self.wait(req)
                return req
        else:
            self._finish(req, "err", f"unknown kind {kind}")
        self.on_update(req)
        return req

    def _finish(self, req, state, text):
        req.state, req.text = state, text
        req.done.set()

    def _prepare_remote(self, req, files):
        if files:
            if not self.project:
                return self._finish(req, "err", "no project folder is open")
            parts = [req.payload]
            for f in files:
                if not inside(self.project, f):
                    return self._finish(req, "err", f"file not inside the project folder: {f}")
                try:
                    with open(f, "rb") as fh:
                        data = fh.read(MAX_LOCAL_READ + 1)
                except OSError as e:
                    return self._finish(req, "err", str(e))
                if len(data) > MAX_LOCAL_READ:
                    return self._finish(req, "err", f"file too large: {f}")
                text = data.decode("utf-8", "replace")
                if len(text) > EXCERPT_CHARS:
                    note = (f"[TRUNCATED: first {EXCERPT_CHARS} of {len(text)} characters shown; "
                            f"the file is longer]")
                    text = text[:EXCERPT_CHARS] + "\n" + note
                parts.append(f"--- file: {f} ---\n" + text)
            req.payload = "\n\n".join(parts)
        try:
            n = len(split_request(req.id, req.kind, req.payload, MAX_TELEGRAM_CHARS))
        except ProtocolError as e:
            return self._finish(req, "err", str(e))
        if n > MAX_PARTS:
            self._finish(req, "err", f"message too long for Telegram ({n} parts, max {MAX_PARTS}); attach less")

    def _run_local(self, req):
        k, p = req.kind, req.payload
        if not self.project:
            return self._finish(req, "err", "no project folder is open")
        try:
            if k == "read":
                path = p.strip()
                if "\n" in path or not inside(self.project, path):
                    return self._finish(req, "err", "path must be one absolute path inside the project folder")
                with open(path, "rb") as f:
                    data = f.read(MAX_LOCAL_READ + 1)
                if len(data) > MAX_LOCAL_READ:
                    return self._finish(req, "err", "file larger than read limit")
                return self._finish(req, "ok", data.decode("utf-8", "replace"))
            if k == "edit":
                path, _, content = p.partition("\n")
                path = path.strip()
                if not inside(self.project, path):
                    return self._finish(req, "err", "path must be absolute and inside the project folder")
                if not (self.approve and self.approve("edit", path)):
                    return self._finish(req, "denied", "not approved")
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w", encoding="utf-8", newline="") as f:
                    f.write(content)
                return self._finish(req, "ok", f"wrote {len(content)} chars to {path}")
            if k == "run":
                cmd = p.strip()
                if "\n" in cmd or not cmd:
                    return self._finish(req, "err", "run takes exactly one command line")
                if not (self.approve and self.approve("run", cmd)):
                    return self._finish(req, "denied", "not approved")
                r = subprocess.run(cmd, shell=True, cwd=self.project, capture_output=True,
                                   text=True, timeout=RUN_TIMEOUT)
                out = (r.stdout + r.stderr)[-20000:]
                return self._finish(req, "ok" if r.returncode == 0 else "err", f"exit {r.returncode}\n{out}")
        except subprocess.TimeoutExpired:
            return self._finish(req, "err", f"command timed out after {RUN_TIMEOUT}s")
        except OSError as e:
            return self._finish(req, "err", str(e))

    def resend(self, req):
        """Same id, same text. Only for failed requests."""
        if not req.can_resend:
            raise BridgeError("only a failed request can be resent")
        req.state, req.text, req.replied_at, req.first_reply_at = "pending", "", None, None
        req.done.clear()
        self._send(req)
        self.wait(req)
        return req

    def wait(self, req):
        if not req.done.wait(self.reply_timeout):
            with self._lock:
                if req.state == "pending":
                    req.state = "failed"
                    req.text = f"No reply in {self.reply_timeout:g}s. Resend is available."
            req.done.set()
            self.on_update(req)
        return req

    def close(self):
        self._stop = True

    # -- internals ------------------------------------------------------
    def _send(self, req):
        req.sent_at = time.monotonic()
        for part in split_request(req.id, req.kind, req.payload, MAX_TELEGRAM_CHARS):
            self.t.send(part)

    def _pump(self):
        while not self._stop:
            raw = self.t.next_message(0.2)
            if raw is None:
                continue
            rid = peek_id(raw)
            if rid is None:
                continue                      # ordinary conversation
            with self._lock:
                req = self.reqs.get(rid)
                if req is None:
                    continue                  # tag we never sent
                now = time.monotonic()
                if req.state in ("pending", "failed") and req.first_reply_at is None:
                    try:
                        _, status, text = parse_reply(raw)
                    except ProtocolError as e:
                        status, text = "ERR", f"malformed reply: {e}"
                    req.state = "ok" if status == "OK" else "err"
                    req.text, req.first_reply_at, req.replied_at = text, now, now
                    req.done.set()
                elif req.first_reply_at is not None and now - req.first_reply_at <= self.append_window:
                    req.text = (req.text + "\n" + strip_continuation(raw)).strip()
                else:
                    continue                  # outside the window: dropped
            self.on_update(req)

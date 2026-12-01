"""Plain-text protocol. First line of every message, both directions:
    #nod:<id> <token>
<id>: 8-32 chars [A-Za-z0-9_-], unique per request, a retry reuses it.
Outbound token = kind: chat ask memory tasks gmail read edit run; payload follows as plain text.
Inbound token = status: OK or ERR; answer text follows (ERR: short reason on the same line or the next).
"""
import re
import secrets

KINDS = ("chat", "ask", "memory", "tasks", "gmail", "read", "edit", "run")
# Only the stdio adapter sends these: Nod's answer to a file request Instinct made.
REPLY_KINDS = ("result", "denied")
STATUSES = ("OK", "ERR")
ID_RE = r"[A-Za-z0-9_-]{8,32}"
_HEAD = re.compile(r"^#nod:(" + ID_RE + r")[ \t]+(\S+)[ \t]*(.*?)(?:\r?\n(.*))?\Z", re.S)
_PEEK = re.compile(r"^\s*#nod:(" + ID_RE + r")(?:[ \t]|$)")


class ProtocolError(ValueError):
    pass


def new_request_id():
    return secrets.token_hex(4)  # 8 hex chars


def format_request(rid, kind, payload, allow_reply=False):
    if kind not in KINDS and not (allow_reply and kind in REPLY_KINDS):
        raise ProtocolError(f"unknown kind {kind}")
    if not re.fullmatch(ID_RE, rid):
        raise ProtocolError("bad request id")
    if not payload.strip():
        raise ProtocolError("empty payload")
    return f"#nod:{rid} {kind}\n{payload}"


def split_request(rid, kind, payload, limit=4000, allow_reply=False):
    """Telegram messages for one request: first '#nod:<id> <kind>', then '#nod:<id> cont'
    parts, in order. Splits at line breaks where possible, each message <= limit chars."""
    first = format_request(rid, kind, payload, allow_reply)
    if len(first) <= limit:
        return [first]
    head = f"#nod:{rid} {kind}\n"
    cont = f"#nod:{rid} cont\n"
    parts, rest, prefix = [], payload, head
    while rest:
        room = limit - len(prefix)
        if len(rest) <= room:
            chunk, rest = rest, ""
        else:
            cut = rest.rfind("\n", 0, room)
            cut = cut + 1 if cut > room // 2 else room
            chunk, rest = rest[:cut], rest[cut:]
        parts.append(prefix + chunk)
        prefix = cont
    return parts


def peek_id(raw):
    """Request id if the message carries a tag, else None (ordinary conversation)."""
    m = _PEEK.match(raw)
    return m.group(1) if m else None


def parse_reply(raw):
    """Return (id, status, text). Raises ProtocolError for a tagged but malformed reply."""
    m = _HEAD.match(raw.strip())
    if not m:
        raise ProtocolError("malformed #nod header")
    rid, status, same_line, rest = m.group(1), m.group(2), m.group(3), m.group(4) or ""
    if status not in STATUSES:
        raise ProtocolError(f"unknown status {status}")
    text = "\n".join(p for p in (same_line, rest) if p != "").strip()
    return rid, status, text


def strip_continuation(raw):
    """Body of a later message with the same id (tag removed, rest kept as is)."""
    body = re.sub(r"^\s*#nod:" + ID_RE + r"[ \t]*", "", raw, count=1)
    return re.sub(r"^cont(?:[ \t]*\r?\n|[ \t]+|$)", "", body).strip()

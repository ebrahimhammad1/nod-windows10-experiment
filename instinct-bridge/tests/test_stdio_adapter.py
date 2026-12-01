import os, sys, threading, time, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.protocol import peek_id
from nodbridge.stdio_adapter import Adapter, escape, frames, unescape
from nodbridge.transport import MockTransport

RID = "a1b2c3d4"


class Out:
    def __init__(self):
        self.lines, self.ev = [], threading.Event()
    def __call__(self, line):
        self.lines.append(line); self.ev.set()
    def wait(self, pred, t=3):
        end = time.time() + t
        while time.time() < end:
            if any(pred(l) for l in self.lines):
                return True
            time.sleep(0.02)
        return False


def make(responder, **kw):
    out = Out()
    kw.setdefault("reply_timeout", 1.0); kw.setdefault("append_window", 0.15)
    t = MockTransport(responder)
    return Adapter(t, out, **kw), t, out


class AdapterTests(unittest.TestCase):
    def test_chat_round_trip_tag_stripped(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\nhello from Instinct"])
        a.handle_line(f"NOD#{RID} ASK hi there")
        self.assertTrue(out.wait(lambda l: l.startswith(f"NOD#{RID} TEXT ")))
        self.assertIn(f"NOD#{RID} TEXT hello from Instinct", out.lines)
        self.assertEqual(t.sent, [f"#nod:{RID} chat\nhi there"])

    def test_untagged_and_unknown_ids_ignored(self):
        a, t, out = make(lambda s: ["just chatting", "#nod:deadbeef OK\nnot yours",
                                    f"#nod:{peek_id(s)} OK\nreal"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual([l for l in out.lines if " TEXT " in l], [f"NOD#{RID} TEXT real"])

    def test_err_reply_is_shown_as_error(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} ERR memory is empty"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: "Instinct reported an error: memory is empty" in l))

    def test_continuation_appended(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\npart one", f"#nod:{peek_id(s)} cont\npart two"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual(out.lines[-1], f"NOD#{RID} TEXT part one\npart two".replace("\n", "\n"))

    def test_multi_frame_ask_is_joined(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\nok"])
        a.handle_line(f"NOD#{RID} MORE first ")
        a.handle_line(f"NOD#{RID} ASK second")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertEqual(t.sent, [f"#nod:{RID} chat\nfirst second"])

    def test_long_answer_chunked_under_3500_bytes(self):
        long = "ا" * 5000   # 2 bytes each
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} OK\n{long}"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: " TEXT " in l))
        self.assertTrue(all(len(l.encode()) <= 3500 for l in out.lines))
        self.assertTrue(out.lines[0].startswith(f"NOD#{RID} MORE "))
        joined = "".join(l.split(" ", 2)[2] for l in out.lines)
        self.assertEqual(joined, long)

    def test_file_request_passes_through_and_result_goes_back_not_executed(self):
        step = {"n": 0}
        def responder(s):
            rid = peek_id(s)
            if s.startswith(f"#nod:{rid} chat"):
                return [f'#nod:{rid} READ notes.txt']
            return []
        a, t, out = make(responder)
        a.handle_line(f"NOD#{RID} ASK read my notes")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} READ notes.txt"))
        a.handle_line(f"NOD#{RID} RESULT file body")
        time.sleep(0.1)
        self.assertEqual(t.sent[-1], f"#nod:{RID} result\nfile body")
        a.handle_line(f"NOD#{RID} DENIED user said no")
        time.sleep(0.1)
        self.assertEqual(t.sent[-1], f"#nod:{RID} denied\nuser said no")
        t.inject(f"#nod:{RID} OK\ndone")
        self.assertTrue(out.wait(lambda l: l == f"NOD#{RID} TEXT done"))

    def test_edit_payload_with_newlines_survives_escape_round_trip(self):
        raw = 'NOD#a1b2c3d4 EDIT {"path":"a","edits":[{"oldText":"x\\ny","newText":"z"}]}'
        self.assertEqual(unescape(escape(raw)), raw)
        self.assertNotIn("\n", escape("a\r\nb\nc"))

    def test_no_reply_fails_visibly_with_resend_hint(self):
        a, t, out = make(lambda s: [], reply_timeout=0.4)
        a.handle_line(f"NOD#{RID} ASK anyone there")
        self.assertTrue(out.wait(lambda l: "no reply from Instinct" in l and "Send the message again" in l))

    def test_no_transport_fails_immediately_with_reason(self):
        out = Out()
        a = Adapter(None, out, startup_error="Telegram is not logged in.")
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertEqual(out.lines, [f"NOD#{RID} TEXT Instinct link failed: Telegram is not logged in."])

    def test_send_failure_fails_visibly(self):
        class Broken(MockTransport):
            def send(self, text): raise OSError("network is down")
        out = Out(); a = Adapter(Broken(lambda s: []), out)
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertTrue(out.wait(lambda l: "could not send to Telegram: network is down" in l))

    def test_connection_lost_fails_pending(self):
        class Dies(MockTransport):
            def next_message(self, timeout):
                time.sleep(0.1)
                raise ConnectionError("session dropped")
        out = Out(); a = Adapter(Dies(lambda s: []), out)
        a.handle_line(f"NOD#{RID} ASK hi")
        self.assertTrue(out.wait(lambda l: "Telegram connection lost" in l))

    def test_too_long_for_telegram_refused_locally(self):
        a, t, out = make(lambda s: [])
        a.handle_line(f"NOD#{RID} ASK " + "x" * 30000)
        self.assertTrue(out.wait(lambda l: "too long for Telegram" in l))
        self.assertEqual(t.sent, [])

    def test_unknown_status_and_malformed_reply_fail(self):
        a, t, out = make(lambda s: [f"#nod:{peek_id(s)} MAYBE\nx"])
        a.handle_line(f"NOD#{RID} ASK x")
        self.assertTrue(out.wait(lambda l: "unknown status" in l))

    def test_cannot_reach_local_exec(self):
        import nodbridge.stdio_adapter as m
        src = open(m.__file__).read()
        for bad in ("subprocess", "os.system", "open(", "from .bridge", "import bridge"):
            self.assertNotIn(bad, src)

    def test_main_runs_over_pipes_without_telegram(self):
        import io
        from nodbridge.stdio_adapter import main
        buf = io.StringIO()
        main(stdin=io.StringIO(f"NOD#{RID} ASK hi\n"), stdout=buf, env={})
        time.sleep(0.2)
        self.assertIn("not set (NOD_TG_API_ID", buf.getvalue())
        self.assertTrue(buf.getvalue().startswith(f"NOD#{RID} TEXT Instinct link failed"))


if __name__ == "__main__":
    unittest.main()

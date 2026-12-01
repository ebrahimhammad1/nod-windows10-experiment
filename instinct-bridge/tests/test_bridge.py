import os, sys, tempfile, time, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from nodbridge.bridge import Bridge, inside
from nodbridge.protocol import ProtocolError, parse_reply, peek_id, format_request
from nodbridge.transport import MockTransport


def rid_of(sent):
    return peek_id(sent)


class ProtocolTests(unittest.TestCase):
    def test_ok_same_line_and_next(self):
        self.assertEqual(parse_reply("#nod:7f3a91c2 OK\nالملف فيه ٤٢ سطر"), ("7f3a91c2", "OK", "الملف فيه ٤٢ سطر"))
        self.assertEqual(parse_reply("#nod:7f3a91c2 ERR الملف مش موجود")[1:], ("ERR", "الملف مش موجود"))
        self.assertEqual(parse_reply("#nod:7f3a91c2 ERR\nmissing x")[1:], ("ERR", "missing x"))

    def test_id_rules(self):
        self.assertIsNone(peek_id("#nod:short OK"))          # < 8 chars
        self.assertIsNone(peek_id("hello #nod:7f3a91c2 OK"))  # must be first line
        self.assertIsNone(peek_id("#nod:" + "a" * 33 + " OK"))
        self.assertEqual(peek_id("#nod:" + "A_b-" * 8 + " OK"), "A_b-" * 8)
        with self.assertRaises(ProtocolError):
            format_request("bad", "chat", "x")

    def test_bad_status_and_kind(self):
        with self.assertRaises(ProtocolError):
            parse_reply("#nod:7f3a91c2 MAYBE\nx")
        with self.assertRaises(ProtocolError):
            format_request("7f3a91c2", "fly", "x")
        for k in ("chat", "ask", "memory", "tasks", "gmail", "read", "edit", "run"):
            self.assertTrue(format_request("7f3a91c2", k, "x").startswith(f"#nod:7f3a91c2 {k}\n"))


def make(responder, **kw):
    d = tempfile.mkdtemp()
    kw.setdefault("reply_timeout", 2); kw.setdefault("append_window", 0.5)
    t = MockTransport(responder)
    return Bridge(t, d, kw.pop("approve", None), **kw), t, d


class LoopTests(unittest.TestCase):
    def test_chat_roundtrip_and_tag_stripped(self):
        b, t, _ = make(lambda s: [f"#nod:{rid_of(s)} OK\npong"])
        r = b.request("chat", "ping")
        self.assertEqual((r.state, r.text), ("ok", "pong"))
        self.assertEqual(t.sent[0], f"#nod:{r.id} chat\nping")
        self.assertGreaterEqual(r.latency, 0)

    def test_untagged_and_foreign_ids_ignored(self):
        def r(s):
            return ["just talking", "#nod:00000000 OK\nWRONG", f"#nod:{rid_of(s)} OK\nright"]
        b, _, _ = make(r)
        self.assertEqual(b.request("chat", "x").text, "right")

    def test_err_status(self):
        b, _, _ = make(lambda s: [f"#nod:{rid_of(s)} ERR no such thing"])
        r = b.request("memory", "q")
        self.assertEqual((r.state, r.text), ("err", "no such thing"))

    def test_append_within_window_only(self):
        def r(s):
            i = rid_of(s)
            return [f"#nod:{i} OK\npart1", f"#nod:{i} part2"]
        b, t, _ = make(r)
        req = b.request("chat", "x")
        time.sleep(0.2)
        self.assertEqual(req.text, "part1\npart2")
        t.inject(f"#nod:{req.id} late")           # still inside 0.5s window
        time.sleep(0.2)
        self.assertTrue(req.text.endswith("late"))
        time.sleep(0.6)
        t.inject(f"#nod:{req.id} toolate")        # outside the window
        time.sleep(0.2)
        self.assertNotIn("toolate", req.text)

    def test_timeout_fails_visibly_and_resend_reuses_id(self):
        calls = []
        def r(s):
            calls.append(s)
            return [] if len(calls) == 1 else [f"#nod:{rid_of(s)} OK\nback"]
        b, t, _ = make(r, reply_timeout=0.4)
        updates = []
        b.on_update = updates.append
        req = b.request("chat", "hello")
        self.assertEqual(req.state, "failed"); self.assertTrue(req.can_resend)
        self.assertIn("Resend", req.text); self.assertTrue(updates)
        b.resend(req)
        self.assertEqual((req.state, req.text), ("ok", "back"))
        self.assertEqual(calls[0], calls[1])      # identical text, same id

    def test_read_edit_run_are_local_never_sent(self):
        asked = []
        b, t, d = make(lambda s: [], approve=lambda k, x: asked.append((k, x)) or True)
        f = os.path.join(d, "a.txt")
        e = b.request("edit", f + "\nline1\nline2")
        r = b.request("read", f)
        u = b.request("run", "echo hi")
        self.assertEqual((e.state, r.state, u.state), ("ok", "ok", "ok"))
        self.assertEqual(r.text, "line1\nline2")
        self.assertIn("hi", u.text); self.assertTrue(u.text.startswith("exit 0"))
        self.assertEqual(asked, [("edit", f), ("run", "echo hi")])
        self.assertEqual(t.sent, [])

    def test_read_confined(self):
        b, t, d = make(lambda s: [])
        f = os.path.join(d, "a.txt"); open(f, "w").write("x")
        for bad in ("a.txt", "/etc/passwd", os.path.join(d, "..", "x"), f + "\n" + f):
            self.assertEqual(b.request("read", bad).state, "err")
        out = tempfile.mkdtemp(); os.symlink(out, os.path.join(d, "ln"))
        self.assertFalse(inside(d, os.path.join(d, "ln", "x")))
        self.assertEqual(b.request("read", os.path.join(d, "ln", "x")).state, "err")

    def test_edit_run_denied_by_default(self):
        b, t, d = make(lambda s: [])
        p = os.path.join(d, "a")
        self.assertEqual(b.request("edit", p + "\nnew").state, "denied")
        self.assertFalse(os.path.exists(p))
        marker = os.path.join(d, "ran")
        self.assertEqual(b.request("run", f"touch {marker}").state, "denied")
        self.assertFalse(os.path.exists(marker))

    def test_edit_run_denied_by_user(self):
        b, t, d = make(lambda s: [], approve=lambda k, x: False)
        self.assertEqual(b.request("run", "echo x").state, "denied")
        self.assertEqual(b.request("edit", os.path.join(d, "a") + "\nx").state, "denied")

    def test_run_one_line_edit_confined_run_failure_and_cwd(self):
        b, t, d = make(lambda s: [], approve=lambda k, x: True)
        self.assertEqual(b.request("run", "a\nb").state, "err")
        self.assertEqual(b.request("edit", "/etc/x\nnew").state, "err")
        r = b.request("run", "pwd")
        self.assertEqual(os.path.realpath(r.text.split("\n")[1]), os.path.realpath(d))
        self.assertEqual(b.request("run", "exit 3").state, "err")

    def test_chat_with_file_context_in_payload(self):
        b, t, d = make(lambda s: [f"#nod:{rid_of(s)} OK\nseen"])
        f = os.path.join(d, "m.py"); open(f, "w").write("import React")
        r = b.request("ask", "what is line 1?", files=[f])
        self.assertEqual(r.state, "ok")
        self.assertIn("what is line 1?", t.sent[0])
        self.assertIn(f"--- file: {f} ---\nimport React", t.sent[0])

    def test_file_context_confined(self):
        b, t, d = make(lambda s: [])
        self.assertEqual(b.request("chat", "x", files=["/etc/passwd"]).state, "err")
        huge = os.path.join(d, "huge.txt")
        with open(huge, "w") as fh:
            fh.write("a" * 200_001)
        self.assertEqual(b.request("chat", "x", files=[huge]).state, "err")   # over 200 KB
        self.assertEqual(t.sent, [])

    def test_long_file_sent_as_excerpt_with_truncation_note(self):
        b, t, d = make(lambda s: [f"#nod:{rid_of(s)} OK\nseen"])
        big = os.path.join(d, "big.txt")
        with open(big, "w") as fh:
            fh.write("a" * 5000)
        r = b.request("chat", "x", files=[big])
        self.assertEqual(r.state, "ok")
        body = "\n".join(t.sent)
        self.assertIn("[TRUNCATED: first 3500 of 5000 characters", body)
        self.assertNotIn("a" * 3501, body)

    def test_chunked_outbound_same_id_cont_in_order(self):
        got = []
        def r(s):
            got.append(s)
            return [f"#nod:{rid_of(s)} OK\nfine"] if len(got) == 3 else []
        b, t, d = make(r)
        text = "\n".join(f"line {i:04d} " + "x" * 60 for i in range(120))   # ~8.7k chars
        req = b.request("chat", text)
        self.assertEqual(req.state, "ok")
        self.assertGreaterEqual(len(t.sent), 3)
        self.assertTrue(t.sent[0].startswith(f"#nod:{req.id} chat\n"))
        for m in t.sent[1:]:
            self.assertTrue(m.startswith(f"#nod:{req.id} cont\n"))
        self.assertTrue(all(len(m) <= 4000 for m in t.sent))
        rebuilt = "".join(m.split("\n", 1)[1] for m in t.sent)
        self.assertEqual(rebuilt, text)               # lossless, in order

    def test_resend_sends_all_parts_again_same_id(self):
        n = {"i": 0}
        def r(s):
            n["i"] += 1
            return []
        b, t, d = make(r, reply_timeout=0.3)
        text = "y" * 9000
        req = b.request("chat", text)
        first = list(t.sent)
        self.assertEqual(req.state, "failed")
        t.responder = lambda s: [f"#nod:{rid_of(s)} OK\nback"] if "cont" not in s.split("\n")[0] and False else []
        b.reply_timeout = 0.3
        b.resend(req)
        self.assertEqual(t.sent[len(first):], first)

    def test_too_many_parts_refused(self):
        b, t, d = make(lambda s: [])
        self.assertEqual(b.request("chat", "z" * 40000).state, "err")
        self.assertEqual(t.sent, [])

    def test_files_need_project(self):
        t = MockTransport(lambda s: [])
        b = Bridge(t, None)
        self.assertEqual(b.request("chat", "x", files=["/a"]).state, "err")
        self.assertEqual(b.request("read", "/a").state, "err")

    def test_timing_measured_over_runs(self):
        b, t, _ = make(lambda s: [f"#nod:{rid_of(s)} OK\nx"])
        t.delay = 0.05
        lat = [b.request("chat", "x").latency for _ in range(3)]
        self.assertTrue(all(0.04 < l < 1 for l in lat))


if __name__ == "__main__":
    unittest.main()

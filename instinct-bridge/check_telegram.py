"""Run:  python check_telegram.py
Checks whether Telegram is reachable from this network. Standard library only.
Tests: DNS, bot API over HTTPS, and a real MTProto handshake on several data centers.
Sends nothing private and needs no account."""
import os, socket, ssl, struct, sys, time, urllib.request

def line(ok, name, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  - {detail}" if detail else ""))
    return ok

def dns():
    try:
        return line(True, "DNS api.telegram.org", socket.gethostbyname("api.telegram.org"))
    except Exception as e:
        return line(False, "DNS api.telegram.org", str(e))

def bot_api():
    try:
        t = time.time()
        req = urllib.request.Request("https://api.telegram.org/bot000:invalid/getMe")
        try:
            urllib.request.urlopen(req, timeout=15)
        except urllib.error.HTTPError as e:
            ok = e.code in (401, 404)   # Telegram answered: reachable
            return line(ok, "Bot API HTTPS", f"HTTP {e.code} in {time.time()-t:.1f}s (401/404 is the expected answer)")
        return line(True, "Bot API HTTPS", "answered")
    except Exception as e:
        return line(False, "Bot API HTTPS", f"{type(e).__name__}: {e}")

def mtproto(ip, port=443):
    """Unencrypted req_pq_multi in abridged transport; a resPQ reply proves real MTProto works."""
    name = f"MTProto handshake {ip}:{port}"
    try:
        s = socket.create_connection((ip, port), timeout=10)
        s.settimeout(10)
        body = struct.pack("<I", 0xbe7e8ef1) + os.urandom(16)
        msg = b"\0" * 8 + struct.pack("<Q", int(time.time() * 2**32) // 4 * 4 + 0) \
              + struct.pack("<I", len(body)) + body
        s.sendall(b"\xef" + bytes([len(msg) // 4]) + msg)
        data = b""
        while len(data) < 25:
            c = s.recv(256)
            if not c:
                break
            data += c
        s.close()
        # reply: length byte(s), 8 zero bytes, msg_id, len, then resPQ constructor 0x05162463
        ok = len(data) >= 25 and struct.pack("<I", 0x05162463) in data[:40]
        return line(ok, name, "got resPQ" if ok else f"unexpected reply ({len(data)} bytes)")
    except Exception as e:
        return line(False, name, f"{type(e).__name__}: {e}")

def main():
    print("Telegram reachability check\n")
    r = {"dns": dns(), "bot": bot_api()}
    mt = [mtproto(ip) for ip in ("149.154.167.51", "149.154.175.53", "149.154.167.91", "91.108.56.130")]
    r["mtproto"] = any(mt)
    proxies = {k: v for k, v in os.environ.items() if k.lower() in ("http_proxy", "https_proxy", "all_proxy")}
    if proxies:
        print("\nNote: proxy variables are set; the MTProto test ignores them:", list(proxies))
    print("\nRESULT")
    print(f"  Bot API  : {'PASS' if r['bot'] else 'FAIL'}")
    print(f"  MTProto  : {'PASS' if r['mtproto'] else 'FAIL'}  ({sum(mt)}/{len(mt)} data centers)")
    if r["bot"] and r["mtproto"]:
        print("  Telegram is reachable. The bridge can run from this network.")
    elif r["mtproto"]:
        print("  MTProto works, bot API does not. The user-account bridge is fine; Nod's own bot connect will keep timing out.")
    elif r["bot"]:
        print("  Bot API works, MTProto blocked. Send this output back; the bridge needs an HTTPS or proxy route.")
    else:
        print("  Telegram is blocked or very slow from this network (try a VPN or another network, then re-run).")
    sys.exit(0 if (r["bot"] and r["mtproto"]) else 1)

if __name__ == "__main__":
    main()

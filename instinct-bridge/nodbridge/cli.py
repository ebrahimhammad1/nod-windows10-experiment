"""Terminal runner for the real Telegram transport (needs his account)."""
import argparse
import getpass

from .bridge import Bridge
from .transport import TelethonTransport


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api-id", type=int, required=True)
    ap.add_argument("--api-hash", required=True)
    ap.add_argument("--peer", default="@instinct_telegram_bot")
    ap.add_argument("--project", default=None)
    a = ap.parse_args()

    def approve(kind, detail):
        return input(f"Approve {kind}: {detail} ? [y/N] ").strip().lower() == "y"

    b = Bridge(TelethonTransport(a.api_id, a.api_hash, a.peer), a.project, approve)
    while True:
        line = input("you (kind text)> ")
        kind, _, payload = line.partition(" ")
        r = b.request(kind, payload)
        while r.state == "failed" and input("failed. resend? [y/N] ").lower() == "y":
            b.resend(r)
        print(r.state.upper(), f"{r.latency or 0:.2f}s", r.text)


if __name__ == "__main__":
    main()

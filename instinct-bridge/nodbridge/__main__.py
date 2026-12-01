"""python -m nodbridge          -> the command Nod launches (stdio adapter, no prompts)
python -m nodbridge login      -> one-time Telegram login in a terminal (asks for the code)"""
import os
import sys


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "login":
        from .transport import TelethonTransport
        t = TelethonTransport(int(os.environ["NOD_TG_API_ID"]), os.environ["NOD_TG_API_HASH"],
                              os.environ.get("NOD_TG_PEER", "@instinct_telegram_bot"),
                              session=os.environ.get("NOD_TG_SESSION", "nod-bridge"), interactive=True)
        print("Logged in. The session is saved; Nod can now launch the bridge.")
        t.close()
        return
    from .stdio_adapter import main as run
    run()


main()

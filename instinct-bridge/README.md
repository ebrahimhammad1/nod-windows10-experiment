# Nod <-> Instinct Telegram bridge (branch instinct-telegram-bridge)
- nodbridge/protocol.py : fixed message format (ASK/RESULT out; TEXT/READ/EDIT/RUN in), per-request id
- nodbridge/bridge.py   : the loop, approvals for EDIT/RUN, project-folder confinement
- nodbridge/transport.py: Transport interface, MockTransport (tests), TelethonTransport (his personal account, untested)
- tests/                : python -m unittest discover -s tests
- check_telegram.py     : python check_telegram.py  (network reachability test)

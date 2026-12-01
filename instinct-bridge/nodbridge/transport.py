"""Swappable transport. The bridge only needs send() and next_message()."""
import queue


class Transport:
    def send(self, text):  # -> None
        raise NotImplementedError

    def next_message(self, timeout):  # -> str or None on timeout
        raise NotImplementedError

    def close(self):
        pass


class MockTransport(Transport):
    """Stands in for the Telegram chat. `responder(sent_text)` returns a list of
    reply strings (what Instinct would write back)."""

    def __init__(self, responder, delay=0.0):
        self.responder = responder
        self.delay = delay
        self.sent = []
        self._in = queue.Queue()

    def send(self, text):
        self.sent.append(text)
        replies = self.responder(text) or []
        def deliver():
            import time
            time.sleep(self.delay)
            for r in replies:
                self._in.put(r)
        import threading
        threading.Thread(target=deliver, daemon=True).start()

    def inject(self, text):
        self._in.put(text)

    def next_message(self, timeout):
        try:
            return self._in.get(timeout=timeout)
        except queue.Empty:
            return None


class TelethonTransport(Transport):
    """Real transport: logs in as the user's personal account (NOT a bot) and
    talks to the chat with the Instinct bot. Needs `pip install telethon`,
    api_id/api_hash from my.telegram.org and a one-time login code.
    Not exercised by the tests (needs his account)."""

    def __init__(self, api_id, api_hash, peer, session="nod-bridge", interactive=True):
        import asyncio
        import threading
        from telethon import TelegramClient, events  # lazy import
        self._asyncio = asyncio
        self._q = queue.Queue()
        self._loop = asyncio.new_event_loop()
        self._client = TelegramClient(session, api_id, api_hash, loop=self._loop)
        self._peer = peer
        self._ready = threading.Event()
        self._error = None

        async def _start():
            try:
                if interactive:
                    await self._client.start()  # prompts for phone + code on first run
                else:  # launched by Nod: no terminal, never prompt
                    await self._client.connect()
                    if not await self._client.is_user_authorized():
                        raise RuntimeError("Telegram is not logged in. Run "
                                           "`python -m nodbridge login` once in a terminal.")
                self._entity = await self._client.get_entity(peer)
            except Exception as e:
                self._error = f"{type(e).__name__}: {e}"
                self._ready.set()
                return

            @self._client.on(events.NewMessage(incoming=True, from_users=self._entity))
            async def _h(ev):
                self._q.put(ev.raw_text or "")
            self._ready.set()
            await self._client.run_until_disconnected()

        threading.Thread(target=lambda: self._loop.run_until_complete(_start()),
                         daemon=True).start()
        if not self._ready.wait(60):
            raise RuntimeError("Telegram did not connect within 60 s (network or proxy?).")
        if self._error:
            raise RuntimeError(self._error)

    def send(self, text):
        fut = self._asyncio.run_coroutine_threadsafe(
            self._client.send_message(self._entity, text), self._loop)
        fut.result(30)

    def next_message(self, timeout):
        try:
            return self._q.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self):
        # bb760ea: disconnect() is a coroutine, so it has to be scheduled, not called.
        async def _bye():
            await self._client.disconnect()
        self._asyncio.run_coroutine_threadsafe(_bye(), self._loop)

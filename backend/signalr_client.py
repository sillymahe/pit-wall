from __future__ import annotations

import asyncio
import json
import logging
from typing import Callable, Awaitable

import requests
import websockets

logger = logging.getLogger("apex.signalr")

NEGOTIATE_URL = "https://livetiming.formula1.com/signalrcore/negotiate?negotiateVersion=1"
WS_BASE_URL = "wss://livetiming.formula1.com/signalrcore"

TOPICS = [
    "SessionInfo",
    "TimingData",
    "DriverList",
    "WeatherData",
    "TrackStatus",
    "RaceControlMessages",
    "TimingAppData",
    "TimingStats",
    "LapCount",
    "TeamRadio",
    "ExtrapolatedClock",
    "TopThree",
]


class F1SignalRClient:
    """Connects anonymously to F1's SignalR Core live timing WebSocket."""

    def __init__(
        self,
        on_initial: Callable[[dict], Awaitable[None]],
        on_delta: Callable[[str, object], Awaitable[None]],
        on_status: Callable[[str], Awaitable[None]],
    ) -> None:
        self._on_initial = on_initial
        self._on_delta = on_delta
        self._on_status = on_status
        self._running = False
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    def _negotiate_sync(self) -> tuple[str, str]:
        sess = requests.Session()
        resp = sess.post(NEGOTIATE_URL, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        token = data["connectionToken"]
        cookies = "; ".join(f"{k}={v}" for k, v in sess.cookies.get_dict().items())
        return token, cookies

    async def _run_loop(self) -> None:
        backoff = 2.0
        while self._running:
            try:
                await self._on_status("connecting")
                token, cookies = await asyncio.to_thread(self._negotiate_sync)
                headers = {"Cookie": cookies} if cookies else {}
                ws_url = f"{WS_BASE_URL}?id={token}"

                async with websockets.connect(
                    ws_url,
                    additional_headers=headers,
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=16 * 1024 * 1024,
                ) as ws:
                    await ws.send(json.dumps({"protocol": "json", "version": 1}) + "\x1e")
                    await ws.recv()  # Handshake ack

                    sub_msg = {
                        "type": 1,
                        "invocationId": "1",
                        "target": "Subscribe",
                        "arguments": [TOPICS],
                    }
                    await ws.send(json.dumps(sub_msg) + "\x1e")
                    await self._on_status("connected")
                    backoff = 2.0

                    async for raw_frame in ws:
                        if not self._running:
                            break
                        if not isinstance(raw_frame, str):
                            continue
                        for part in raw_frame.split("\x1e"):
                            part = part.strip()
                            if not part:
                                continue
                            msg = json.loads(part)
                            mtype = msg.get("type")
                            if mtype == 3 and msg.get("invocationId") == "1":
                                result = msg.get("result")
                                if isinstance(result, dict):
                                    await self._on_initial(result)
                            elif mtype == 1 and msg.get("target") == "feed":
                                args = msg.get("arguments") or []
                                if len(args) >= 2:
                                    topic, payload = args[0], args[1]
                                    await self._on_delta(str(topic), payload)
                            elif mtype == 6:
                                # SignalR keepalive ping -> reply with ping
                                await ws.send(json.dumps({"type": 6}) + "\x1e")

            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("SignalR connection error: %s", exc)
                await self._on_status("reconnecting")
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 1.6)

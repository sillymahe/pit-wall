from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from pathlib import Path
from typing import Any, Callable, Awaitable

import requests

logger = logging.getLogger("apex.transcribe")


class RadioTranscriber:
    """Offline local Team Radio MP3 transcriber using faster-whisper (tiny.en CPU)."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.cache_file = self.cache_dir / "transcripts.json"
        self.audio_dir = self.cache_dir / "radio_audio"
        self.audio_dir.mkdir(parents=True, exist_ok=True)
        self._transcripts: dict[str, str] = self._load_cache()
        self._in_flight: set[str] = set()
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._model = None
        self._model_failed = False
        self._worker_task: asyncio.Task | None = None
        self._on_update: Callable[[], Awaitable[None]] | None = None

    def _load_cache(self) -> dict[str, str]:
        if self.cache_file.exists():
            try:
                return json.loads(self.cache_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        return {}

    def _save_cache(self) -> None:
        try:
            self.cache_file.write_text(json.dumps(self._transcripts, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    def get_transcript(self, url: str) -> str | None:
        return self._transcripts.get(url)

    def start(self, on_update: Callable[[], Awaitable[None]]) -> None:
        self._on_update = on_update
        if self._worker_task is None or self._worker_task.done():
            self._worker_task = asyncio.create_task(self._worker())

    def enqueue_urls(self, urls: list[str]) -> None:
        for url in urls:
            if not url or url in self._transcripts or url in self._in_flight:
                continue
            self._in_flight.add(url)
            self._queue.put_nowait(url)

    def _transcribe_sync(self, url: str) -> str:
        if self._model is None and not self._model_failed:
            try:
                from faster_whisper import WhisperModel
                logger.info("Loading faster-whisper tiny.en model (one-time download if first run)...")
                self._model = WhisperModel("tiny.en", device="cpu", compute_type="int8")
            except Exception as exc:
                logger.warning("faster-whisper unavailable: %s", exc)
                self._model_failed = True
                return ""

        if self._model is None:
            return ""

        h = hashlib.sha1(url.encode("utf-8")).hexdigest()[:16]
        mp3_path = self.audio_dir / f"{h}.mp3"
        if not mp3_path.exists():
            r = requests.get(url, timeout=15)
            r.raise_for_status()
            mp3_path.write_bytes(r.content)

        import av
        import numpy as np

        container = av.open(str(mp3_path))
        resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=16000)
        chunks = []
        for frame in container.decode(audio=0):
            for resampled in resampler.resample(frame):
                chunks.append(resampled.to_ndarray().reshape(-1))
        for resampled in resampler.resample(None):
            chunks.append(resampled.to_ndarray().reshape(-1))
        container.close()
        if not chunks:
            return "[inaudible / empty audio]"
        audio_np = np.concatenate(chunks).astype(np.float32) / 32768.0

        segments, _ = self._model.transcribe(
            audio_np,
            beam_size=2,
            vad_filter=True,
            language="en",
            initial_prompt="Formula 1 team radio pit wall engineer driver box lap tyres pace penalty.",
        )
        text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
        return text or "[inaudible / engine noise]"

    async def _worker(self) -> None:
        while True:
            url = await self._queue.get()
            try:
                text = await asyncio.to_thread(self._transcribe_sync, url)
                if text:
                    self._transcripts[url] = text
                    self._save_cache()
                    if self._on_update:
                        await self._on_update()
            except Exception as exc:
                logger.warning("Transcription failed for %s: %s", url, exc)
            finally:
                self._in_flight.discard(url)
                self._queue.task_done()

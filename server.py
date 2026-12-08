from __future__ import annotations

import argparse
import asyncio
import json
import logging
import mimetypes
import os
import shutil
import sys
import webbrowser
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.http11 import Response

from backend.replay_service import ReplayService
from backend.schedule_service import fetch_schedule
from backend.signalr_client import F1SignalRClient
from backend.standings_service import fetch_standings
from backend.state import F1StateStore
from backend.track_map_service import get_circuit_geometry
from backend.transcribe_service import RadioTranscriber

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("apex.server")

if getattr(sys, "frozen", False):
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    FRONTEND_DIR = BUNDLE_DIR / "frontend"
    local_app = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    CACHE_DIR = local_app / "PitWall" / "cache"
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    seed_dir = FRONTEND_DIR / "data" / "seed"
    if seed_dir.exists():
        for src_file in seed_dir.glob("*.json"):
            dst = CACHE_DIR / src_file.name
            if not dst.exists():
                try:
                    shutil.copy2(src_file, dst)
                except Exception:
                    pass
else:
    ROOT_DIR = Path(__file__).resolve().parent
    FRONTEND_DIR = ROOT_DIR / "frontend"
    CACHE_DIR = ROOT_DIR / "cache"

store = F1StateStore()
replay = ReplayService(CACHE_DIR)
transcriber = RadioTranscriber(CACHE_DIR)
store.set_transcript_lookup(transcriber.get_transcript)
clients: set[ServerConnection] = set()
_broadcast_scheduled = False
_loaded_circuit_sig: str = ""


def _json_response(data: Any, status: int = 200) -> Response:
    body = json.dumps(data).encode("utf-8")
    headers = Headers([
        ("Content-Type", "application/json; charset=utf-8"),
        ("Content-Length", str(len(body))),
        ("Cache-Control", "no-store"),
    ])
    return Response(status, "OK" if status == 200 else "Error", headers, body)


def _file_response(file_path: Path) -> Response:
    if not file_path.exists() or not file_path.is_file():
        return _json_response({"error": "Not found"}, status=404)
    mime, _ = mimetypes.guess_type(str(file_path))
    if not mime:
        mime = "application/octet-stream"
    if mime.startswith("text/") or mime == "application/javascript":
        mime = f"{mime}; charset=utf-8"
    body = file_path.read_bytes()
    headers = Headers([
        ("Content-Type", mime),
        ("Content-Length", str(len(body))),
        ("Cache-Control", "no-store"),
    ])
    return Response(200, "OK", headers, body)


async def broadcast_now() -> None:
    if not clients:
        return
    snap = store.get_snapshot()
    payload = json.dumps({"type": "state", "data": snap})
    dead: list[ServerConnection] = []
    for ws in list(clients):
        try:
            await ws.send(payload)
        except Exception:
            dead.append(ws)
    for ws in dead:
        clients.discard(ws)


def _fetch_backfill_telemetry_sync(
    session_key: int, is_final: bool
) -> tuple[dict[str, dict[int, float]], dict[str, dict[int, dict[str, Any]]]]:
    import bisect
    import requests
    from backend.replay_service import _parse_iso

    tel_cache = CACHE_DIR / f"telemetry_{session_key}.json"
    if tel_cache.exists():
        try:
            raw = json.loads(tel_cache.read_text(encoding="utf-8"))
            laps_out = {str(k): {int(lk): float(lv) for lk, lv in v.items()} for k, v in (raw.get("laps") or {}).items()}
            meta_out = {str(k): {int(lk): lv for lk, lv in v.items()} for k, v in (raw.get("meta") or {}).items()}
            return laps_out, meta_out
        except Exception:
            pass

    laps_out: dict[str, dict[int, float]] = {}
    meta_out: dict[str, dict[int, dict[str, Any]]] = {}
    legacy_cache = CACHE_DIR / f"laps_{session_key}.json"
    try:
        r_laps = requests.get(f"https://api.openf1.org/v1/laps?session_key={session_key}", timeout=15)
        laps_rows = r_laps.json() if r_laps.status_code == 200 else []
        if not laps_rows:
            if legacy_cache.exists():
                raw = json.loads(legacy_cache.read_text(encoding="utf-8"))
                return {str(k): {int(lk): float(lv) for lk, lv in v.items()} for k, v in raw.items()}, {}
            return {}, {}

        stints_rows, pit_rows, pos_rows, int_rows = [], [], [], []
        for ep, target in [("stints", stints_rows), ("pit", pit_rows), ("position", pos_rows), ("intervals", int_rows)]:
            try:
                re_ep = requests.get(f"https://api.openf1.org/v1/{ep}?session_key={session_key}", timeout=15)
                if re_ep.status_code == 200 and isinstance(re_ep.json(), list):
                    target.extend(re_ep.json())
            except Exception:
                pass

        pos_tl: dict[str, tuple[list[float], list[int]]] = {}
        for p in pos_rows:
            num = str(p.get("driver_number") or "")
            pv = p.get("position")
            pts = _parse_iso(p.get("date"))
            if num and pv and pts > 0:
                arr = pos_tl.setdefault(num, ([], []))
                arr[0].append(pts)
                arr[1].append(int(pv))

        int_tl: dict[str, tuple[list[float], list[tuple[float | None, float | None]]]] = {}
        for iv in int_rows:
            num = str(iv.get("driver_number") or "")
            its = _parse_iso(iv.get("date"))
            if num and its > 0:
                g = iv.get("gap_to_leader")
                i_v = iv.get("interval")
                arr = int_tl.setdefault(num, ([], []))
                arr[0].append(its)
                arr[1].append((float(g) if isinstance(g, (int, float)) else None, float(i_v) if isinstance(i_v, (int, float)) else None))

        stints_by_num: dict[str, list[dict[str, Any]]] = {}
        pit_laps: dict[str, set[int]] = {}
        for st in stints_rows:
            num = str(st.get("driver_number") or "")
            if num:
                stints_by_num.setdefault(num, []).append(st)
                ls = int(st.get("lap_start") or 1)
                if ls > 1:
                    pit_laps.setdefault(num, set()).add(ls)
        for pt in pit_rows:
            num = str(pt.get("driver_number") or "")
            if num and pt.get("lap_number"):
                pit_laps.setdefault(num, set()).add(int(pt["lap_number"]))

        for row in laps_rows:
            num = str(row.get("driver_number") or "")
            lap_n = row.get("lap_number")
            dur = row.get("lap_duration")
            if not num or not lap_n or not dur:
                continue
            li = int(lap_n)
            laps_out.setdefault(num, {})[li] = round(float(dur), 3)

            l_start = _parse_iso(row.get("date_start"))
            l_end = l_start + float(dur) if l_start > 0 else 0.0
            lp_pos = None
            if l_end > 0 and num in pos_tl:
                pts_a, vals_a = pos_tl[num]
                idx_p = bisect.bisect_right(pts_a, l_end) - 1
                if idx_p >= 0:
                    lp_pos = vals_a[idx_p]
            lp_gap = 0.0 if lp_pos == 1 else None
            lp_int = 0.0 if lp_pos == 1 else None
            if l_end > 0 and lp_pos != 1 and num in int_tl:
                its_a, ivals_a = int_tl[num]
                idx_i = bisect.bisect_right(its_a, l_end) - 1
                if idx_i >= 0:
                    gv, ivv = ivals_a[idx_i]
                    if gv is not None:
                        lp_gap = round(gv, 3)
                    if ivv is not None:
                        lp_int = round(ivv, 3)

            comp = ""
            for st in stints_by_num.get(num, []):
                if int(st.get("lap_start") or 1) <= li <= int(st.get("lap_end") or 999):
                    comp = str(st.get("compound") or "").upper()
            meta_out.setdefault(num, {})[li] = {
                "pos": lp_pos,
                "gapSec": lp_gap,
                "intervalSec": lp_int,
                "s1": round(float(row["duration_sector_1"]), 3) if row.get("duration_sector_1") else None,
                "s2": round(float(row["duration_sector_2"]), 3) if row.get("duration_sector_2") else None,
                "s3": round(float(row["duration_sector_3"]), 3) if row.get("duration_sector_3") else None,
                "compound": comp,
                "pit": li in pit_laps.get(num, set()) or bool(row.get("is_pit_out_lap")),
                "stSpeed": int(row["st_speed"]) if row.get("st_speed") else None,
            }

        if laps_out and is_final:
            tel_cache.write_text(json.dumps({"laps": laps_out, "meta": meta_out}), encoding="utf-8")
            legacy_cache.write_text(json.dumps(laps_out), encoding="utf-8")
    except Exception as exc:
        logger.warning("Telemetry backfill failed for %s: %s", session_key, exc)
        if legacy_cache.exists():
            try:
                raw = json.loads(legacy_cache.read_text(encoding="utf-8"))
                return {str(k): {int(lk): float(lv) for lk, lv in v.items()} for k, v in raw.items()}, {}
            except Exception:
                pass
    return laps_out, meta_out


def _sync_sidecars_from_snapshot(snap: dict[str, Any]) -> None:
    global _loaded_circuit_sig
    sess = snap.get("session") or {}
    ck = sess.get("circuitKey")
    sk = sess.get("sessionKey")
    cname = sess.get("circuit") or sess.get("location") or ""
    sig = f"{ck}:{sk}:{cname}"
    if (ck or sk or cname) and sig != _loaded_circuit_sig:
        _loaded_circuit_sig = sig

        async def _load_map_and_laps() -> None:
            geom = await asyncio.to_thread(get_circuit_geometry, CACHE_DIR, ck, sk, cname)
            if geom:
                store.set_track_geometry(geom)
            if sk and store.mode == "live":
                is_final = str(sess.get("sessionStatus") or "").lower() in ("finalised", "ends")
                laps_map, meta_map = await asyncio.to_thread(_fetch_backfill_telemetry_sync, int(sk), is_final)
                if laps_map:
                    store.set_backfill_laps(laps_map, meta_map)
            await broadcast_now()

        asyncio.create_task(_load_map_and_laps())

    radios = snap.get("teamRadio") or []
    if radios:
        # Auto-transcribe newest 15 clips first
        transcriber.enqueue_urls([r["audioUrl"] for r in radios[:15] if r.get("audioUrl")])


def schedule_broadcast() -> None:
    global _broadcast_scheduled
    if _broadcast_scheduled:
        return
    _broadcast_scheduled = True

    async def _flush() -> None:
        global _broadcast_scheduled
        await asyncio.sleep(0.15)  # Coalesce rapid SignalR bursts to <= ~6fps
        _broadcast_scheduled = False
        await broadcast_now()

    asyncio.create_task(_flush())


async def on_signalr_initial(payload: dict) -> None:
    if store.mode == "live":
        snap = store.apply_initial(payload)
        _sync_sidecars_from_snapshot(snap)
        await broadcast_now()


async def on_signalr_delta(topic: str, payload: Any) -> None:
    if store.mode == "live":
        snap = store.apply_delta(topic, payload)
        if topic in ("SessionInfo", "TeamRadio"):
            _sync_sidecars_from_snapshot(snap)
        schedule_broadcast()


async def on_signalr_status(status: str) -> None:
    store.connection_status = status
    if store.mode == "live":
        schedule_broadcast()


async def on_replay_frame(raw: dict[str, Any], meta: dict[str, Any]) -> None:
    if store.mode == "replay":
        snap = store.set_replay_snapshot(raw, meta)
        _sync_sidecars_from_snapshot(snap)
        await broadcast_now()


async def on_transcript_ready() -> None:
    store.rebuild_snapshot()
    await broadcast_now()


signalr = F1SignalRClient(on_signalr_initial, on_signalr_delta, on_signalr_status)


async def handle_http_or_ws(connection: ServerConnection, request) -> Response | None:
    parsed = urlparse(request.path)
    path = parsed.path
    query = parse_qs(parsed.query)

    # Upgrade /ws to WebSocket
    if path == "/ws":
        return None

    # REST API routes
    if path == "/api/health":
        return _json_response({"ok": True, "mode": store.mode, "status": store.connection_status})

    if path == "/api/state":
        return _json_response(store.get_snapshot())

    if path == "/api/radio/transcribe":
        url = (query.get("url") or [""])[0]
        if url:
            transcriber.enqueue_urls([url])
        else:
            radios = store.get_snapshot().get("teamRadio") or []
            transcriber.enqueue_urls([r["audioUrl"] for r in radios if r.get("audioUrl")])
        return _json_response({"ok": True})

    if path == "/api/sessions":
        year = int((query.get("year") or ["2026"])[0])
        sessions = await asyncio.to_thread(replay.list_sessions, year)
        return _json_response({"year": year, "sessions": sessions})

    if path == "/api/standings":
        base = await asyncio.to_thread(fetch_standings, CACHE_DIR)
        store.set_standings_base(base)
        return _json_response(store.get_snapshot().get("standings", base))

    if path == "/api/schedule":
        year = int((query.get("year") or ["2026"])[0])
        sched = await asyncio.to_thread(fetch_schedule, CACHE_DIR, year)
        return _json_response(sched)

    if path == "/api/circuit":
        ck_raw = (query.get("circuit_key") or [""])[0]
        ck = int(ck_raw) if ck_raw.isdigit() else None
        cname = (query.get("circuit_name") or [""])[0]
        geom = await asyncio.to_thread(get_circuit_geometry, CACHE_DIR, ck, None, cname)
        if not geom:
            return _json_response({"available": False})
        return _json_response({
            "available": True,
            "points": geom.get("points") or [],
            "t": geom.get("t") or [],
            "sfLine": geom.get("sfLine"),
            "sectorSplits": geom.get("sectorSplits") or [0.333, 0.667],
            "pitLane": geom.get("pitLane"),
            "corners": geom.get("corners") or [],
        })

    if path == "/api/mode":
        target_mode = (query.get("mode") or ["live"])[0]
        if target_mode == "live":
            replay.playing = False
            store.mode = "live"
            store.replay_meta["active"] = False
            await signalr.stop()
            signalr.start()
            await broadcast_now()
        return _json_response({"mode": store.mode})

    if path == "/api/replay/load":
        session_key = int((query.get("session_key") or ["0"])[0])
        if not session_key:
            return _json_response({"error": "Missing session_key"}, status=400)
        store.mode = "replay"
        replay.playing = False
        await asyncio.to_thread(replay.load_session_sync, session_key)
        replay.start_loop(on_replay_frame)
        await replay.emit_current()
        return _json_response({"ok": True, "replay": store.replay_meta})

    if path == "/api/replay/control":
        action = (query.get("action") or [""])[0]
        val = (query.get("value") or ["0"])[0]
        if store.mode != "replay" or not replay.session_data:
            return _json_response({"error": "No replay loaded"}, status=400)
        if action == "play":
            if replay.cursor_ts >= replay.timeline_end - 1:
                replay.seek_lap(1)
            replay.playing = True
        elif action == "pause":
            replay.playing = False
        elif action == "speed":
            replay.speed = max(0.5, min(32.0, float(val)))
        elif action == "seek_lap":
            replay.seek_lap(int(float(val)))
        elif action == "seek_pct":
            replay.seek_pct(float(val))
        await replay.emit_current()
        return _json_response({"ok": True, "replay": store.replay_meta})

    if path == "/api/settings/pitloss":
        val = (query.get("value") or [""])[0]
        store.pit_loss_override = float(val) if val else None
        store.rebuild_snapshot()
        await broadcast_now()
        return _json_response({"pitLoss": store.get_snapshot()["pitLoss"]})

    # Static frontend files
    if path == "/":
        return _file_response(FRONTEND_DIR / "index.html")
    rel = path.lstrip("/")
    target = (FRONTEND_DIR / rel).resolve()
    if FRONTEND_DIR.resolve() in target.parents or target == FRONTEND_DIR.resolve():
        return _file_response(target)
    return _json_response({"error": "Forbidden"}, status=403)


async def ws_handler(ws: ServerConnection) -> None:
    clients.add(ws)
    try:
        snap = store.get_snapshot()
        await ws.send(json.dumps({"type": "state", "data": snap}))
        async for raw_msg in ws:
            try:
                msg = json.loads(raw_msg)
            except Exception:
                continue
            if msg.get("type") == "ping":
                await ws.send(json.dumps({"type": "pong"}))
    finally:
        clients.discard(ws)


async def main(host: str, port: int, open_browser: bool) -> None:
    transcriber.start(on_transcript_ready)

    async def _init_standings() -> None:
        base = await asyncio.to_thread(fetch_standings, CACHE_DIR)
        store.set_standings_base(base)
        await broadcast_now()

    asyncio.create_task(_init_standings())
    signalr.start()

    async with serve(
        ws_handler,
        host,
        port,
        process_request=handle_http_or_ws,
    ):
        url = f"http://{host}:{port}"
        logger.info("Apex Pitwall running at %s", url)
        if open_browser:
            webbrowser.open(url)
        await asyncio.Future()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Apex Pitwall - Personal F1 Live Timing Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        asyncio.run(main(args.host, args.port, not args.no_browser))
    except KeyboardInterrupt:
        pass

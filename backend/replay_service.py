from __future__ import annotations

import asyncio
import bisect
import json
import logging
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Awaitable

import requests

from backend.state import format_seconds_lap

logger = logging.getLogger("apex.replay")

OPENF1_BASE = "https://api.openf1.org/v1"


def _parse_iso(ts: str | None) -> float:
    if not ts:
        return 0.0
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def _fmt_gap(val: Any) -> str:
    if val is None or val == "":
        return ""
    if isinstance(val, (int, float)):
        if val == 0:
            return "Leader"
        return f"+{val:.3f}"
    return str(val)


def _fmt_interval(val: Any) -> str:
    if val is None or val == "":
        return ""
    if isinstance(val, (int, float)):
        return f"+{val:.3f}"
    return str(val)


class ReplayService:
    """Downloads, caches, and plays back historical F1 sessions from OpenF1."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.session_data: dict[str, Any] | None = None
        self.timeline_start: float = 0.0
        self.timeline_end: float = 0.0
        self.cursor_ts: float = 0.0
        self.total_laps: int = 0
        self.playing: bool = False
        self.speed: float = 4.0
        self._task: asyncio.Task | None = None
        self._on_frame: Callable[[dict[str, Any], dict[str, Any]], Awaitable[None]] | None = None

    def list_sessions(self, year: int) -> list[dict[str, Any]]:
        cache_file = self.cache_dir / f"sessions_{year}.json"
        now_ts = datetime.utcnow().timestamp()
        try:
            r = requests.get(f"{OPENF1_BASE}/sessions?year={year}", timeout=12)
            r.raise_for_status()
            rows = r.json()
            cache_file.write_text(json.dumps(rows), encoding="utf-8")
        except Exception as exc:
            logger.warning("OpenF1 sessions fetch failed: %s", exc)
            if cache_file.exists():
                rows = json.loads(cache_file.read_text(encoding="utf-8"))
            else:
                return []

        out = []
        for s in rows:
            if s.get("is_cancelled"):
                continue
            start_ts = _parse_iso(s.get("date_start"))
            # Show completed or currently started sessions
            if start_ts <= now_ts + 3600:
                out.append({
                    "session_key": s.get("session_key"),
                    "year": s.get("year"),
                    "country_name": s.get("country_name"),
                    "country_code": s.get("country_code"),
                    "location": s.get("location"),
                    "circuit_short_name": s.get("circuit_short_name"),
                    "session_name": s.get("session_name"),
                    "session_type": s.get("session_type"),
                    "date_start": s.get("date_start"),
                })
        out.reverse()
        return out

    def load_session_sync(self, session_key: int) -> dict[str, Any]:
        cache_file = self.cache_dir / f"replay_{session_key}.json"
        if cache_file.exists():
            data = json.loads(cache_file.read_text(encoding="utf-8"))
            self._prepare_session(data)
            return data

        sess_meta_r = requests.get(f"{OPENF1_BASE}/sessions?session_key={session_key}", timeout=12)
        sess_meta_r.raise_for_status()
        meta_list = sess_meta_r.json()
        meta = meta_list[0] if meta_list else {"session_key": session_key}

        endpoints = ["drivers", "position", "intervals", "laps", "stints", "pit", "race_control", "weather", "team_radio"]
        bundle: dict[str, Any] = {"session": meta}
        for ep in endpoints:
            try:
                r = requests.get(f"{OPENF1_BASE}/{ep}?session_key={session_key}", timeout=20)
                bundle[ep] = r.json() if r.status_code == 200 else []
            except Exception as exc:
                logger.warning("OpenF1 %s failed: %s", ep, exc)
                bundle[ep] = []

        cache_file.write_text(json.dumps(bundle), encoding="utf-8")
        self._prepare_session(bundle)
        return bundle

    def _prepare_session(self, data: dict[str, Any]) -> None:
        self.session_data = data
        # Pre-parse timestamps for fast seeking
        for ep, key in [
            ("position", "date"),
            ("intervals", "date"),
            ("laps", "date_start"),
            ("pit", "date"),
            ("race_control", "date"),
            ("weather", "date"),
            ("team_radio", "date"),
        ]:
            for row in data.get(ep, []):
                row["_ts"] = _parse_iso(row.get(key))
            if isinstance(data.get(ep), list):
                data[ep].sort(key=lambda r: float(r.get("_ts") or 0.0))

        # Determine timeline bounds from laps / position
        ts_vals = [r["_ts"] for r in data.get("laps", []) if r.get("_ts", 0) > 0]
        if not ts_vals:
            ts_vals = [r["_ts"] for r in data.get("position", []) if r.get("_ts", 0) > 0]
        if not ts_vals:
            meta = data.get("session") or {}
            ts_vals = [_parse_iso(meta.get("date_start")), _parse_iso(meta.get("date_end"))]

        self.timeline_start = min(ts_vals) if ts_vals else 0.0
        end_candidates = [r["_ts"] + (r.get("lap_duration") or 90.0) for r in data.get("laps", []) if r.get("_ts", 0) > 0]
        self.timeline_end = max(end_candidates) if end_candidates else (max(ts_vals) if ts_vals else self.timeline_start + 3600)
        self.total_laps = max([int(r.get("lap_number") or 0) for r in data.get("laps", [])] or [0])
        # Start near finish or lap 1? Start at lap 10 or 15% so user sees active racing, or let user scrub freely
        self.cursor_ts = self.timeline_end  # Default to full session overview, play restarts from lap 1 if at end

    def start_loop(self, on_frame: Callable[[dict[str, Any], dict[str, Any]], Awaitable[None]]) -> None:
        self._on_frame = on_frame
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    async def stop_loop(self) -> None:
        self.playing = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(0.5)
            if not self.playing or not self.session_data or not self._on_frame:
                continue
            self.cursor_ts += 0.5 * self.speed
            if self.cursor_ts >= self.timeline_end:
                self.cursor_ts = self.timeline_end
                self.playing = False
            raw, meta = self.build_frame_at(self.cursor_ts)
            await self._on_frame(raw, meta)

    async def emit_current(self) -> None:
        if self.session_data and self._on_frame:
            raw, meta = self.build_frame_at(self.cursor_ts)
            await self._on_frame(raw, meta)

    def seek_lap(self, lap_num: int) -> None:
        if not self.session_data:
            return
        lap_num = max(1, min(self.total_laps or 1, lap_num))
        candidates = [r["_ts"] for r in self.session_data.get("laps", []) if r.get("lap_number") == lap_num and r.get("_ts", 0) > 0]
        if candidates:
            self.cursor_ts = min(candidates) + 5.0

    def seek_pct(self, pct: float) -> None:
        pct = max(0.0, min(1.0, pct))
        self.cursor_ts = self.timeline_start + pct * max(1.0, self.timeline_end - self.timeline_start)

    def build_frame_at(self, ts: float) -> tuple[dict[str, Any], dict[str, Any]]:
        assert self.session_data is not None
        data = self.session_data
        s_meta = data.get("session") or {}

        # Deduplicate drivers (keep latest entry per driver_number)
        drv_map: dict[str, dict[str, Any]] = {}
        for d in data.get("drivers", []):
            num = str(d.get("driver_number") or "")
            if not num:
                continue
            drv_map[num] = {
                "RacingNumber": num,
                "BroadcastName": d.get("broadcast_name") or "",
                "FullName": d.get("full_name") or "",
                "Tla": d.get("name_acronym") or num,
                "TeamName": d.get("team_name") or "",
                "TeamColour": d.get("team_colour") or "94A3B8",
                "FirstName": d.get("first_name") or "",
                "LastName": d.get("last_name") or "",
                "HeadshotUrl": d.get("headshot_url") or "",
            }

        # Latest position <= ts & per-driver timeline for lap-level position lookup
        pos_by_num: dict[str, int] = {}
        grid_by_num: dict[str, int] = {}
        pos_tl_ts: dict[str, list[float]] = {}
        pos_tl_val: dict[str, list[int]] = {}
        for p in data.get("position", []):
            num = str(p.get("driver_number") or "")
            p_val = p.get("position")
            if not num or not p_val:
                continue
            p_int = int(p_val)
            p_ts = float(p.get("_ts") or 0)
            pos_tl_ts.setdefault(num, []).append(p_ts)
            pos_tl_val.setdefault(num, []).append(p_int)
            if num not in grid_by_num:
                grid_by_num[num] = p_int
            if p_ts <= ts:
                pos_by_num[num] = p_int

        # Latest interval <= ts & per-driver timeline
        int_by_num: dict[str, dict[str, Any]] = {}
        int_tl_ts: dict[str, list[float]] = {}
        int_tl_val: dict[str, list[tuple[float | None, float | None]]] = {}
        for iv in data.get("intervals", []):
            num = str(iv.get("driver_number") or "")
            if not num:
                continue
            iv_ts = float(iv.get("_ts") or 0)
            g_raw = iv.get("gap_to_leader")
            i_raw = iv.get("interval")
            g_num = float(g_raw) if isinstance(g_raw, (int, float)) else None
            i_num = float(i_raw) if isinstance(i_raw, (int, float)) else None
            int_tl_ts.setdefault(num, []).append(iv_ts)
            int_tl_val.setdefault(num, []).append((g_num, i_num))
            if iv_ts <= ts:
                int_by_num[num] = iv

        # Completed & active laps <= ts (plus full per-driver lap list for forward track progress)
        completed_laps_by_num: dict[str, list[dict[str, Any]]] = {}
        all_laps_by_num: dict[str, list[dict[str, Any]]] = {}
        current_lap = 1
        for lp in data.get("laps", []):
            num = str(lp.get("driver_number") or "")
            if not num:
                continue
            l_start = float(lp.get("_ts") or 0)
            if l_start > 0:
                all_laps_by_num.setdefault(num, []).append(lp)
            if l_start > ts:
                continue
            l_num = int(lp.get("lap_number") or 0)
            if l_num > current_lap:
                current_lap = l_num
            dur = lp.get("lap_duration")
            # Consider lap completed if ts >= l_start + dur (or if dur is present and next lap started)
            if dur and (l_start + float(dur) <= ts or ts >= self.timeline_end - 1):
                completed_laps_by_num.setdefault(num, []).append(lp)

        # Pits <= ts
        pits_by_num: dict[str, list[dict[str, Any]]] = {}
        in_pit_num: set[str] = set()
        for pt in data.get("pit", []):
            if pt.get("_ts", 0) <= ts:
                num = str(pt.get("driver_number") or "")
                pits_by_num.setdefault(num, []).append(pt)
                if ts - pt.get("_ts", 0) < (pt.get("pit_duration") or 22.0):
                    in_pit_num.add(num)

        # Stints active up to driver's current lap
        stints_by_num: dict[str, list[dict[str, Any]]] = {}
        for st in data.get("stints", []):
            num = str(st.get("driver_number") or "")
            drv_lap = len(completed_laps_by_num.get(num, [])) + 1
            if int(st.get("lap_start") or 1) <= max(drv_lap, current_lap if ts >= self.timeline_end - 1 else drv_lap):
                stints_by_num.setdefault(num, []).append(st)

        # Build TimingData, TimingAppData, TimingStats
        timing_lines: dict[str, Any] = {}
        app_lines: dict[str, Any] = {}
        stats_lines: dict[str, Any] = {}
        lap_history: dict[str, list[dict[str, Any]]] = {}
        car_progress: dict[str, dict[str, Any]] = {}

        for num in drv_map:
            pos = pos_by_num.get(num, grid_by_num.get(num, 99))
            iv = int_by_num.get(num) or {}
            laps = completed_laps_by_num.get(num, [])
            last_lp = laps[-1] if laps else None

            # Map pit laps & stint compounds per lap
            drv_stints_all = [s for s in data.get("stints", []) if str(s.get("driver_number") or "") == num]
            pit_laps_set: set[int] = set()
            for pt in pits_by_num.get(num, []):
                if pt.get("lap_number"):
                    pit_laps_set.add(int(pt["lap_number"]))
            for st_all in drv_stints_all:
                ls = int(st_all.get("lap_start") or 1)
                if ls > 1:
                    pit_laps_set.add(ls)

            p_ts_arr = pos_tl_ts.get(num) or []
            p_val_arr = pos_tl_val.get(num) or []
            i_ts_arr = int_tl_ts.get(num) or []
            i_val_arr = int_tl_val.get(num) or []

            hist_entries: list[dict[str, Any]] = []
            for lp in laps:
                l_num = lp.get("lap_number")
                dur = lp.get("lap_duration")
                if not l_num or not dur:
                    continue
                l_int = int(l_num)
                l_end = float(lp.get("_ts") or 0) + float(dur)

                # Position at end of lap
                lp_pos = grid_by_num.get(num)
                if p_ts_arr:
                    idx_p = bisect.bisect_right(p_ts_arr, l_end) - 1
                    if idx_p >= 0:
                        lp_pos = p_val_arr[idx_p]

                # Gap / interval at end of lap
                lp_gap = 0.0 if lp_pos == 1 else None
                lp_int = 0.0 if lp_pos == 1 else None
                if i_ts_arr and lp_pos != 1:
                    idx_i = bisect.bisect_right(i_ts_arr, l_end) - 1
                    if idx_i >= 0:
                        g_v, i_v = i_val_arr[idx_i]
                        if g_v is not None:
                            lp_gap = round(g_v, 3)
                        if i_v is not None:
                            lp_int = round(i_v, 3)

                # Tyre compound on this lap
                comp = ""
                for st_all in drv_stints_all:
                    ls = int(st_all.get("lap_start") or 1)
                    le = int(st_all.get("lap_end") or 999)
                    if ls <= l_int <= le:
                        comp = str(st_all.get("compound") or "").upper()
                is_pit = l_int in pit_laps_set or bool(lp.get("is_pit_out_lap"))

                hist_entries.append({
                    "lap": l_int,
                    "t": round(float(dur), 3),
                    "pos": lp_pos,
                    "gapSec": lp_gap,
                    "intervalSec": lp_int,
                    "s1": round(float(lp["duration_sector_1"]), 3) if lp.get("duration_sector_1") else None,
                    "s2": round(float(lp["duration_sector_2"]), 3) if lp.get("duration_sector_2") else None,
                    "s3": round(float(lp["duration_sector_3"]), 3) if lp.get("duration_sector_3") else None,
                    "compound": comp,
                    "pit": is_pit,
                    "stSpeed": int(lp["st_speed"]) if lp.get("st_speed") else None,
                })
            lap_history[num] = hist_entries

            # Best lap & best sectors from completed laps
            best_lp = None
            best_secs: list[float | None] = [None, None, None]
            best_speeds = {"I1": 0, "I2": 0, "FL": 0, "ST": 0}
            for lp in laps:
                d = lp.get("lap_duration")
                if d and (best_lp is None or d < best_lp):
                    best_lp = d
                for idx_s, k_s in enumerate(("duration_sector_1", "duration_sector_2", "duration_sector_3")):
                    sv = lp.get(k_s)
                    if sv and (best_secs[idx_s] is None or sv < best_secs[idx_s]):
                        best_secs[idx_s] = sv
                for sp_k, o_k in [("I1", "i1_speed"), ("I2", "i2_speed"), ("ST", "st_speed")]:
                    sp_v = lp.get(o_k) or 0
                    if sp_v > best_speeds[sp_k]:
                        best_speeds[sp_k] = sp_v

            sectors_out = []
            if last_lp:
                for idx_s, (dk, sk) in enumerate([
                    ("duration_sector_1", "segments_sector_1"),
                    ("duration_sector_2", "segments_sector_2"),
                    ("duration_sector_3", "segments_sector_3"),
                ]):
                    sv = last_lp.get(dk)
                    segs = [{"Status": int(x or 0)} for x in (last_lp.get(sk) or [])]
                    pb = sv is not None and best_secs[idx_s] is not None and abs(sv - best_secs[idx_s]) < 0.0005
                    sectors_out.append({
                        "Value": f"{sv:.3f}" if sv else "",
                        "PersonalFastest": pb,
                        "OverallFastest": False,
                        "Segments": segs,
                    })

            gap_val = iv.get("gap_to_leader")
            int_val = iv.get("interval")
            gap_str = "Leader" if pos == 1 else _fmt_gap(gap_val)
            int_str = "Interval" if pos == 1 else _fmt_interval(int_val)

            last_dur = last_lp.get("lap_duration") if last_lp else None

            # Compute monotonic forward track progress for this driver at timestamp ts
            drv_all_laps = all_laps_by_num.get(num) or []
            active_lp = None
            is_final_driver_lap = False
            for idx_a, cand in enumerate(drv_all_laps):
                if float(cand.get("_ts") or 0) <= ts:
                    active_lp = cand
                    is_final_driver_lap = (idx_a == len(drv_all_laps) - 1)
                else:
                    break

            retired_car = False
            if not drv_all_laps or active_lp is None:
                # Before race start: stagger on grid behind Start/Finish
                grid_p = grid_by_num.get(num, pos if pos < 99 else 20)
                car_progress[num] = {"t": round((1.0 - 0.008 * grid_p) % 1.0, 5)}
            else:
                l_start = float(active_lp.get("_ts") or 0)
                elapsed = max(0.0, ts - l_start)
                dur_val = active_lp.get("lap_duration")
                if dur_val and float(dur_val) > 0:
                    dur_f = float(dur_val)
                    if elapsed >= dur_f:
                        if ts >= self.timeline_end - 1:
                            p_rank = pos if pos < 99 else 20
                            car_progress[num] = {"t": round((1.0 - 0.004 * max(0, p_rank - 1)) % 1.0, 5)}
                        elif is_final_driver_lap and elapsed > dur_f + 30.0:
                            retired_car = True
                            car_progress[num] = {"t": 0.998}
                        else:
                            # Brief boundary before next lap starts: hold right at S/F without going backwards
                            car_progress[num] = {"sec": 2, "frac": 0.996}
                    else:
                        s1_d = active_lp.get("duration_sector_1")
                        s2_d = active_lp.get("duration_sector_2")
                        s3_d = active_lp.get("duration_sector_3")
                        if s1_d and s2_d and s3_d and float(s1_d) > 0 and float(s2_d) > 0 and float(s3_d) > 0:
                            s1f, s2f, s3f = float(s1_d), float(s2_d), float(s3_d)
                            tot_s = s1f + s2f + s3f
                            scale_s = dur_f / tot_s if tot_s > 0 else 1.0
                            s1f *= scale_s
                            s2f *= scale_s
                            s3f *= scale_s
                            if elapsed < s1f:
                                car_progress[num] = {"sec": 0, "frac": round(elapsed / s1f, 5)}
                            elif elapsed < s1f + s2f:
                                car_progress[num] = {"sec": 1, "frac": round((elapsed - s1f) / s2f, 5)}
                            else:
                                car_progress[num] = {"sec": 2, "frac": round(min(0.998, (elapsed - s1f - s2f) / s3f), 5)}
                        else:
                            car_progress[num] = {"t": round(min(0.998, elapsed / dur_f), 5)}
                else:
                    est_dur = best_lp or 90.0
                    if is_final_driver_lap and elapsed > est_dur + 45.0:
                        retired_car = True
                        car_progress[num] = {"t": round(min(0.995, (elapsed % est_dur) / est_dur), 5)}
                    else:
                        car_progress[num] = {"t": round(min(0.995, elapsed / est_dur), 5)}

            timing_lines[num] = {
                "Position": str(pos),
                "RacingNumber": num,
                "InPit": num in in_pit_num,
                "PitOut": bool(last_lp.get("is_pit_out_lap")) if last_lp else False,
                "Retired": retired_car,
                "NumberOfLaps": len(laps),
                "NumberOfPitStops": len(pits_by_num.get(num, [])),
                "GapToLeader": gap_str,
                "IntervalToPositionAhead": {"Value": int_str, "Catching": False},
                "LastLapTime": {
                    "Value": format_seconds_lap(last_dur),
                    "PersonalFastest": bool(last_dur and best_lp and abs(last_dur - best_lp) < 0.0005),
                },
                "BestLapTime": {"Value": format_seconds_lap(best_lp)},
                "Sectors": sectors_out,
                "Speeds": {
                    "ST": {"Value": str(last_lp.get("st_speed") or "")} if last_lp else {},
                },
            }

            stints_formatted = []
            drv_lap_total = len(laps)
            for st in stints_by_num.get(num, []):
                l_start = int(st.get("lap_start") or 1)
                l_end = min(int(st.get("lap_end") or drv_lap_total), max(drv_lap_total, l_start))
                age = int(st.get("tyre_age_at_start") or 0) + max(0, l_end - l_start + 1)
                stints_formatted.append({
                    "Compound": st.get("compound") or "UNKNOWN",
                    "New": "true" if int(st.get("tyre_age_at_start") or 0) == 0 else "false",
                    "TotalLaps": age,
                    "StartLaps": int(st.get("tyre_age_at_start") or 0),
                })

            app_lines[num] = {
                "RacingNumber": num,
                "GridPos": str(grid_by_num.get(num, pos)),
                "Stints": stints_formatted,
            }
            stats_lines[num] = {
                "RacingNumber": num,
                "PersonalBestLapTime": {"Value": format_seconds_lap(best_lp)},
                "BestSectors": [{"Value": f"{x:.3f}" if x else ""} for x in best_secs],
                "BestSpeeds": {k: {"Value": str(v) if v else ""} for k, v in best_speeds.items()},
            }

        # Weather <= ts
        weather_now = {}
        for w in data.get("weather", []):
            if w.get("_ts", 0) <= ts:
                weather_now = w
        weather_out = {
            "TrackTemp": str(weather_now.get("track_temperature") or ""),
            "AirTemp": str(weather_now.get("air_temperature") or ""),
            "Humidity": str(weather_now.get("humidity") or ""),
            "WindSpeed": str(weather_now.get("wind_speed") or ""),
            "WindDirection": str(weather_now.get("wind_direction") or ""),
            "Rainfall": str(weather_now.get("rainfall") or "0"),
        }

        # Race control <= ts & track status inference
        rc_out = []
        track_status = {"Status": "1", "Message": "AllClear"}
        for rc in data.get("race_control", []):
            if rc.get("_ts", 0) <= ts:
                msg = str(rc.get("message") or "")
                up = msg.upper()
                if "RED FLAG" in up:
                    track_status = {"Status": "5", "Message": "Red"}
                elif "SAFETY CAR DEPLOYED" in up:
                    track_status = {"Status": "4", "Message": "SCDeployed"}
                elif "VIRTUAL SAFETY CAR DEPLOYED" in up:
                    track_status = {"Status": "6", "Message": "VSCDeployed"}
                elif "GREEN LIGHT" in up or "CLEAR" in up or "SAFETY CAR IN" in up or "VSC ENDING" in up:
                    track_status = {"Status": "1", "Message": "AllClear"}
                elif "YELLOW" in up and "SECTOR" in up:
                    track_status = {"Status": "2", "Message": "Yellow"}
                rc_out.append({
                    "Utc": rc.get("date") or "",
                    "Lap": rc.get("lap_number"),
                    "Category": rc.get("category") or "Other",
                    "Flag": rc.get("flag") or "",
                    "Scope": rc.get("scope") or "",
                    "RacingNumber": str(rc.get("driver_number") or ""),
                    "Message": msg,
                })

        # Team radio <= ts
        radio_out = []
        for rad in data.get("team_radio", []):
            if rad.get("_ts", 0) <= ts:
                radio_out.append({
                    "Utc": rad.get("date") or "",
                    "RacingNumber": str(rad.get("driver_number") or ""),
                    "Url": rad.get("recording_url") or "",
                })

        raw = {
            "SessionInfo": {
                "Meeting": {
                    "Key": s_meta.get("meeting_key"),
                    "Name": f"{s_meta.get('country_name', '')} Grand Prix".strip(),
                    "Location": s_meta.get("location") or "",
                    "Country": {"Code": s_meta.get("country_code") or ""},
                    "Circuit": {"Key": s_meta.get("circuit_key"), "ShortName": s_meta.get("circuit_short_name") or ""},
                },
                "Key": s_meta.get("session_key"),
                "Type": s_meta.get("session_type") or "Race",
                "Name": s_meta.get("session_name") or "Race",
                "GmtOffset": s_meta.get("gmt_offset") or "00:00:00",
                "SessionStatus": "Finalised" if ts >= self.timeline_end - 1 else "Started",
            },
            "DriverList": drv_map,
            "TimingData": {"Lines": timing_lines},
            "TimingAppData": {"Lines": app_lines},
            "TimingStats": {"Lines": stats_lines},
            "WeatherData": weather_out,
            "TrackStatus": track_status,
            "RaceControlMessages": {"Messages": rc_out},
            "TeamRadio": {"Captures": radio_out},
            "LapCount": {"CurrentLap": current_lap, "TotalLaps": self.total_laps},
            "ExtrapolatedClock": {"Remaining": ""},
            "LapHistory": lap_history,
            "CarProgress": car_progress,
        }

        span = max(1.0, self.timeline_end - self.timeline_start)
        progress = max(0.0, min(1.0, (ts - self.timeline_start) / span))
        replay_meta = {
            "active": True,
            "playing": self.playing,
            "speed": self.speed,
            "currentLap": current_lap,
            "totalLaps": self.total_laps,
            "progress": round(progress, 4),
            "sessionKey": s_meta.get("session_key"),
            "sessionLabel": f"{s_meta.get('year', '')} {s_meta.get('country_name', '')} · {s_meta.get('session_name', '')}".strip(),
        }
        return raw, replay_meta

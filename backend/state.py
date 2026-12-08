from __future__ import annotations

import copy
import math
import re
import time
from datetime import datetime, timedelta, timezone
from backend.track_map_service import _build_fallback_pit_lane, point_at_progress
from typing import Any

IST_TZ = timezone(timedelta(hours=5, minutes=30))
RE_CLOCK_HMS = re.compile(r"(?<!\d)(\d{2}):(\d{2}):(\d{2})(?!\.\d)")


def parse_gmt_offset_minutes(offset_str: Any) -> int:
    if not offset_str or not isinstance(offset_str, str):
        return 0
    s = offset_str.strip()
    sign = -1 if s.startswith("-") else 1
    s = s.lstrip("+-")
    parts = s.split(":")
    try:
        h = int(parts[0]) if len(parts) >= 1 else 0
        m = int(parts[1]) if len(parts) >= 2 else 0
        return sign * (h * 60 + m)
    except ValueError:
        return 0


def utc_to_ist_hms(utc_str: str) -> str:
    if not utc_str:
        return ""
    try:
        s = utc_str.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        # Trim sub-microsecond 7-digit fractional seconds from F1 feeds
        s = re.sub(r"\.(\d{6})\d+", r".\1", s)
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(IST_TZ).strftime("%H:%M:%S")
    except Exception:
        return ""


def convert_track_times_to_ist(text: str, track_offset_mins: int) -> str:
    """Convert embedded circuit-local HH:MM:SS timestamps in FIA messages to IST."""
    delta_mins = 330 - track_offset_mins

    def _repl(m: re.Match[str]) -> str:
        hh, mm, ss = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if hh > 23 or mm > 59 or ss > 59:
            return m.group(0)
        total_mins = (hh * 60 + mm + delta_mins) % (24 * 60)
        nh, nm = divmod(total_mins, 60)
        return f"{nh:02d}:{nm:02d}:{ss:02d} IST"

    return RE_CLOCK_HMS.sub(_repl, text)

# Approximate pit lane time loss (seconds) per circuit short name / location
CIRCUIT_PIT_LOSS: dict[str, float] = {
    "yas marina": 21.5,
    "lusail": 24.5,
    "las vegas": 20.5,
    "interlagos": 20.0,
    "sao paulo": 20.0,
    "mexico": 22.0,
    "austin": 20.5,
    "cota": 20.5,
    "marina bay": 28.5,
    "singapore": 28.5,
    "baku": 20.5,
    "monza": 24.0,
    "zandvoort": 20.0,
    "spa": 22.5,
    "hungaroring": 20.5,
    "silverstone": 20.5,
    "spielberg": 20.5,
    "red bull ring": 20.5,
    "montreal": 19.0,
    "barcelona": 22.0,
    "monaco": 19.5,
    "imola": 27.0,
    "miami": 20.5,
    "jeddah": 20.0,
    "suzuka": 22.5,
    "shanghai": 22.5,
    "melbourne": 19.5,
    "albert park": 19.5,
    "sakhir": 22.5,
    "bahrain": 22.5,
    "madrid": 21.5,
}

RACE_POINTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1]
SPRINT_POINTS = [8, 7, 6, 5, 4, 3, 2, 1]

# Fallback 2026 grid metadata if DriverList hasn't arrived yet
TEAM_COLORS_FALLBACK: dict[str, str] = {
    "mercedes": "27F4D2",
    "ferrari": "E80020",
    "mclaren": "FF8000",
    "red bull": "3671C6",
    "racing bulls": "6692FF",
    "alpine": "0093CC",
    "haas": "B6BABD",
    "audi": "F50537",
    "williams": "64C4FF",
    "aston martin": "229971",
    "cadillac": "D4AF37",
    "kick sauber": "52E252",
}


def deep_merge(target: Any, patch: Any) -> Any:
    """Merge F1 SignalR delta dictionaries (including string-indexed list updates)."""
    if patch is None:
        return target
    if isinstance(target, list) and isinstance(patch, dict):
        result = list(target)
        for k, v in patch.items():
            if k.isdigit():
                idx = int(k)
                while len(result) <= idx:
                    result.append({})
                result[idx] = deep_merge(result[idx], v)
            elif k == "_kf":
                continue
        return result
    if isinstance(target, dict) and isinstance(patch, dict):
        result = dict(target)
        for k, v in patch.items():
            if k == "_kf":
                continue
            if k in result:
                result[k] = deep_merge(result[k], v)
            else:
                result[k] = copy.deepcopy(v)
        return result
    return copy.deepcopy(patch)


def parse_lap_seconds(val: Any) -> float | None:
    """Convert '1:27.335' or '27.335' to seconds."""
    if not val or not isinstance(val, str):
        return None
    s = val.strip()
    if not s or s in ("--", "-", "LAP", "PIT", "OUT"):
        return None
    try:
        if ":" in s:
            parts = s.split(":")
            if len(parts) == 2:
                return int(parts[0]) * 60.0 + float(parts[1])
            if len(parts) == 3:
                return int(parts[0]) * 3600.0 + int(parts[1]) * 60.0 + float(parts[2])
        return float(s)
    except ValueError:
        return None


def format_seconds_lap(sec: float | None) -> str:
    if sec is None or not math.isfinite(sec) or sec <= 0:
        return ""
    mins = int(sec // 60)
    rem = sec - mins * 60
    if mins > 0:
        return f"{mins}:{rem:06.3f}"
    return f"{rem:.3f}"


def parse_gap_seconds(val: Any) -> tuple[float | None, int]:
    """Return (gap_seconds, laps_down). Leader is (0.0, 0)."""
    if val is None:
        return None, 0
    if isinstance(val, (int, float)):
        return float(val), 0
    s = str(val).strip()
    if not s or s in ("--", "-"):
        return None, 0
    if s.lower() in ("leader", "interval"):
        return 0.0, 0
    m_lap = re.match(r"^\+?(\d+)\s*L(?:AP)?S?$", s, re.IGNORECASE)
    if m_lap:
        return None, int(m_lap.group(1))
    s_clean = s.lstrip("+").rstrip("sS")
    try:
        return float(s_clean), 0
    except ValueError:
        return None, 0


def lookup_pit_loss(session_info: dict[str, Any]) -> float:
    meeting = session_info.get("Meeting") or {}
    circuit = (meeting.get("Circuit") or {}).get("ShortName", "") or ""
    loc = meeting.get("Location", "") or ""
    name = meeting.get("Name", "") or ""
    hay = f"{circuit} {loc} {name}".lower()
    for key, loss in CIRCUIT_PIT_LOSS.items():
        if key in hay:
            return loss
    return 22.0


def _extract_list(container: Any, key: str) -> list[dict[str, Any]]:
    if not isinstance(container, dict):
        return []
    items = container.get(key)
    if isinstance(items, list):
        return [x for x in items if isinstance(x, dict)]
    if isinstance(items, dict):
        ordered = []
        for k in sorted(items.keys(), key=lambda x: int(x) if x.isdigit() else 999999):
            if isinstance(items[k], dict):
                ordered.append(items[k])
        return ordered
    return []


def _parse_race_control(
    messages: list[dict[str, Any]],
    track_offset_mins: int = 0,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Return (normalized_messages, track_limits_by_tla, concise_penalties)."""
    normalized: list[dict[str, Any]] = []
    track_limits: dict[str, dict[str, Any]] = {}
    penalties_by_key: dict[str, dict[str, Any]] = {}

    re_car_tla = re.compile(r"CAR\s+(\d+)\s+\(([A-Z]{3})\)")
    re_penalty = re.compile(
        r"(\d+\s+SECOND\s+TIME\s+PENALTY|DRIVE\s+THROUGH\s+PENALTY|STOP\s+AND\s+GO|TIME\s+PENALTY|GRID\s+PENALTY|REPRIMAND|DISQUALIFIED)",
        re.IGNORECASE,
    )

    for idx, raw in enumerate(messages):
        raw_text = str(raw.get("Message") or "").strip()
        if not raw_text:
            continue
        msg_text = convert_track_times_to_ist(raw_text, track_offset_mins)
        utc = str(raw.get("Utc") or "")
        ist_time = utc_to_ist_hms(utc)
        lap = raw.get("Lap")
        cat = str(raw.get("Category") or "Other")
        flag = str(raw.get("Flag") or "")
        scope = str(raw.get("Scope") or "")
        racing_num = str(raw.get("RacingNumber") or "")
        upper = raw_text.upper()

        m_car = re_car_tla.search(upper)
        tla = m_car.group(2) if m_car else ""
        if not racing_num and m_car:
            racing_num = m_car.group(1)

        kind = "info"
        if "DELETED" in upper and "TRACK LIMITS" in upper:
            kind = "track_limit"
            if tla:
                entry = track_limits.setdefault(tla, {"tla": tla, "racingNumber": racing_num, "count": 0, "bwFlag": False})
                entry["count"] += 1
        elif "BLACK AND WHITE" in upper:
            kind = "bw_flag"
            if tla and "TRACK LIMITS" in upper:
                entry = track_limits.setdefault(tla, {"tla": tla, "racingNumber": racing_num, "count": 0, "bwFlag": False})
                entry["bwFlag"] = True
        elif re_penalty.search(upper):
            kind = "penalty"
            m_pen = re_penalty.search(upper)
            pen_label = m_pen.group(1).title() if m_pen else "Penalty"
            served = "PENALTY SERVED" in upper
            reason = "Track Limits" if "TRACK LIMITS" in upper else ""
            # Group issued + served for the same car & penalty type
            pkey = f"{tla or racing_num}:{pen_label}:{reason}"
            existing = penalties_by_key.get(pkey)
            if existing:
                existing["served"] = existing["served"] or served
                existing["istTime"] = ist_time or existing["istTime"]
                existing["lap"] = lap or existing["lap"]
            else:
                penalties_by_key[pkey] = {
                    "id": f"pen-{idx}",
                    "utc": utc,
                    "istTime": ist_time,
                    "lap": lap,
                    "tla": tla,
                    "racingNumber": racing_num,
                    "label": pen_label,
                    "reason": reason,
                    "served": served,
                    "message": msg_text,
                }
        elif (
            flag
            or cat in ("Flag", "SafetyCar")
            or "SAFETY CAR" in upper
            or "VSC" in upper.split()
            or "RED FLAG" in upper
            or "YELLOW" in upper
            or "GREEN" in upper
            or "BLUE FLAG" in upper
            or "BLACK AND ORANGE" in upper
            or "BLACK FLAG" in upper
            or "CHEQUERED" in upper
        ):
            kind = "flag"
        elif "INVESTIGATION" in upper or "NOTED" in upper:
            kind = "stewards"

        normalized.append({
            "id": idx,
            "utc": utc,
            "istTime": ist_time,
            "lap": lap,
            "category": cat,
            "flag": flag,
            "scope": scope,
            "racingNumber": racing_num,
            "tla": tla,
            "kind": kind,
            "message": msg_text,
        })

    return normalized, track_limits, list(penalties_by_key.values())


class F1StateStore:
    """Thread-safe / async-friendly state aggregator (always real-time 0s delay)."""

    def __init__(self) -> None:
        self.raw: dict[str, Any] = {}
        self.mode: str = "live"  # "live" | "replay"
        self.connection_status: str = "connecting"
        self.last_update_ts: float = 0.0
        self.pit_loss_override: float | None = None
        self.replay_meta: dict[str, Any] = {
            "active": False,
            "playing": False,
            "speed": 2.0,
            "currentLap": 0,
            "totalLaps": 0,
            "progress": 0.0,
            "sessionKey": None,
            "sessionLabel": "",
        }
        self._standings_base: dict[str, Any] = {"drivers": [], "constructors": [], "round": 0, "season": ""}
        self._standings_fetched_at: float = 0.0
        self._latest_snapshot: dict[str, Any] | None = None
        self._track_geometry: dict[str, Any] | None = None
        self._transcript_lookup: Any = None
        self._live_lap_history: dict[str, dict[int, float]] = {}
        self._live_lap_meta: dict[str, dict[int, dict[str, Any]]] = {}
        self._backfill_laps: dict[str, dict[int, float]] = {}
        self._backfill_meta: dict[str, dict[int, dict[str, Any]]] = {}
        self._session_sig: str = ""
        self._live_leader_t: float = 0.0
        self._live_leader_ts: float = 0.0

    def set_standings_base(self, base: dict[str, Any]) -> None:
        self._standings_base = base
        self._standings_fetched_at = time.time()
        self.rebuild_snapshot()

    def apply_initial(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.raw = copy.deepcopy(payload)
        sk = str((payload.get("SessionInfo") or {}).get("Key") or "")
        if sk and sk != self._session_sig:
            self._session_sig = sk
            self._live_lap_history.clear()
            self._live_lap_meta.clear()
            self._backfill_laps.clear()
            self._backfill_meta.clear()
        self.last_update_ts = time.time()
        return self.rebuild_snapshot()

    def apply_delta(self, topic: str, data: Any) -> dict[str, Any]:
        if topic in self.raw:
            self.raw[topic] = deep_merge(self.raw[topic], data)
        else:
            self.raw[topic] = copy.deepcopy(data)
        if topic == "TimingData" and isinstance(data, dict):
            delta_lines = data.get("Lines") or {}
            lines = (self.raw.get("TimingData") or {}).get("Lines") or {}
            app_lines = (self.raw.get("TimingAppData") or {}).get("Lines") or {}
            for num, delta_td in delta_lines.items():
                if not isinstance(delta_td, dict) or num == "_kf":
                    continue
                td = lines.get(num) or {}
                l_num = td.get("NumberOfLaps")
                if not (isinstance(l_num, int) and l_num > 0):
                    continue
                drv_meta = self._live_lap_meta.setdefault(str(num), {})
                in_pit_now = bool(td.get("InPit") or td.get("PitOut"))
                if in_pit_now and l_num in drv_meta:
                    drv_meta[l_num]["pit"] = True

                lap_updated = ("NumberOfLaps" in delta_td) or ("LastLapTime" in delta_td)
                if not lap_updated and l_num in drv_meta:
                    continue

                l_val = (td.get("LastLapTime") or {}).get("Value")
                l_sec = parse_lap_seconds(l_val)
                if l_sec is not None:
                    self._live_lap_history.setdefault(str(num), {})[l_num] = round(l_sec, 3)

                pos_raw = td.get("Position")
                pos_int = int(pos_raw) if str(pos_raw or "").isdigit() else None
                gap_sec, _ = parse_gap_seconds(td.get("GapToLeader"))
                if pos_int == 1:
                    gap_sec = 0.0
                iv_obj = td.get("IntervalToPositionAhead")
                iv_raw = iv_obj.get("Value") if isinstance(iv_obj, dict) else iv_obj
                int_sec, _ = parse_gap_seconds(iv_raw)
                secs = td.get("Sectors") if isinstance(td.get("Sectors"), list) else []
                s_vals = [parse_lap_seconds((secs[i] or {}).get("Value")) if i < len(secs) and isinstance(secs[i], dict) else None for i in range(3)]
                stints_raw = (app_lines.get(num) or {}).get("Stints")
                comp = ""
                if isinstance(stints_raw, list) and stints_raw:
                    comp = str((stints_raw[-1] or {}).get("Compound") or "").upper()
                elif isinstance(stints_raw, dict) and stints_raw:
                    last_k = max(stints_raw.keys(), key=lambda x: int(x) if str(x).isdigit() else -1)
                    comp = str((stints_raw[last_k] or {}).get("Compound") or "").upper()
                st_sp = ((td.get("Speeds") or {}).get("ST") or {}).get("Value")
                st_sp_int = int(st_sp) if str(st_sp or "").isdigit() else None
                prev_pit = bool((drv_meta.get(l_num) or {}).get("pit"))
                drv_meta[l_num] = {
                    "pos": pos_int,
                    "gapSec": round(gap_sec, 3) if gap_sec is not None else None,
                    "intervalSec": round(int_sec, 3) if int_sec is not None else None,
                    "s1": round(s_vals[0], 3) if s_vals[0] is not None else None,
                    "s2": round(s_vals[1], 3) if s_vals[1] is not None else None,
                    "s3": round(s_vals[2], 3) if s_vals[2] is not None else None,
                    "compound": comp,
                    "pit": prev_pit or in_pit_now,
                    "stSpeed": st_sp_int,
                }
        self.last_update_ts = time.time()
        return self.rebuild_snapshot()

    def set_backfill_laps(
        self,
        laps_by_num: dict[str, dict[int, float]],
        meta_by_num: dict[str, dict[int, dict[str, Any]]] | None = None,
    ) -> None:
        self._backfill_laps = laps_by_num
        if meta_by_num is not None:
            self._backfill_meta = meta_by_num
        self.rebuild_snapshot()

    def set_track_geometry(self, geom: dict[str, Any] | None) -> None:
        self._track_geometry = geom
        self.rebuild_snapshot()

    def set_transcript_lookup(self, fn: Any) -> None:
        self._transcript_lookup = fn

    def set_replay_snapshot(self, raw_state: dict[str, Any], replay_meta: dict[str, Any]) -> dict[str, Any]:
        self.raw = raw_state
        self.replay_meta = replay_meta
        self.last_update_ts = time.time()
        return self.rebuild_snapshot()

    def get_snapshot(self) -> dict[str, Any]:
        return self._latest_snapshot or self.rebuild_snapshot()

    def rebuild_snapshot(self) -> dict[str, Any]:
        session_info = self.raw.get("SessionInfo") or {}
        meeting = session_info.get("Meeting") or {}
        country = meeting.get("Country") or {}
        circuit = meeting.get("Circuit") or {}
        weather = self.raw.get("WeatherData") or {}
        track_status = self.raw.get("TrackStatus") or {}
        lap_count = self.raw.get("LapCount") or {}
        ext_clock = self.raw.get("ExtrapolatedClock") or {}

        driver_list = self.raw.get("DriverList") or {}
        timing_lines = (self.raw.get("TimingData") or {}).get("Lines") or {}
        app_lines = (self.raw.get("TimingAppData") or {}).get("Lines") or {}
        stats_lines = (self.raw.get("TimingStats") or {}).get("Lines") or {}

        pit_loss = self.pit_loss_override if self.pit_loss_override is not None else lookup_pit_loss(session_info)

        # Find overall fastest lap & sectors across all drivers (+ holder TLA)
        overall_best_lap: float | None = None
        overall_best_sectors: list[float | None] = [None, None, None]
        overall_best_sector_holders: list[str] = ["", "", ""]

        # Pre-scan stats & timing
        all_nums = set(driver_list.keys()) | set(timing_lines.keys())
        all_nums.discard("_kf")

        for num in all_nums:
            td = timing_lines.get(num) or {}
            st = stats_lines.get(num) or {}
            drv = driver_list.get(num) or {}
            tla = drv.get("Tla") or str(num)
            bl_str = (td.get("BestLapTime") or {}).get("Value") or (st.get("PersonalBestLapTime") or {}).get("Value")
            bl_sec = parse_lap_seconds(bl_str)
            if bl_sec is not None and (overall_best_lap is None or bl_sec < overall_best_lap):
                overall_best_lap = bl_sec

            best_secs = st.get("BestSectors")
            if isinstance(best_secs, list):
                for i in range(min(3, len(best_secs))):
                    sec_v = parse_lap_seconds((best_secs[i] or {}).get("Value"))
                    if sec_v is not None and (overall_best_sectors[i] is None or sec_v < overall_best_sectors[i]):
                        overall_best_sectors[i] = sec_v
                        overall_best_sector_holders[i] = tla

        track_offset_mins = parse_gmt_offset_minutes(session_info.get("GmtOffset"))
        rc_raw = _extract_list(self.raw.get("RaceControlMessages"), "Messages")
        rc_messages, track_limits_map, penalties = _parse_race_control(rc_raw, track_offset_mins)

        # Radio clips (with optional offline Whisper transcripts + IST timestamp)
        radios_raw = _extract_list(self.raw.get("TeamRadio"), "Captures")
        static_path = str(session_info.get("Path") or "")
        radios: list[dict[str, Any]] = []
        for idx, cap in enumerate(reversed(radios_raw[-40:])):
            num = str(cap.get("RacingNumber") or "")
            drv = driver_list.get(num) or {}
            rel_path = str(cap.get("Path") or "")
            audio_url = cap.get("Url") or (f"https://livetiming.formula1.com/static/{static_path}{rel_path}" if static_path and rel_path else "")
            transcript = self._transcript_lookup(audio_url) if (self._transcript_lookup and audio_url) else None
            utc_str = str(cap.get("Utc") or "")
            radios.append({
                "id": f"rad-{idx}-{num}-{utc_str}",
                "utc": utc_str,
                "istTime": utc_to_ist_hms(utc_str),
                "racingNumber": num,
                "tla": drv.get("Tla") or num,
                "teamName": drv.get("TeamName") or "",
                "teamColour": drv.get("TeamColour") or "94A3B8",
                "audioUrl": audio_url,
                "transcript": transcript,
            })

        # Build driver rows
        drivers_out: list[dict[str, Any]] = []
        for num in all_nums:
            drv = driver_list.get(num) or {}
            if not isinstance(drv, dict):
                continue
            td = timing_lines.get(num) or {}
            app = app_lines.get(num) or {}
            st = stats_lines.get(num) or {}

            pos_raw = td.get("Position") or drv.get("Line") or 99
            try:
                pos = int(pos_raw)
            except (TypeError, ValueError):
                pos = 99

            grid_raw = app.get("GridPos")
            try:
                grid_pos = int(grid_raw) if grid_raw not in (None, "") else None
            except (TypeError, ValueError):
                grid_pos = None
            pos_delta = (grid_pos - pos) if (grid_pos is not None and pos < 99) else 0

            tla = drv.get("Tla") or str(num)
            team_name = drv.get("TeamName") or ""
            team_color = drv.get("TeamColour") or ""
            if not team_color:
                tl = team_name.lower()
                for k, c in TEAM_COLORS_FALLBACK.items():
                    if k in tl:
                        team_color = c
                        break
                if not team_color:
                    team_color = "94A3B8"

            gap_str = td.get("GapToLeader") or ("Leader" if pos == 1 else "")
            gap_sec, gap_laps = parse_gap_seconds(gap_str)
            int_obj = td.get("IntervalToPositionAhead") or {}
            int_str = int_obj.get("Value") if isinstance(int_obj, dict) else str(int_obj or "")
            if pos == 1 and not int_str:
                int_str = "Interval"
            int_sec, _ = parse_gap_seconds(int_str)
            catching = bool(int_obj.get("Catching")) if isinstance(int_obj, dict) else False

            # Stints & tyres
            stints_raw = app.get("Stints")
            stints: list[dict[str, Any]] = []
            if isinstance(stints_raw, list):
                for s_item in stints_raw:
                    if isinstance(s_item, dict):
                        stints.append({
                            "compound": str(s_item.get("Compound") or "UNKNOWN").upper(),
                            "new": str(s_item.get("New", "true")).lower() == "true",
                            "totalLaps": int(s_item.get("TotalLaps") or 0),
                            "startLaps": int(s_item.get("StartLaps") or 0),
                        })
            elif isinstance(stints_raw, dict):
                for k in sorted(stints_raw.keys(), key=lambda x: int(x) if x.isdigit() else 99):
                    s_item = stints_raw[k]
                    if isinstance(s_item, dict):
                        stints.append({
                            "compound": str(s_item.get("Compound") or "UNKNOWN").upper(),
                            "new": str(s_item.get("New", "true")).lower() == "true",
                            "totalLaps": int(s_item.get("TotalLaps") or 0),
                            "startLaps": int(s_item.get("StartLaps") or 0),
                        })

            curr_stint = stints[-1] if stints else {"compound": "UNKNOWN", "new": True, "totalLaps": 0, "startLaps": 0}
            num_pits = td.get("NumberOfPitStops")
            if num_pits is None:
                num_pits = max(0, len(stints) - 1) if stints else 0

            # Laps & sectors
            last_lap_obj = td.get("LastLapTime") or {}
            last_lap_val = last_lap_obj.get("Value") or ""
            last_lap_sec = parse_lap_seconds(last_lap_val)
            last_lap_pb = bool(last_lap_obj.get("PersonalFastest"))
            last_lap_oa = bool(last_lap_obj.get("OverallFastest"))

            best_lap_obj = td.get("BestLapTime") or {}
            best_lap_val = best_lap_obj.get("Value") or (st.get("PersonalBestLapTime") or {}).get("Value") or ""
            best_lap_sec = parse_lap_seconds(best_lap_val)
            best_lap_oa = (best_lap_sec is not None and overall_best_lap is not None and abs(best_lap_sec - overall_best_lap) < 0.0005)

            # Last sectors & mini-sectors
            raw_sectors = td.get("Sectors")
            sectors_list = raw_sectors if isinstance(raw_sectors, list) else []
            last_sectors = []
            for idx_s in range(3):
                sec_d = sectors_list[idx_s] if idx_s < len(sectors_list) and isinstance(sectors_list[idx_s], dict) else {}
                val = sec_d.get("Value") or sec_d.get("PreviousValue") or ""
                segs_raw = sec_d.get("Segments")
                segs = []
                if isinstance(segs_raw, list):
                    for sg in segs_raw:
                        st_code = sg.get("Status", 0) if isinstance(sg, dict) else 0
                        # F1 segment codes: 2051 = purple, 2049 = green, 2048 = yellow, 2064 = pit
                        if st_code == 2051:
                            segs.append("purple")
                        elif st_code == 2049:
                            segs.append("green")
                        elif st_code == 2064:
                            segs.append("pit")
                        elif st_code > 0:
                            segs.append("yellow")
                        else:
                            segs.append("none")
                last_sectors.append({
                    "value": val,
                    "overallFastest": bool(sec_d.get("OverallFastest")),
                    "personalFastest": bool(sec_d.get("PersonalFastest")),
                    "segments": segs,
                })

            # Best sectors
            raw_best_secs = st.get("BestSectors")
            best_secs_list = raw_best_secs if isinstance(raw_best_secs, list) else []
            best_sectors = []
            pot_sum = 0.0
            pot_ok = True
            for idx_s in range(3):
                bs = best_secs_list[idx_s] if idx_s < len(best_secs_list) and isinstance(best_secs_list[idx_s], dict) else {}
                val = bs.get("Value") or ""
                v_sec = parse_lap_seconds(val)
                if v_sec is None:
                    pot_ok = False
                else:
                    pot_sum += v_sec
                oa = (v_sec is not None and overall_best_sectors[idx_s] is not None and abs(v_sec - overall_best_sectors[idx_s]) < 0.0005)
                best_sectors.append({
                    "value": val,
                    "overallFastest": oa,
                    "position": bs.get("Position"),
                })

            pot_lap_str = format_seconds_lap(pot_sum) if pot_ok else ""
            pot_diff_str = ""
            if pot_ok and best_lap_sec is not None:
                diff = best_lap_sec - pot_sum
                pot_diff_str = f"-{diff:.3f}" if diff > 0.0005 else "0.000"

            # Speeds
            speeds = td.get("Speeds") or {}
            best_speeds = st.get("BestSpeeds") or {}
            top_speed = (speeds.get("ST") or {}).get("Value") or (best_speeds.get("ST") or {}).get("Value") or ""
            best_speed_st = (best_speeds.get("ST") or {}).get("Value") or ""
            best_speed_fl = (best_speeds.get("FL") or {}).get("Value") or ""

            tl_entry = track_limits_map.get(tla) or {}

            drivers_out.append({
                "racingNumber": str(num),
                "position": pos,
                "gridPos": grid_pos,
                "posDelta": pos_delta,
                "tla": tla,
                "fullName": drv.get("FullName") or tla,
                "firstName": drv.get("FirstName") or "",
                "lastName": drv.get("LastName") or tla,
                "teamName": team_name,
                "teamColour": team_color,
                "headshotUrl": drv.get("HeadshotUrl") or "",
                "inPit": bool(td.get("InPit")),
                "pitOut": bool(td.get("PitOut")),
                "retired": bool(td.get("Retired")),
                "stopped": bool(td.get("Stopped")),
                "numberOfLaps": int(td.get("NumberOfLaps") or 0),
                "numberOfPits": int(num_pits),
                "gap": gap_str,
                "gapSec": gap_sec,
                "gapLaps": gap_laps,
                "interval": int_str,
                "intervalSec": int_sec,
                "catching": catching,
                "tyre": curr_stint,
                "stints": stints,
                "lastLap": last_lap_val,
                "lastLapSec": last_lap_sec,
                "lastLapPB": last_lap_pb,
                "lastLapOA": last_lap_oa,
                "bestLap": best_lap_val,
                "bestLapSec": best_lap_sec,
                "bestLapOA": best_lap_oa,
                "lastSectors": last_sectors,
                "bestSectors": best_sectors,
                "potentialLap": pot_lap_str,
                "potentialDiff": pot_diff_str,
                "topSpeed": str(top_speed),
                "bestSpeedST": str(best_speed_st),
                "bestSpeedFL": str(best_speed_fl),
                "trackLimits": tl_entry.get("count", 0),
                "bwFlag": bool(tl_entry.get("bwFlag", False)),
                "ifPitPos": None,
                "ifPitGap": "",
                "predictedPos": pos,
            })

        drivers_out.sort(key=lambda d: (d["position"], int(d["racingNumber"]) if d["racingNumber"].isdigit() else 999))

        # Compute IF PIT rejoin position & Predicted Finish across sorted running drivers
        running = [d for d in drivers_out if not d["retired"] and d["position"] < 99]
        for d in running:
            if d["gapLaps"] > 0 or d["gapSec"] is None:
                d["ifPitPos"] = f"P{d['position']}"
                d["ifPitGap"] = f"{d['gapLaps']}L" if d["gapLaps"] > 0 else ""
                continue
            projected_gap = d["gapSec"] + pit_loss
            rejoin_pos = 1
            ahead_margin: float | None = None
            for other in running:
                if other["racingNumber"] == d["racingNumber"]:
                    continue
                if other["gapLaps"] > 0:
                    continue
                og = other["gapSec"]
                if og is not None and og < projected_gap:
                    rejoin_pos += 1
                    ahead_margin = projected_gap - og
            d["ifPitPos"] = f"P{rejoin_pos}"
            if ahead_margin is not None and rejoin_pos > 1:
                d["ifPitGap"] = f"+{ahead_margin:.1f}s"
            else:
                d["ifPitGap"] = "Leader" if rejoin_pos == 1 else ""

            # Simple pace-aware predicted finish: check catching rate / tyre age
            pred = d["position"]
            if d["intervalSec"] is not None and d["intervalSec"] < 0.8 and d["catching"]:
                pred = max(1, d["position"] - 1)
            d["predictedPos"] = pred

        # Closest battles (< 1.2s interval)
        battles = []
        for idx_r in range(1, len(running)):
            chaser = running[idx_r]
            target = running[idx_r - 1]
            if chaser["intervalSec"] is not None and chaser["intervalSec"] <= 1.25 and chaser["gapLaps"] == target["gapLaps"]:
                battles.append({
                    "pos": chaser["position"],
                    "chaser": chaser["tla"],
                    "chaserColor": chaser["teamColour"],
                    "target": target["tla"],
                    "targetColor": target["teamColour"],
                    "gap": chaser["intervalSec"],
                    "drs": chaser["intervalSec"] < 1.0,
                    "catching": chaser["catching"],
                })
        battles.sort(key=lambda b: b["gap"])

        # Live Championship Standings Overlay
        standings = self._compute_live_standings(session_info, drivers_out)

        # Track Map + Car Coordinates
        track_map = self._build_track_map(drivers_out, running, overall_best_lap)

        # Merge lap history (replay raw > live SignalR > OpenF1 backfill)
        raw_lap_hist = self.raw.get("LapHistory") or {}
        lap_history_out: dict[str, list[dict[str, Any]]] = {}
        for d in drivers_out:
            num = d["racingNumber"]
            if self.mode == "replay" and num in raw_lap_hist:
                lap_history_out[num] = raw_lap_hist[num]
            else:
                merged: dict[int, float] = {}
                merged.update(self._backfill_laps.get(num) or {})
                merged.update(self._live_lap_history.get(num) or {})
                if d["numberOfLaps"] > 0 and d["lastLapSec"] is not None:
                    merged.setdefault(d["numberOfLaps"], round(d["lastLapSec"], 3))
                if merged:
                    meta_map: dict[int, dict[str, Any]] = {}
                    meta_map.update(self._backfill_meta.get(num) or {})
                    meta_map.update(self._live_lap_meta.get(num) or {})
                    entries: list[dict[str, Any]] = []
                    for k in sorted(merged.keys()):
                        entry: dict[str, Any] = {"lap": k, "t": merged[k]}
                        m = meta_map.get(k)
                        if m:
                            for mk, mv in m.items():
                                if mv is not None and mv != "":
                                    entry[mk] = mv
                        entries.append(entry)
                    lap_history_out[num] = entries

        snapshot: dict[str, Any] = {
            "mode": self.mode,
            "connectionStatus": self.connection_status,
            "lastUpdateTs": self.last_update_ts,
            "pitLoss": pit_loss,
            "session": {
                "name": meeting.get("Name") or "Formula 1 Grand Prix",
                "officialName": meeting.get("OfficialName") or "",
                "location": meeting.get("Location") or "",
                "countryCode": country.get("Code") or "",
                "circuit": circuit.get("ShortName") or "",
                "circuitKey": circuit.get("Key"),
                "meetingNumber": meeting.get("Number") or 0,
                "sessionKey": session_info.get("Key"),
                "sessionType": session_info.get("Type") or "Race",
                "sessionName": session_info.get("Name") or session_info.get("Type") or "Race",
                "sessionStatus": session_info.get("SessionStatus") or "",
                "currentLap": lap_count.get("CurrentLap") or 0,
                "totalLaps": lap_count.get("TotalLaps") or 0,
                "remainingTime": ext_clock.get("Remaining") or "",
            },
            "weather": {
                "trackTemp": weather.get("TrackTemp") or "",
                "airTemp": weather.get("AirTemp") or "",
                "humidity": weather.get("Humidity") or "",
                "windSpeed": weather.get("WindSpeed") or "",
                "windDir": weather.get("WindDirection") or "",
                "rainfall": weather.get("Rainfall") or "0",
            },
            "trackStatus": {
                "status": str(track_status.get("Status") or "1"),
                "message": str(track_status.get("Message") or "AllClear"),
            },
            "overallBestLap": format_seconds_lap(overall_best_lap),
            "overallBestSectors": [format_seconds_lap(x) for x in overall_best_sectors],
            "overallBestSectorHolders": overall_best_sector_holders,
            "drivers": drivers_out,
            "battles": battles[:8],
            "trackLimits": sorted(track_limits_map.values(), key=lambda x: (-x["count"], x["tla"])),
            "penalties": list(reversed(penalties[-15:])),
            "raceControl": list(reversed(rc_messages[-120:])),
            "teamRadio": radios,
            "standings": standings,
            "trackMap": track_map,
            "lapHistory": lap_history_out,
            "replay": self.replay_meta,
        }

        self._latest_snapshot = snapshot
        return snapshot

    def _build_track_map(
        self,
        drivers_out: list[dict[str, Any]],
        running: list[dict[str, Any]],
        overall_best_lap: float | None,
    ) -> dict[str, Any]:
        geom = self._track_geometry
        if not geom or not geom.get("points"):
            return {"available": False, "source": "none", "points": [], "cars": []}

        raw_gps = self.raw.get("CarPositions") or {}
        cars: list[dict[str, Any]] = []

        if raw_gps and geom.get("scale"):
            min_x = geom["minX"]
            min_y = geom["minY"]
            mx = geom.get("mx", 0.0)
            my = geom.get("my", 0.0)
            rot_rad = geom.get("rotRad", 0.0)
            cos_r, sin_r = math.cos(rot_rad), math.sin(rot_rad)
            scale = geom["scale"]
            ox = geom["ox"]
            oy = geom["oy"]
            h = geom["h"]
            for d in running:
                pos_xy = raw_gps.get(d["racingNumber"])
                if not pos_xy:
                    continue
                rx = (float(pos_xy["x"]) - mx) * cos_r - (float(pos_xy["y"]) - my) * sin_r
                ry = (float(pos_xy["x"]) - mx) * sin_r + (float(pos_xy["y"]) - my) * cos_r
                nx = round(ox + (rx - min_x) * scale, 1)
                ny = round(h - (oy + (ry - min_y) * scale), 1)
                cars.append({
                    "racingNumber": d["racingNumber"],
                    "tla": d["tla"],
                    "position": d["position"],
                    "teamColour": d["teamColour"],
                    "inPit": d["inPit"],
                    "x": nx,
                    "y": ny,
                })
            t_vals = geom.get("t") or []
            sector_splits = geom.get("sectorSplits") or [0.333, 0.667]
            pit_lane = geom.get("pitLane") or (_build_fallback_pit_lane(geom["points"], t_vals) if t_vals else None)
            return {
                "available": True,
                "source": "gps",
                "viewBox": geom.get("viewBox", "0 0 1000 540"),
                "points": geom["points"],
                "t": t_vals,
                "sfLine": geom.get("sfLine"),
                "sectorSplits": sector_splits,
                "pitLane": pit_lane,
                "corners": geom.get("corners", []),
                "cars": cars,
            }

        # Direct per-car forward lap progress (used in Replay mode from active lap + sector times)
        raw_progress = self.raw.get("CarProgress") or {}
        sector_splits = geom.get("sectorSplits") or [0.333, 0.667]
        s1_t = float(sector_splits[0]) if len(sector_splits) >= 2 else 0.333
        s2_t = float(sector_splits[1]) if len(sector_splits) >= 2 else 0.667
        t_vals = geom.get("t") or []
        pit_lane = geom.get("pitLane") or (_build_fallback_pit_lane(geom["points"], t_vals) if t_vals else None)

        if raw_progress:
            for d in running:
                prog = raw_progress.get(d["racingNumber"])
                if not prog:
                    continue
                if "sec" in prog:
                    sec = int(prog["sec"])
                    frac = max(0.0, min(1.0, float(prog["frac"])))
                    if sec == 0:
                        t = frac * s1_t
                    elif sec == 1:
                        t = s1_t + frac * (s2_t - s1_t)
                    else:
                        t = s2_t + frac * (1.0 - s2_t)
                else:
                    t = float(prog.get("t") or 0.0) % 1.0
                x, y = point_at_progress(geom, t)
                cars.append({
                    "racingNumber": d["racingNumber"],
                    "tla": d["tla"],
                    "position": d["position"],
                    "teamColour": d["teamColour"],
                    "inPit": d["inPit"],
                    "x": x,
                    "y": y,
                })
            return {
                "available": True,
                "source": "replay",
                "viewBox": geom.get("viewBox", "0 0 1000 540"),
                "points": geom["points"],
                "t": t_vals,
                "sfLine": geom.get("sfLine"),
                "sectorSplits": sector_splits,
                "pitLane": pit_lane,
                "corners": geom.get("corners", []),
                "cars": cars,
            }

        # Estimate track progress around the circuit using live mini-sectors + smooth clock advance + GapToLeader
        avg_lap = overall_best_lap or 90.0
        now_wall = time.time()
        leader_t = self._live_leader_t
        if running:
            ldr = running[0]
            secs = ldr.get("lastSectors") or []
            active_idx = -1
            active_frac = 0.0
            for idx_s, s in enumerate(secs):
                segs = s.get("segments") or []
                lit = sum(1 for sg in segs if sg != "none")
                if segs and 0 < lit < len(segs):
                    active_idx = idx_s
                    active_frac = lit / len(segs)
                    break
            bounds = [0.0, s1_t, s2_t, 1.0]
            if active_idx >= 0:
                seg_t = bounds[active_idx] + active_frac * (bounds[active_idx + 1] - bounds[active_idx])
                leader_t = seg_t
            elif self._live_leader_ts > 0 and self.connection_status == "connected":
                dt = max(0.0, min(5.0, now_wall - self._live_leader_ts))
                leader_t = (self._live_leader_t + dt / max(60.0, avg_lap)) % 1.0
            self._live_leader_t = leader_t
            self._live_leader_ts = now_wall

        for d in running:
            gap_s = d.get("gapSec")
            if gap_s is None:
                t = (leader_t - 0.04 * d["position"]) % 1.0
            else:
                t = (leader_t - (gap_s / max(60.0, avg_lap))) % 1.0
            x, y = point_at_progress(geom, t)
            cars.append({
                "racingNumber": d["racingNumber"],
                "tla": d["tla"],
                "position": d["position"],
                "teamColour": d["teamColour"],
                "inPit": d["inPit"],
                "x": x,
                "y": y,
            })

        return {
            "available": True,
            "source": "estimated",
            "viewBox": geom.get("viewBox", "0 0 1000 540"),
            "points": geom["points"],
            "t": t_vals,
            "sfLine": geom.get("sfLine"),
            "sectorSplits": sector_splits,
            "pitLane": pit_lane,
            "corners": geom.get("corners", []),
            "cars": cars,
        }

    def _compute_live_standings(self, session_info: dict[str, Any], drivers_out: list[dict[str, Any]]) -> dict[str, Any]:
        base_drivers = self._standings_base.get("drivers") or []
        base_constructors = self._standings_base.get("constructors") or []
        base_round = int(self._standings_base.get("round") or 0)
        meeting_num = int((session_info.get("Meeting") or {}).get("Number") or 0)
        sess_type = str(session_info.get("Type") or "").lower()
        sess_name = str(session_info.get("Name") or "").lower()
        sess_status = str(session_info.get("SessionStatus") or "").lower()

        # Only apply live points projection if this is a Race/Sprint AND Jolpica hasn't already scored this round
        is_sprint = "sprint" in sess_name and "qualifying" not in sess_name and "shootout" not in sess_name
        is_race = sess_type == "race" and not is_sprint
        already_scored = (sess_status in ("finalised", "ends") and meeting_num > 0 and base_round >= meeting_num)

        live_pts_by_tla: dict[str, int] = {}
        live_pts_by_team: dict[str, int] = {}
        if (is_race or is_sprint) and not already_scored and self.mode == "live":
            pts_table = SPRINT_POINTS if is_sprint else RACE_POINTS
            for d in drivers_out:
                p = d["position"]
                if not d["retired"] and 1 <= p <= len(pts_table):
                    pts = pts_table[p - 1]
                    live_pts_by_tla[d["tla"]] = pts
                    t_key = d["teamName"].lower()
                    live_pts_by_team[t_key] = live_pts_by_team.get(t_key, 0) + pts

        # Map team color from current driver list with canonical key aliases
        def _canon_team(name: str) -> str:
            nl = (name or "").lower().strip()
            if "racing bulls" in nl or nl.startswith("rb ") or nl == "rb":
                return "racing bulls"
            if "red bull" in nl:
                return "red bull"
            if "ferrari" in nl:
                return "ferrari"
            if "mercedes" in nl:
                return "mercedes"
            if "mclaren" in nl:
                return "mclaren"
            if "alpine" in nl:
                return "alpine"
            if "haas" in nl:
                return "haas"
            if "aston" in nl:
                return "aston martin"
            if "williams" in nl:
                return "williams"
            if "audi" in nl or "sauber" in nl:
                return "audi"
            if "cadillac" in nl:
                return "cadillac"
            return nl

        tla_color = {d["tla"]: d["teamColour"] for d in drivers_out}
        tla_team = {d["tla"]: d["teamName"] for d in drivers_out if d["teamName"]}
        team_color_map = {_canon_team(d["teamName"]): d["teamColour"] for d in drivers_out if d["teamName"]}

        if (is_race or is_sprint) and not already_scored and self.mode == "live":
            live_pts_by_team = {_canon_team(k): v for k, v in live_pts_by_team.items()}

        drv_rows = []
        for idx, bd in enumerate(base_drivers):
            tla = bd.get("tla") or ""
            team = tla_team.get(tla) or bd.get("team") or ""
            base_p = int(bd.get("points") or 0)
            delta = live_pts_by_tla.get(tla, 0)
            drv_rows.append({
                "basePos": int(bd.get("position") or (idx + 1)),
                "tla": tla,
                "name": bd.get("name") or tla,
                "team": team,
                "teamColour": tla_color.get(tla) or team_color_map.get(_canon_team(team)) or bd.get("teamColour") or "94A3B8",
                "points": base_p + delta,
                "deltaPoints": delta,
            })
        drv_rows.sort(key=lambda x: (-x["points"], x["basePos"]))
        for i, r in enumerate(drv_rows):
            r["position"] = i + 1
            r["posDelta"] = r["basePos"] - (i + 1)

        con_rows = []
        for idx, bc in enumerate(base_constructors):
            name = bc.get("name") or ""
            ck = _canon_team(name)
            base_p = int(bc.get("points") or 0)
            delta = live_pts_by_team.get(ck, 0)
            color = team_color_map.get(ck) or TEAM_COLORS_FALLBACK.get(ck, "94A3B8")
            con_rows.append({
                "basePos": int(bc.get("position") or (idx + 1)),
                "name": name,
                "teamColour": color,
                "points": base_p + delta,
                "deltaPoints": delta,
            })
        con_rows.sort(key=lambda x: (-x["points"], x["basePos"]))
        for i, r in enumerate(con_rows):
            r["position"] = i + 1
            r["posDelta"] = r["basePos"] - (i + 1)

        return {
            "season": self._standings_base.get("season") or "",
            "round": base_round,
            "liveOverlay": bool(live_pts_by_tla),
            "drivers": drv_rows,
            "constructors": con_rows,
        }

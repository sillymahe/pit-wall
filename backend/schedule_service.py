from __future__ import annotations

import json
import logging
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests

logger = logging.getLogger("apex.schedule")

JOLPICA_SCHEDULE_URL = "https://api.jolpi.ca/ergast/f1/{year}.json"
OPENF1_MEETINGS_URL = "https://api.openf1.org/v1/meetings?year={year}"

# Fallback UTC offsets (hours) for track local time when OpenF1 meeting metadata isn't available yet
CIRCUIT_UTC_OFFSET: dict[str, float] = {
    "albert_park": 11.0,
    "shanghai": 8.0,
    "suzuka": 9.0,
    "bahrain": 3.0,
    "jeddah": 3.0,
    "miami": -4.0,
    "imola": 2.0,
    "monaco": 2.0,
    "catalunya": 2.0,
    "madring": 2.0,
    "madrid": 2.0,
    "villeneuve": -4.0,
    "red_bull_ring": 2.0,
    "silverstone": 1.0,
    "spa": 2.0,
    "hungaroring": 2.0,
    "zandvoort": 2.0,
    "monza": 2.0,
    "baku": 4.0,
    "marina_bay": 8.0,
    "americas": -5.0,
    "rodriguez": -6.0,
    "interlagos": -3.0,
    "vegas": -8.0,
    "losail": 3.0,
    "yas_marina": 4.0,
    "portimao": 1.0,
    "istanbul": 3.0,
}

# Fallback circuit keys matching OpenF1 when meetings API hasn't populated a future round
CIRCUIT_KEY_FALLBACK: dict[str, int] = {
    "albert_park": 10,
    "shanghai": 49,
    "suzuka": 46,
    "bahrain": 63,
    "jeddah": 149,
    "miami": 151,
    "imola": 6,
    "monaco": 22,
    "catalunya": 15,
    "villeneuve": 23,
    "red_bull_ring": 19,
    "silverstone": 2,
    "spa": 7,
    "hungaroring": 4,
    "zandvoort": 55,
    "monza": 39,
    "baku": 144,
    "marina_bay": 61,
    "americas": 9,
    "rodriguez": 65,
    "interlagos": 14,
    "vegas": 152,
    "losail": 150,
    "yas_marina": 70,
    "portimao": 67,
    "istanbul": 62,
}

COUNTRY_TO_ISO2: dict[str, str] = {
    "australia": "AU",
    "china": "CN",
    "japan": "JP",
    "bahrain": "BH",
    "saudi arabia": "SA",
    "usa": "US",
    "united states": "US",
    "italy": "IT",
    "monaco": "MC",
    "spain": "ES",
    "canada": "CA",
    "austria": "AT",
    "uk": "GB",
    "united kingdom": "GB",
    "great britain": "GB",
    "belgium": "BE",
    "hungary": "HU",
    "netherlands": "NL",
    "azerbaijan": "AZ",
    "singapore": "SG",
    "mexico": "MX",
    "brazil": "BR",
    "qatar": "QA",
    "uae": "AE",
    "united arab emirates": "AE",
    "portugal": "PT",
    "turkey": "TR",
    "türkiye": "TR",
}

# Official 2027 FIA F1 Calendar (24 rounds, 10 Sprints) — fallback until Jolpica publishes 2027.json
# Tuple: (round, raceName, country, iso2, locality, circuitId, circuitName, lat, lon, gmtOffset, startDate, endDate, hasSprint, raceUtcTime)
_CALENDAR_2027: list[tuple[int, str, str, str, str, str, str, float, float, float, str, str, bool, str]] = [
    (1, "Gulf Air Bahrain Grand Prix", "Bahrain", "BH", "Sakhir", "bahrain", "Bahrain International Circuit", 26.0325, 50.5106, 3.0, "2027-03-12", "2027-03-14", True, "15:00:00Z"),
    (2, "Saudi Arabian Grand Prix", "Saudi Arabia", "SA", "Jeddah", "jeddah", "Jeddah Corniche Circuit", 21.6319, 39.1044, 3.0, "2027-03-19", "2027-03-21", False, "17:00:00Z"),
    (3, "Australian Grand Prix", "Australia", "AU", "Melbourne", "albert_park", "Albert Park Grand Prix Circuit", -37.8497, 144.9680, 11.0, "2027-04-02", "2027-04-04", True, "05:00:00Z"),
    (4, "Japanese Grand Prix", "Japan", "JP", "Suzuka", "suzuka", "Suzuka International Racing Course", 34.8431, 136.5410, 9.0, "2027-04-09", "2027-04-11", True, "05:00:00Z"),
    (5, "Chinese Grand Prix", "China", "CN", "Shanghai", "shanghai", "Shanghai International Circuit", 31.3389, 121.2200, 8.0, "2027-04-16", "2027-04-18", False, "07:00:00Z"),
    (6, "Miami Grand Prix", "USA", "US", "Miami", "miami", "Miami International Autodrome", 25.9581, -80.2389, -4.0, "2027-04-30", "2027-05-02", False, "20:00:00Z"),
    (7, "Canadian Grand Prix", "Canada", "CA", "Montreal", "villeneuve", "Circuit Gilles Villeneuve", 45.5000, -73.5228, -4.0, "2027-05-21", "2027-05-23", True, "18:00:00Z"),
    (8, "Monaco Grand Prix", "Monaco", "MC", "Monte Carlo", "monaco", "Circuit de Monaco", 43.7347, 7.4206, 2.0, "2027-06-04", "2027-06-06", True, "13:00:00Z"),
    (9, "Portuguese Grand Prix", "Portugal", "PT", "Portimão", "portimao", "Algarve International Circuit", 37.2270, -8.6267, 1.0, "2027-06-18", "2027-06-20", False, "14:00:00Z"),
    (10, "British Grand Prix", "UK", "GB", "Silverstone", "silverstone", "Silverstone Circuit", 52.0786, -1.0169, 1.0, "2027-07-02", "2027-07-04", True, "14:00:00Z"),
    (11, "Austrian Grand Prix", "Austria", "AT", "Spielberg", "red_bull_ring", "Red Bull Ring", 47.2197, 14.7647, 2.0, "2027-07-09", "2027-07-11", False, "13:00:00Z"),
    (12, "Belgian Grand Prix", "Belgium", "BE", "Spa", "spa", "Circuit de Spa-Francorchamps", 50.4372, 5.9714, 2.0, "2027-07-23", "2027-07-25", False, "13:00:00Z"),
    (13, "Hungarian Grand Prix", "Hungary", "HU", "Budapest", "hungaroring", "Hungaroring", 47.5789, 19.2486, 2.0, "2027-07-30", "2027-08-01", False, "13:00:00Z"),
    (14, "Italian Grand Prix", "Italy", "IT", "Monza", "monza", "Autodromo Nazionale Monza", 45.6156, 9.2811, 2.0, "2027-09-03", "2027-09-05", True, "13:00:00Z"),
    (15, "Spanish Grand Prix", "Spain", "ES", "Madrid", "madring", "Madring Circuit", 40.4650, -3.6160, 2.0, "2027-09-10", "2027-09-12", False, "13:00:00Z"),
    (16, "Azerbaijan Grand Prix", "Azerbaijan", "AZ", "Baku", "baku", "Baku City Circuit", 40.3725, 49.8533, 4.0, "2027-09-24", "2027-09-26", False, "11:00:00Z"),
    (17, "Turkish Grand Prix", "Turkey", "TR", "Istanbul", "istanbul", "Intercity Istanbul Park", 40.9517, 29.4050, 3.0, "2027-10-01", "2027-10-03", False, "12:00:00Z"),
    (18, "Singapore Grand Prix", "Singapore", "SG", "Marina Bay", "marina_bay", "Marina Bay Street Circuit", 1.2914, 103.8640, 8.0, "2027-10-08", "2027-10-10", False, "12:00:00Z"),
    (19, "United States Grand Prix", "USA", "US", "Austin", "americas", "Circuit of the Americas", 30.1328, -97.6411, -5.0, "2027-10-22", "2027-10-24", False, "19:00:00Z"),
    (20, "Mexico City Grand Prix", "Mexico", "MX", "Mexico City", "rodriguez", "Autódromo Hermanos Rodríguez", 19.4042, -99.0907, -6.0, "2027-10-29", "2027-10-31", False, "20:00:00Z"),
    (21, "São Paulo Grand Prix", "Brazil", "BR", "São Paulo", "interlagos", "Interlagos Circuit", -23.7036, -46.6997, -3.0, "2027-11-05", "2027-11-07", True, "17:00:00Z"),
    (22, "Las Vegas Grand Prix", "USA", "US", "Las Vegas", "vegas", "Las Vegas Strip Circuit", 36.1147, -115.1728, -8.0, "2027-11-18", "2027-11-20", False, "04:00:00Z"),
    (23, "Qatar Grand Prix", "Qatar", "QA", "Lusail", "losail", "Lusail International Circuit", 25.4900, 51.4542, 3.0, "2027-12-03", "2027-12-05", True, "16:00:00Z"),
    (24, "Abu Dhabi Grand Prix", "UAE", "AE", "Abu Dhabi", "yas_marina", "Yas Marina Circuit", 24.4672, 54.6031, 4.0, "2027-12-10", "2027-12-12", True, "13:00:00Z"),
]


def _build_2027_fallback(cache_dir: Path) -> dict[str, Any]:
    now_utc = datetime.now(timezone.utc)
    rounds_out: list[dict[str, Any]] = []
    next_found = False

    for rnd, rname, country, iso2, loc, cid, cname, lat, lon, gmt_h, s_date, e_date, sprint, race_t in _CALENDAR_2027:
        ck = CIRCUIT_KEY_FALLBACK.get(cid)
        d_start = datetime.fromisoformat(f"{s_date}T00:00:00+00:00")
        d_end = datetime.fromisoformat(f"{e_date}T00:00:00+00:00")
        d_mid = d_start + timedelta(days=1)

        # Standard F1 weekend session offsets relative to race UTC time
        race_dt = datetime.fromisoformat(f"{e_date}T{race_t.replace('Z', '+00:00')}")
        if cid == "vegas":
            # Las Vegas Saturday night race (early Sunday UTC)
            race_dt = datetime.fromisoformat(f"{e_date}T04:00:00+00:00") + timedelta(days=1)
        rh, rm = race_dt.hour, race_dt.minute

        def _mk_sess(name: str, day_dt: datetime, h_delta: float, is_race: bool = False) -> dict[str, Any]:
            dt_u = day_dt.replace(hour=rh, minute=rm, second=0, microsecond=0) + timedelta(hours=h_delta)
            if is_race:
                dt_u = race_dt
            dt_t = dt_u + timedelta(hours=gmt_h)
            return {
                "name": name,
                "utc": dt_u.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "trackLocal": dt_t.strftime("%Y-%m-%dT%H:%M:%S"),
                "isRace": is_race,
            }

        if sprint:
            sessions = [
                _mk_sess("Practice 1", d_start, -2.5),
                _mk_sess("Sprint Qualifying", d_start, 1.5),
                _mk_sess("Sprint", d_mid, -3.0),
                _mk_sess("Qualifying", d_mid, 1.0),
                _mk_sess("Race", d_end, 0.0, is_race=True),
            ]
        else:
            sessions = [
                _mk_sess("Practice 1", d_start, -2.5),
                _mk_sess("Practice 2", d_start, 1.0),
                _mk_sess("Practice 3", d_mid, -2.5),
                _mk_sess("Qualifying", d_mid, 1.0),
                _mk_sess("Race", d_end, 0.0, is_race=True),
            ]

        status = "UPCOMING"
        if race_dt + timedelta(hours=3) < now_utc:
            status = "COMPLETED"
        elif not next_found:
            status = "NEXT"
            next_found = True

        rounds_out.append({
            "round": rnd,
            "raceName": rname,
            "country": country,
            "countryCode": iso2,
            "locality": loc,
            "circuitId": cid,
            "circuitName": cname,
            "circuitShort": loc,
            "circuitKey": ck,
            "lat": lat,
            "lon": lon,
            "gmtOffsetHours": gmt_h,
            "hasSprint": sprint,
            "status": status,
            "startDate": s_date,
            "endDate": e_date,
            "sessions": sessions,
            "outline": _load_cached_outline(cache_dir, ck),
        })

    return {"year": 2027, "rounds": rounds_out}


def _parse_gmt_offset_hours(offset_str: str | None) -> float | None:
    if not offset_str or not isinstance(offset_str, str):
        return None
    s = offset_str.strip()
    sign = -1.0 if s.startswith("-") else 1.0
    parts = s.lstrip("+-").split(":")
    try:
        h = int(parts[0]) if len(parts) >= 1 else 0
        m = int(parts[1]) if len(parts) >= 2 else 0
        return sign * (h + m / 60.0)
    except ValueError:
        return None


def _iso_utc(date_str: str | None, time_str: str | None) -> str:
    if not date_str:
        return ""
    t = (time_str or "12:00:00Z").strip()
    if not t.endswith("Z") and "+" not in t:
        t += "Z"
    return f"{date_str}T{t}"


def _load_cached_outline(cache_dir: Path, circuit_key: int | None) -> list[list[float]] | None:
    if not circuit_key:
        return None
    f = cache_dir / f"circuit_{circuit_key}.json"
    if not f.exists():
        return None
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
        pts = data.get("points") or []
        if len(pts) >= 20:
            step = max(1, len(pts) // 68)
            return pts[::step]
    except Exception:
        pass
    return None


def fetch_schedule(cache_dir: Path, year: int = 2026) -> dict[str, Any]:
    """Fetch full F1 season calendar with UTC & track-local session times and circuit coordinates."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / f"schedule_{year}.json"

    # Use disk cache if fresh (< 6 hours, or < 7 days for past seasons)
    if cache_file.exists():
        try:
            age = time.time() - cache_file.stat().st_mtime
            max_age = 6 * 3600 if year >= 2026 else 7 * 86400
            if age < max_age:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                # Refresh any newly cached circuit outlines
                for rnd in cached.get("rounds", []):
                    outline = _load_cached_outline(cache_dir, rnd.get("circuitKey"))
                    if outline:
                        rnd["outline"] = outline
                return cached
        except Exception:
            pass

    try:
        r_j = requests.get(JOLPICA_SCHEDULE_URL.format(year=year), timeout=15)
        r_j.raise_for_status()
        races = r_j.json().get("MRData", {}).get("RaceTable", {}).get("Races", [])

        # Optionally enrich with OpenF1 meetings metadata (circuit_key, gmt_offset, country_code)
        meetings_by_country: dict[str, dict[str, Any]] = {}
        meetings_by_loc: dict[str, dict[str, Any]] = {}
        try:
            r_m = requests.get(OPENF1_MEETINGS_URL.format(year=year), timeout=12)
            if r_m.status_code == 200 and isinstance(r_m.json(), list):
                for m in r_m.json():
                    cn = str(m.get("country_name") or "").lower().strip()
                    loc = str(m.get("location") or "").lower().strip()
                    if cn:
                        meetings_by_country[cn] = m
                    if loc:
                        meetings_by_loc[loc] = m
        except Exception as exc:
            logger.debug("OpenF1 meetings lookup skipped for %s: %s", year, exc)

        now_utc = datetime.now(timezone.utc)
        rounds_out: list[dict[str, Any]] = []
        next_found = False

        for race in races:
            rnd_num = int(race.get("round") or 0)
            circuit = race.get("Circuit") or {}
            loc = circuit.get("Location") or {}
            cid = str(circuit.get("circuitId") or "").lower()
            country = str(loc.get("country") or "")
            locality = str(loc.get("locality") or "")
            race_name = str(race.get("raceName") or "")

            m_meta = (
                meetings_by_loc.get(locality.lower())
                or meetings_by_country.get(country.lower())
                or {}
            )
            ck = m_meta.get("circuit_key") or CIRCUIT_KEY_FALLBACK.get(cid)
            gmt_hours = _parse_gmt_offset_hours(m_meta.get("gmt_offset"))
            if gmt_hours is None:
                gmt_hours = CIRCUIT_UTC_OFFSET.get(cid, 0.0)

            iso2 = str(m_meta.get("country_code") or COUNTRY_TO_ISO2.get(country.lower()) or "").upper()

            sessions: list[dict[str, Any]] = []
            has_sprint = bool(race.get("Sprint") or race.get("SprintQualifying"))

            sess_defs = [
                ("Practice 1", race.get("FirstPractice")),
                ("Sprint Qualifying" if has_sprint else "Practice 2", race.get("SprintQualifying") or race.get("SecondPractice")),
                ("Sprint" if has_sprint else "Practice 3", race.get("Sprint") or race.get("ThirdPractice")),
                ("Qualifying", race.get("Qualifying")),
                ("Race", {"date": race.get("date"), "time": race.get("time")}),
            ]
            for s_name, s_obj in sess_defs:
                if not s_obj or not s_obj.get("date"):
                    continue
                utc_iso = _iso_utc(s_obj.get("date"), s_obj.get("time"))
                try:
                    dt_utc = datetime.fromisoformat(utc_iso.replace("Z", "+00:00"))
                    dt_track = dt_utc + timedelta(hours=gmt_hours)
                    track_iso = dt_track.strftime("%Y-%m-%dT%H:%M:%S")
                except Exception:
                    track_iso = ""
                sessions.append({
                    "name": s_name,
                    "utc": utc_iso,
                    "trackLocal": track_iso,
                    "isRace": s_name == "Race",
                })

            race_utc_str = _iso_utc(race.get("date"), race.get("time"))
            status = "UPCOMING"
            try:
                race_dt = datetime.fromisoformat(race_utc_str.replace("Z", "+00:00"))
                if race_dt + timedelta(hours=3) < now_utc:
                    status = "COMPLETED"
                elif not next_found:
                    status = "NEXT"
                    next_found = True
            except Exception:
                pass

            start_date = sessions[0]["utc"][:10] if sessions else (race.get("date") or "")
            end_date = race.get("date") or start_date

            rounds_out.append({
                "round": rnd_num,
                "raceName": race_name,
                "country": country,
                "countryCode": iso2,
                "locality": locality,
                "circuitId": cid,
                "circuitName": circuit.get("circuitName") or locality,
                "circuitShort": m_meta.get("circuit_short_name") or locality,
                "circuitKey": ck,
                "lat": float(loc.get("lat") or 0.0),
                "lon": float(loc.get("long") or 0.0),
                "gmtOffsetHours": gmt_hours,
                "hasSprint": has_sprint,
                "status": status,
                "startDate": start_date,
                "endDate": end_date,
                "sessions": sessions,
                "outline": _load_cached_outline(cache_dir, ck),
            })

        result = {"year": year, "rounds": rounds_out}
        if not rounds_out and year == 2027:
            result = _build_2027_fallback(cache_dir)
        if result.get("rounds"):
            cache_file.write_text(json.dumps(result), encoding="utf-8")
        return result
    except Exception as exc:
        logger.warning("Failed to fetch %s schedule (%s), checking cache.", year, exc)
        if cache_file.exists():
            try:
                return json.loads(cache_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        if year == 2027:
            return _build_2027_fallback(cache_dir)
        return {"year": year, "rounds": []}

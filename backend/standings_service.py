from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import requests

logger = logging.getLogger("apex.standings")

DRIVER_STANDINGS_URL = "https://api.jolpi.ca/ergast/f1/current/driverStandings.json"
CONSTRUCTOR_STANDINGS_URL = "https://api.jolpi.ca/ergast/f1/current/constructorStandings.json"


def fetch_standings(cache_dir: Path) -> dict[str, Any]:
    """Fetch current season Driver & Constructor standings from Jolpica F1 (with disk cache fallback)."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / "standings.json"

    try:
        r_drv = requests.get(DRIVER_STANDINGS_URL, timeout=10)
        r_con = requests.get(CONSTRUCTOR_STANDINGS_URL, timeout=10)
        r_drv.raise_for_status()
        r_con.raise_for_status()

        drv_lists = r_drv.json().get("MRData", {}).get("StandingsTable", {}).get("StandingsLists", [])
        con_lists = r_con.json().get("MRData", {}).get("StandingsTable", {}).get("StandingsLists", [])

        season = ""
        rnd = 0
        drivers = []
        if drv_lists:
            dl = drv_lists[0]
            season = str(dl.get("season") or "")
            rnd = int(dl.get("round") or 0)
            for item in dl.get("DriverStandings", []):
                drv = item.get("Driver") or {}
                cons = item.get("Constructors") or [{}]
                drivers.append({
                    "position": int(item.get("position") or 0),
                    "points": int(float(item.get("points") or 0)),
                    "wins": int(item.get("wins") or 0),
                    "tla": drv.get("code") or "",
                    "name": f"{drv.get('givenName', '')} {drv.get('familyName', '')}".strip(),
                    "team": cons[0].get("name") or "",
                })

        constructors = []
        if con_lists:
            cl = con_lists[0]
            for item in cl.get("ConstructorStandings", []):
                con = item.get("Constructor") or {}
                constructors.append({
                    "position": int(item.get("position") or 0),
                    "points": int(float(item.get("points") or 0)),
                    "wins": int(item.get("wins") or 0),
                    "name": con.get("name") or "",
                })

        result = {
            "season": season,
            "round": rnd,
            "drivers": drivers,
            "constructors": constructors,
        }
        cache_file.write_text(json.dumps(result), encoding="utf-8")
        return result
    except Exception as exc:
        logger.warning("Failed to fetch live standings (%s), checking cache.", exc)
        if cache_file.exists():
            try:
                return json.loads(cache_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        return {"season": "", "round": 0, "drivers": [], "constructors": []}

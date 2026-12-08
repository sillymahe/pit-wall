from __future__ import annotations

import json
import logging
import math
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import requests

logger = logging.getLogger("apex.trackmap")

OPENF1_BASE = "https://api.openf1.org/v1"


def _dist_point_to_polyline(px: float, py: float, poly: list[list[float]]) -> float:
    best = float("inf")
    n = len(poly)
    for i in range(n):
        ax, ay = poly[i]
        bx, by = poly[(i + 1) % n]
        vx, vy = bx - ax, by - ay
        wx, wy = px - ax, py - ay
        seg_len2 = vx * vx + vy * vy
        if seg_len2 <= 1e-9:
            d = math.hypot(wx, wy)
        else:
            proj = max(0.0, min(1.0, (wx * vx + wy * vy) / seg_len2))
            d = math.hypot(px - (ax + proj * vx), py - (ay + proj * vy))
        if d < best:
            best = d
    return best


def _transform_point(
    x: float,
    y: float,
    mx: float,
    my: float,
    cos_r: float,
    sin_r: float,
    min_x: float,
    min_y: float,
    scale: float,
    ox: float,
    oy: float,
    h: float,
) -> list[float]:
    rx = (x - mx) * cos_r - (y - my) * sin_r
    ry = (x - mx) * sin_r + (y - my) * cos_r
    nx = round(ox + (rx - min_x) * scale, 1)
    ny = round(h - (oy + (ry - min_y) * scale), 1)
    return [nx, ny]


def _nearest_t(px: float, py: float, norm_pts: list[list[float]], t_vals: list[float]) -> float:
    best_d = float("inf")
    best_t = 0.0
    for i, pt in enumerate(norm_pts):
        d = math.hypot(px - pt[0], py - pt[1])
        if d < best_d:
            best_d = d
            best_t = t_vals[i]
    return best_t


def _build_fallback_pit_lane(norm_pts: list[list[float]], t_vals: list[float]) -> dict[str, Any]:
    """Synthesize a clean parallel pit lane flanking the Start/Finish straight when GPS pit data is absent."""
    n = len(norm_pts)
    # Determine inward direction using Turn 1 centroid offset vs S/F tangent
    cx = sum(p[0] for p in norm_pts) / n
    cy = sum(p[1] for p in norm_pts) / n

    # Collect indices in [0.92..1.0) and [0.0..0.08]
    idxs = [i for i, tv in enumerate(t_vals) if tv >= 0.92] + [i for i, tv in enumerate(t_vals) if tv <= 0.08]
    if len(idxs) < 4:
        idxs = list(range(max(0, n - 4), n)) + list(range(0, min(5, n)))

    p0 = norm_pts[idxs[0]]
    p1 = norm_pts[idxs[-1]]
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    dlen = max(1e-6, math.hypot(dx, dy))
    nx_u, ny_u = -dy / dlen, dx / dlen
    # Choose normal side pointing toward circuit interior
    mid = norm_pts[0]
    if (cx - mid[0]) * nx_u + (cy - mid[1]) * ny_u < 0:
        nx_u, ny_u = -nx_u, -ny_u

    pit_pts: list[list[float]] = []
    entry_pt = norm_pts[idxs[0]]
    exit_pt = norm_pts[idxs[-1]]
    pit_pts.append(entry_pt)
    span = max(1, len(idxs) - 1)
    for k, idx_i in enumerate(idxs):
        frac = k / span
        # Smooth ramp in and out
        envelope = math.sin(math.pi * frac)
        offset = 17.0 * min(1.0, envelope * 1.6)
        pt = norm_pts[idx_i]
        pit_pts.append([round(pt[0] + nx_u * offset, 1), round(pt[1] + ny_u * offset, 1)])
    pit_pts.append(exit_pt)

    mid_p = pit_pts[len(pit_pts) // 2]
    return {
        "source": "estimated",
        "points": pit_pts,
        "entry": entry_pt,
        "exit": exit_pt,
        "labelPos": [round(mid_p[0] + nx_u * 10.0, 1), round(mid_p[1] + ny_u * 10.0, 1)],
    }


def _normalize_points(
    raw_pts: list[dict[str, Any]],
    lap_meta: dict[str, Any] | None = None,
    raw_pit_pts: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    pts = [(float(p["x"]), float(p["y"])) for p in raw_pts if p.get("x") is not None and p.get("y") is not None]
    if len(pts) < 30:
        return None

    # Downsample to ~170 evenly spaced points for crisp SVG + interpolation
    step = max(1, len(pts) // 170)
    sampled = pts[::step]

    # Auto-rotate tall/diagonal circuits via PCA so longest axis is horizontal
    mx = sum(p[0] for p in sampled) / len(sampled)
    my = sum(p[1] for p in sampled) / len(sampled)
    xs_raw = [p[0] for p in sampled]
    ys_raw = [p[1] for p in sampled]
    raw_span_x = max(xs_raw) - min(xs_raw)
    raw_span_y = max(ys_raw) - min(ys_raw)

    rot_rad = 0.0
    if raw_span_y > raw_span_x * 1.05:
        sxx = sum((p[0] - mx) ** 2 for p in sampled)
        syy = sum((p[1] - my) ** 2 for p in sampled)
        sxy = sum((p[0] - mx) * (p[1] - my) for p in sampled)
        pca_ang = 0.5 * math.atan2(2 * sxy, sxx - syy)
        # Rotate so longest axis sits horizontally; +pi keeps canonical left-to-right orientation
        rot_rad = -pca_ang + (math.pi if pca_ang < 0 else 0.0)

    cos_r, sin_r = math.cos(rot_rad), math.sin(rot_rad)
    rotated = [
        ((x - mx) * cos_r - (y - my) * sin_r, (x - mx) * sin_r + (y - my) * cos_r)
        for x, y in sampled
    ]

    xs = [p[0] for p in rotated]
    ys = [p[1] for p in rotated]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span_x = max(1.0, max_x - min_x)
    span_y = max(1.0, max_y - min_y)

    # Fit into panoramic 1000 x 540 with tight padding
    w, h, pad = 1000.0, 540.0, 22.0
    scale = min((w - 2 * pad) / span_x, (h - 2 * pad) / span_y)
    ox = (w - span_x * scale) / 2.0
    oy = (h - span_y * scale) / 2.0

    norm_pts: list[list[float]] = []
    for x, y in rotated:
        nx = round(ox + (x - min_x) * scale, 1)
        ny = round(h - (oy + (y - min_y) * scale), 1)
        norm_pts.append([nx, ny])

    # Compute cumulative arc-length fractions t in [0, 1]
    cum = [0.0]
    total_len = 0.0
    for i in range(1, len(norm_pts)):
        dx = norm_pts[i][0] - norm_pts[i - 1][0]
        dy = norm_pts[i][1] - norm_pts[i - 1][1]
        total_len += math.hypot(dx, dy)
        cum.append(total_len)
    if total_len <= 1.0:
        return None

    # Close loop distance
    close_d = math.hypot(norm_pts[0][0] - norm_pts[-1][0], norm_pts[0][1] - norm_pts[-1][1])
    total_loop = total_len + close_d
    t_vals = [round(c / total_loop, 5) for c in cum]

    # Perpendicular Start/Finish line bar at index 0
    p_prev = norm_pts[-1]
    p_next = norm_pts[1]
    tx = p_next[0] - p_prev[0]
    ty = p_next[1] - p_prev[1]
    tlen = max(1e-6, math.hypot(tx, ty))
    nx_u, ny_u = -ty / tlen, tx / tlen
    sf_len = 15.0
    sf_line = [
        round(norm_pts[0][0] - nx_u * sf_len, 1),
        round(norm_pts[0][1] - ny_u * sf_len, 1),
        round(norm_pts[0][0] + nx_u * sf_len, 1),
        round(norm_pts[0][1] + ny_u * sf_len, 1),
    ]

    # Exact Sector 1/2 and 2/3 split fractions along loop from GPS timestamps when available
    sector_splits = [0.333, 0.667]
    if lap_meta and lap_meta.get("date_start") and lap_meta.get("duration_sector_1") and lap_meta.get("duration_sector_2"):
        try:
            start_dt = datetime.fromisoformat(str(lap_meta["date_start"]).replace("Z", "+00:00"))
            s1_dt = start_dt + timedelta(seconds=float(lap_meta["duration_sector_1"]))
            s2_dt = s1_dt + timedelta(seconds=float(lap_meta["duration_sector_2"]))
            best_s1 = None
            best_s2 = None
            min_dt1 = float("inf")
            min_dt2 = float("inf")
            for p in raw_pts:
                if p.get("x") is None or p.get("y") is None or not p.get("date"):
                    continue
                p_dt = datetime.fromisoformat(str(p["date"]).replace("Z", "+00:00"))
                d1 = abs((p_dt - s1_dt).total_seconds())
                d2 = abs((p_dt - s2_dt).total_seconds())
                if d1 < min_dt1:
                    min_dt1 = d1
                    best_s1 = p
                if d2 < min_dt2:
                    min_dt2 = d2
                    best_s2 = p
            if best_s1 and best_s2:
                s1_xy = _transform_point(float(best_s1["x"]), float(best_s1["y"]), mx, my, cos_r, sin_r, min_x, min_y, scale, ox, oy, h)
                s2_xy = _transform_point(float(best_s2["x"]), float(best_s2["y"]), mx, my, cos_r, sin_r, min_x, min_y, scale, ox, oy, h)
                t1 = _nearest_t(s1_xy[0], s1_xy[1], norm_pts, t_vals)
                t2 = _nearest_t(s2_xy[0], s2_xy[1], norm_pts, t_vals)
                if 0.08 < t1 < t2 < 0.92:
                    sector_splits = [round(t1, 4), round(t2, 4)]
        except Exception as exc:
            logger.debug("Sector split GPS mapping fallback: %s", exc)

    # Extract GPS pit lane (entry -> pit straight -> exit) if available
    pit_lane: dict[str, Any] | None = None
    if raw_pit_pts and len(raw_pit_pts) > 15:
        pit_norm: list[list[float]] = []
        for p in raw_pit_pts[::2]:
            if p.get("x") is None or p.get("y") is None:
                continue
            pit_norm.append(_transform_point(float(p["x"]), float(p["y"]), mx, my, cos_r, sin_r, min_x, min_y, scale, ox, oy, h))

        # Find longest contiguous run where car diverges from main racing line (> 3.0 px)
        dists = [_dist_point_to_polyline(pt[0], pt[1], norm_pts) for pt in pit_norm]
        best_run: tuple[int, int] | None = None
        cur_start: int | None = None
        for idx_d, d in enumerate(dists):
            if d > 3.0:
                if cur_start is None:
                    cur_start = idx_d
            else:
                if cur_start is not None:
                    if best_run is None or (idx_d - cur_start) > (best_run[1] - best_run[0]):
                        best_run = (cur_start, idx_d - 1)
                    cur_start = None
        if cur_start is not None:
            if best_run is None or (len(dists) - cur_start) > (best_run[1] - best_run[0]):
                best_run = (cur_start, len(dists) - 1)

        if best_run and (best_run[1] - best_run[0]) >= 6:
            s_i = max(0, best_run[0] - 2)
            e_i = min(len(pit_norm) - 1, best_run[1] + 2)
            seg_pts = pit_norm[s_i : e_i + 1]
            # Deduplicate overly dense points (< 3px apart)
            clean_pit = [seg_pts[0]]
            for pt in seg_pts[1:-1]:
                if math.hypot(pt[0] - clean_pit[-1][0], pt[1] - clean_pit[-1][1]) >= 3.5:
                    clean_pit.append(pt)
            clean_pit.append(seg_pts[-1])
            if len(clean_pit) >= 4:
                mid_p = clean_pit[len(clean_pit) // 2]
                pit_lane = {
                    "source": "gps",
                    "points": clean_pit,
                    "entry": clean_pit[0],
                    "exit": clean_pit[-1],
                    "labelPos": [mid_p[0], round(mid_p[1] - 12.0, 1)],
                }

    if not pit_lane:
        pit_lane = _build_fallback_pit_lane(norm_pts, t_vals)

    # Detect major corners (curvature peaks spaced along loop) for subtle turn numbers
    corners: list[dict[str, Any]] = []
    n_pts = len(norm_pts)
    curvatures: list[tuple[int, float]] = []
    stride = 3
    for i in range(n_pts):
        p0 = norm_pts[(i - stride) % n_pts]
        p1 = norm_pts[i]
        p2 = norm_pts[(i + stride) % n_pts]
        v1x, v1y = p1[0] - p0[0], p1[1] - p0[1]
        v2x, v2y = p2[0] - p1[0], p2[1] - p1[1]
        m1 = math.hypot(v1x, v1y)
        m2 = math.hypot(v2x, v2y)
        if m1 > 2.0 and m2 > 2.0:
            dot = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (m1 * m2)))
            angle = math.acos(dot)
            if angle > 0.34:  # ~20 deg turn threshold
                curvatures.append((i, angle))

    # Non-maximum suppression around the track loop
    selected_idx: list[int] = []
    min_t_gap = 0.032
    for idx_i, _ang in sorted(curvatures, key=lambda x: -x[1]):
        ti = t_vals[idx_i]
        if ti < 0.025 or ti > 0.975:
            continue
        too_close = any(min(abs(ti - t_vals[s]), 1.0 - abs(ti - t_vals[s])) < min_t_gap for s in selected_idx)
        if not too_close:
            selected_idx.append(idx_i)
    selected_idx.sort()
    for turn_num, idx_i in enumerate(selected_idx[:22], start=1):
        p_prev = norm_pts[(idx_i - 2) % n_pts]
        p_next = norm_pts[(idx_i + 2) % n_pts]
        dx = p_next[0] - p_prev[0]
        dy = p_next[1] - p_prev[1]
        dl = max(1e-6, math.hypot(dx, dy))
        # Offset label slightly outward from track centerline
        ox_lbl = norm_pts[idx_i][0] + (-dy / dl) * 18.0
        oy_lbl = norm_pts[idx_i][1] + (dx / dl) * 18.0
        corners.append({"n": turn_num, "x": round(ox_lbl, 1), "y": round(oy_lbl, 1)})

    return {
        "version": 3,
        "viewBox": "0 0 1000 540",
        "minX": min_x,
        "maxX": max_x,
        "minY": min_y,
        "maxY": max_y,
        "mx": mx,
        "my": my,
        "rotRad": rot_rad,
        "scale": scale,
        "ox": ox,
        "oy": oy,
        "h": h,
        "points": norm_pts,
        "t": t_vals,
        "sfLine": sf_line,
        "sectorSplits": sector_splits,
        "pitLane": pit_lane,
        "corners": corners,
    }


def _fetch_lap_points(session_key: int) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    # Grab drivers & laps to pick one clean flying lap
    laps_r = requests.get(f"{OPENF1_BASE}/laps?session_key={session_key}&lap_number=4", timeout=15)
    laps = laps_r.json() if laps_r.status_code == 200 else []
    if not laps:
        laps_r = requests.get(f"{OPENF1_BASE}/laps?session_key={session_key}&lap_number=2", timeout=15)
        laps = laps_r.json() if laps_r.status_code == 200 else []

    chosen = None
    for lp in laps:
        if lp.get("date_start") and lp.get("lap_duration") and not lp.get("is_pit_out_lap"):
            chosen = lp
            break
    if not chosen and laps:
        chosen = next((lp for lp in laps if lp.get("date_start") and lp.get("lap_duration")), None)
    if not chosen:
        return [], None

    drv = chosen["driver_number"]
    start_dt = datetime.fromisoformat(chosen["date_start"].replace("Z", "+00:00"))
    end_dt = start_dt + timedelta(seconds=float(chosen["lap_duration"]) + 1.5)
    url = (
        f"{OPENF1_BASE}/location?session_key={session_key}&driver_number={drv}"
        f"&date>={start_dt.isoformat()}&date<={end_dt.isoformat()}"
    )
    loc_r = requests.get(url, timeout=15)
    return (loc_r.json() if loc_r.status_code == 200 else []), chosen


def _fetch_pit_points(session_key: int) -> list[dict[str, Any]]:
    try:
        pit_r = requests.get(f"{OPENF1_BASE}/pit?session_key={session_key}", timeout=12)
        if pit_r.status_code != 200 or not pit_r.json():
            return []
        pits = pit_r.json()
        chosen_pit = next(
            (p for p in pits if p.get("date") and p.get("driver_number") and 14.0 <= float(p.get("pit_duration") or 0) <= 45.0),
            pits[0],
        )
        pit_dt = datetime.fromisoformat(str(chosen_pit["date"]).replace("Z", "+00:00"))
        drv = chosen_pit["driver_number"]
        start_dt = pit_dt - timedelta(seconds=24)
        end_dt = pit_dt + timedelta(seconds=36)
        url = (
            f"{OPENF1_BASE}/location?session_key={session_key}&driver_number={drv}"
            f"&date>={start_dt.isoformat()}&date<={end_dt.isoformat()}"
        )
        loc_r = requests.get(url, timeout=15)
        return loc_r.json() if loc_r.status_code == 200 else []
    except Exception as exc:
        logger.debug("Pit lane GPS fetch failed for %s: %s", session_key, exc)
        return []


def get_circuit_geometry(
    cache_dir: Path,
    circuit_key: int | None,
    session_key: int | None = None,
    circuit_name: str = "",
) -> dict[str, Any] | None:
    """Return normalized SVG track geometry for a circuit (cached on disk)."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    key_id = str(circuit_key or session_key or circuit_name.lower().replace(" ", "_") or "unknown")
    cache_file = cache_dir / f"circuit_{key_id}.json"

    legacy_cached = None
    if cache_file.exists():
        try:
            cached = json.loads(cache_file.read_text(encoding="utf-8"))
            if cached.get("version") == 3 and "sfLine" in cached and "pitLane" in cached and "sectorSplits" in cached:
                return cached
            if cached.get("version") == 2 and "sfLine" in cached and "corners" in cached:
                legacy_cached = cached
        except Exception:
            pass

    ref_sessions: list[int] = [int(session_key)] if session_key else []
    try:
        if not ref_sessions and circuit_key:
            r = requests.get(f"{OPENF1_BASE}/sessions?circuit_key={circuit_key}", timeout=12)
            if r.status_code == 200 and r.json():
                sessions = r.json()
                race_s = [s for s in sessions if s.get("session_type") == "Race"]
                pool = race_s if race_s else sessions
                ref_sessions = [int(s["session_key"]) for s in reversed(pool) if s.get("session_key")][:4]
        if not ref_sessions and circuit_name:
            r = requests.get(f"{OPENF1_BASE}/sessions?year=2026", timeout=12)
            if r.status_code == 200:
                for s in reversed(r.json()):
                    if circuit_name.lower() in str(s.get("circuit_short_name", "")).lower() and s.get("session_key"):
                        ref_sessions.append(int(s["session_key"]))
                        if len(ref_sessions) >= 3:
                            break

        for ref_sk in ref_sessions:
            raw_pts, lap_meta = _fetch_lap_points(ref_sk)
            if len(raw_pts) < 30:
                continue
            raw_pit_pts = _fetch_pit_points(ref_sk)
            geom = _normalize_points(raw_pts, lap_meta=lap_meta, raw_pit_pts=raw_pit_pts)
            if geom:
                geom["circuitKey"] = circuit_key
                geom["circuitName"] = circuit_name
                cache_file.write_text(json.dumps(geom), encoding="utf-8")
                return geom
    except Exception as exc:
        logger.warning("Failed to build circuit geometry (%s): %s", key_id, exc)
    return legacy_cached


def point_at_progress(geom: dict[str, Any], t: float) -> tuple[float, float]:
    """Interpolate (x, y) along normalized track loop for t in [0, 1)."""
    pts = geom["points"]
    ts = geom["t"]
    t = t % 1.0
    n = len(pts)
    if n == 0:
        return 500.0, 310.0
    for i in range(1, n):
        if ts[i] >= t:
            t0, t1 = ts[i - 1], ts[i]
            frac = (t - t0) / max(1e-6, t1 - t0)
            x = pts[i - 1][0] + frac * (pts[i][0] - pts[i - 1][0])
            y = pts[i - 1][1] + frac * (pts[i][1] - pts[i - 1][1])
            return round(x, 1), round(y, 1)
    # Between last point and first point (closing segment)
    t0 = ts[-1]
    frac = (t - t0) / max(1e-6, 1.0 - t0)
    x = pts[-1][0] + frac * (pts[0][0] - pts[-1][0])
    y = pts[-1][1] + frac * (pts[0][1] - pts[-1][1])
    return round(x, 1), round(y, 1)

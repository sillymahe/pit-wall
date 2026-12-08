/* Pit Wall — Standalone On-Device Telemetry Engine (Android Capacitor / Offline Mode)
 * Automatically activates inside Capacitor native runtime or file:// / ?standalone=1,
 * intercepting /ws and /api/* so the Android APK operates 100% standalone with zero PC server.
 */
(function () {
  "use strict";

  const isStandalone =
    Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()) ||
    location.protocol === "capacitor:" ||
    location.protocol === "file:" ||
    new URLSearchParams(location.search).get("standalone") === "1";

  if (!isStandalone) return;

  window.__PITWALL_STANDALONE__ = true;

  const nativeFetch = window.fetch.bind(window);
  const NativeWebSocket = window.WebSocket;

  const OPENF1_BASE = "https://api.openf1.org/v1";
  const JOLPICA_BASE = "https://api.jolpi.ca/ergast/f1";
  const MULTIVIEWER_BASE = "https://api.multiviewer.app/api/v1/circuits";
  const F1_SIGNALR_HOST = "livetiming.formula1.com/signalr";
  const F1_STATIC_BASE = "https://livetiming.formula1.com/static/";
  const HUB_DATA = JSON.stringify([{ name: "Streaming" }]);
  const TOPICS = [
    "Heartbeat", "CarData.z", "Position.z", "ExtrapolatedClock", "TimingStats",
    "TimingAppData", "TimingData", "TrackStatus", "SessionInfo", "DriverList",
    "WeatherData", "LapCount", "RaceControlMessages", "TeamRadio", "ChampionshipPrediction"
  ];

  // --- Utilities ---
  function deepMerge(target, patch) {
    if (patch == null || typeof patch !== "object" || Array.isArray(patch)) return patch;
    if (!target || typeof target !== "object" || Array.isArray(target)) target = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) {
        target[k] = deepMerge(target[k], v);
      } else {
        target[k] = v;
      }
    }
    return target;
  }

  function parseLapSec(val) {
    if (val == null) return null;
    if (typeof val === "number") return Number.isFinite(val) && val > 0 ? val : null;
    const s = String(val).trim();
    if (!s || s === "-" || s === "–") return null;
    const parts = s.split(":");
    try {
      if (parts.length === 2) {
        const t = parseInt(parts[0], 10) * 60 + parseFloat(parts[1]);
        return Number.isFinite(t) && t > 0 ? t : null;
      }
      if (parts.length === 1) {
        const t = parseFloat(parts[0]);
        return Number.isFinite(t) && t > 0 ? t : null;
      }
    } catch {}
    return null;
  }

  function formatSecLap(sec) {
    if (sec == null || !Number.isFinite(sec) || sec <= 0) return "";
    const m = Math.floor(sec / 60);
    const rem = (sec - m * 60).toFixed(3).padStart(6, "0");
    return m > 0 ? `${m}:${rem}` : rem;
  }

  function utcToIstHms(utc) {
    if (!utc) return "";
    const d = new Date(utc);
    if (isNaN(d.getTime())) return "";
    const ist = new Date(d.getTime() + 330 * 60 * 1000);
    const hh = String(ist.getUTCHours()).padStart(2, "0");
    const mm = String(ist.getUTCMinutes()).padStart(2, "0");
    const ss = String(ist.getUTCSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }

  function parseGapSec(gapStr) {
    if (!gapStr) return { sec: null, laps: 0 };
    const s = String(gapStr).trim().toUpperCase();
    if (s === "LAP" || s === "LEADER") return { sec: 0, laps: 0 };
    if (s.includes("L")) {
      const m = s.match(/(\d+)\s*L/);
      return { sec: null, laps: m ? parseInt(m[1], 10) : 1 };
    }
    const v = parseFloat(s.replace("+", ""));
    return { sec: Number.isFinite(v) ? v : null, laps: 0 };
  }

  async function decompressZ(b64) {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (typeof DecompressionStream !== "undefined") {
        const ds = new DecompressionStream("deflate-raw");
        const stream = new Blob([bytes]).stream().pipeThrough(ds);
        const text = await new Response(stream).text();
        return JSON.parse(text);
      }
    } catch {}
    return null;
  }

  async function fetchJsonOrSeed(url, seedRelPath) {
    try {
      const r = await nativeFetch(url);
      if (r.ok) return await r.json();
    } catch {}
    if (seedRelPath) {
      try {
        const s = await nativeFetch(seedRelPath);
        if (s.ok) return await s.json();
      } catch {}
    }
    return null;
  }

  // --- Track Geometry Normalization (mirrors backend/track_map_service.py) ---
  function normalizeCircuitGeometry(raw) {
    if (!raw || !Array.isArray(raw.x) || !Array.isArray(raw.y) || raw.x.length < 10) return null;
    const xs = raw.x;
    const ys = raw.y;
    const rotDeg = Number(raw.rotation || 0);
    const rotRad = (rotDeg * Math.PI) / 180;
    const cosR = Math.cos(rotRad);
    const sinR = Math.sin(rotRad);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const rotPts = [];
    for (let i = 0; i < xs.length; i++) {
      const rx = xs[i] * cosR - ys[i] * sinR;
      const ry = xs[i] * sinR + ys[i] * cosR;
      rotPts.push([rx, ry]);
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (ry < minY) minY = ry;
      if (ry > maxY) maxY = ry;
    }
    const W = 1000, H = 540, pad = 54;
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const scale = Math.min((W - 2 * pad) / spanX, (H - 2 * pad) / spanY);
    const ox = (W - spanX * scale) / 2;
    const oy = (H - spanY * scale) / 2;

    const toCanvas = (rx, ry) => [
      Math.round((ox + (rx - minX) * scale) * 10) / 10,
      Math.round((H - (oy + (ry - minY) * scale)) * 10) / 10,
    ];
    const step = Math.max(1, Math.floor(rotPts.length / 260));
    const points = [];
    for (let i = 0; i < rotPts.length; i += step) points.push(toCanvas(rotPts[i][0], rotPts[i][1]));

    const corners = (raw.corners || []).map((c) => {
      const tp = c.trackPosition || {};
      if (tp.x == null || tp.y == null) return null;
      const rx = tp.x * cosR - tp.y * sinR;
      const ry = tp.x * sinR + tp.y * cosR;
      const [cx, cy] = toCanvas(rx, ry);
      return { number: c.number, letter: c.letter || "", x: cx, y: cy };
    }).filter(Boolean);

    return {
      circuitKey: raw.circuitKey,
      circuitName: raw.circuitName || "",
      points,
      corners,
      sectorSplits: [0.333, 0.667],
      minX, minY, rotRad, scale, ox, oy, h: H, mx: 0, my: 0,
    };
  }

  // --- Shared State Store ---
  const engine = {
    mode: "live",
    connectionStatus: "connecting",
    pitLossOverride: null,
    raw: {},
    standingsBase: { drivers: [], constructors: [] },
    trackGeom: null,
    loadedCircuitSig: "",
    liveLapHistory: {},
    liveLapMeta: {},
    prevIntervals: {},
    wsClients: new Set(),
    latestSnapshot: null,
    replay: {
      active: false,
      playing: false,
      speed: 4,
      sessionLabel: "",
      frames: [],
      cursorIdx: 0,
      timer: null,
      totalLaps: 0,
      meta: { active: false, playing: false, speed: 4, currentLap: 1, totalLaps: 0, progress: 0, sessionLabel: "" }
    }
  };

  function emitSnapshot() {
    const snap = buildSnapshot();
    engine.latestSnapshot = snap;
    const payload = JSON.stringify({ type: "state", data: snap });
    for (const sock of engine.wsClients) {
      if (sock.readyState === 1 && typeof sock.onmessage === "function") {
        try { sock.onmessage({ data: payload }); } catch {}
      }
    }
  }

  function parseRaceControl(messages) {
    const normalized = [];
    const trackLimits = {};
    const penalties = [];
    const reCar = /CAR\s+(\d+)\s+\(([A-Z]{3})\)/i;
    const rePen = /(\d+\s+SECOND\s+TIME\s+PENALTY|DRIVE\s+THROUGH\s+PENALTY|STOP\s+AND\s+GO|TIME\s+PENALTY|GRID\s+PENALTY|REPRIMAND|DISQUALIFIED)/i;

    (messages || []).forEach((raw, idx) => {
      const msgText = String(raw.Message || raw.message || "").trim();
      if (!msgText) return;
      const utc = String(raw.Utc || raw.date || "");
      const istTime = utcToIstHms(utc);
      const lap = raw.Lap || raw.lap_number || null;
      const cat = String(raw.Category || raw.category || "Other");
      const flag = String(raw.Flag || raw.flag || "");
      const upper = msgText.toUpperCase();
      const mc = upper.match(reCar);
      const tla = mc ? mc[2] : "";
      const racingNumber = String(raw.RacingNumber || raw.driver_number || (mc ? mc[1] : ""));

      let kind = "info";
      if (upper.includes("DELETED") && upper.includes("TRACK LIMITS")) {
        kind = "track_limit";
        if (tla) {
          trackLimits[tla] = trackLimits[tla] || { tla, racingNumber, count: 0, bwFlag: false };
          trackLimits[tla].count += 1;
        }
      } else if (upper.includes("BLACK AND WHITE")) {
        kind = "bw_flag";
        if (tla && upper.includes("TRACK LIMITS")) {
          trackLimits[tla] = trackLimits[tla] || { tla, racingNumber, count: 0, bwFlag: false };
          trackLimits[tla].bwFlag = true;
        }
      } else if (rePen.test(upper)) {
        kind = "penalty";
        const mp = upper.match(rePen);
        penalties.push({
          id: `pen-${idx}`, utc, istTime, lap, tla, racingNumber,
          label: mp ? mp[1] : "Penalty", reason: upper.includes("TRACK LIMITS") ? "Track Limits" : "",
          served: upper.includes("PENALTY SERVED"), message: msgText
        });
      } else if (
        flag || cat === "Flag" || cat === "SafetyCar" ||
        upper.includes("SAFETY CAR") || /\bVSC\b/.test(upper) ||
        upper.includes("RED FLAG") || upper.includes("YELLOW") ||
        upper.includes("GREEN") || upper.includes("BLUE FLAG") ||
        upper.includes("BLACK AND ORANGE") || upper.includes("BLACK FLAG") ||
        upper.includes("CHEQUERED")
      ) {
        kind = "flag";
      } else if (upper.includes("INVESTIGATION") || upper.includes("NOTED")) {
        kind = "stewards";
      }

      normalized.push({
        id: idx, utc, istTime, lap, category: cat, flag,
        scope: String(raw.Scope || raw.scope || ""),
        racingNumber, tla, kind, message: msgText
      });
    });

    return {
      rcMessages: normalized.slice(-120).reverse(),
      trackLimits: Object.values(trackLimits).sort((a, b) => b.count - a.count || a.tla.localeCompare(b.tla)),
      penalties: penalties.slice(-15).reverse()
    };
  }

  function buildSnapshot() {
    const raw = engine.raw || {};
    const driverList = raw.DriverList || {};
    const timingLines = (raw.TimingData && raw.TimingData.Lines) || {};
    const appLines = (raw.TimingAppData && raw.TimingAppData.Lines) || {};
    const statLines = (raw.TimingStats && raw.TimingStats.Lines) || {};
    const sess = raw.SessionInfo || {};
    const meeting = sess.Meeting || {};
    const country = meeting.Country || {};
    const circuit = meeting.Circuit || {};
    const lapCount = raw.LapCount || {};
    const trackStatus = raw.TrackStatus || {};
    const weather = raw.WeatherData || {};
    const extClock = raw.ExtrapolatedClock || {};

    let overallBestLap = null;
    const overallBestSectors = [null, null, null];
    const overallBestHolders = ["", "", ""];

    const drivers = [];
    for (const [num, dl] of Object.entries(driverList)) {
      if (!dl || typeof dl !== "object") continue;
      const td = timingLines[num] || {};
      const app = appLines[num] || {};
      const st = statLines[num] || {};
      const tla = dl.Tla || `#${num}`;
      const pos = parseInt(td.Position || td.Line || 99, 10) || 99;
      const gridPos = parseInt(app.GridPos || pos, 10) || pos;
      const posDelta = gridPos < 99 && pos < 99 ? gridPos - pos : 0;

      const lastObj = td.LastLapTime || {};
      const bestObj = td.BestLapTime || {};
      const lastLap = lastObj.Value || "";
      const bestLap = bestObj.Value || "";
      const lastSec = parseLapSec(lastLap);
      const bestSec = parseLapSec(bestLap);
      if (bestObj.OverallFastest && bestSec && (!overallBestLap || bestSec < overallBestLap)) overallBestLap = bestSec;
      else if (bestSec && (!overallBestLap || bestSec < overallBestLap)) overallBestLap = bestSec;

      const stintsRaw = app.Stints || {};
      const stintsArr = Array.isArray(stintsRaw)
        ? stintsRaw
        : Object.keys(stintsRaw).sort((a, b) => Number(a) - Number(b)).map((k) => stintsRaw[k]);
      const stints = stintsArr.filter(Boolean).map((s) => ({
        compound: String(s.Compound || "UNKNOWN").toUpperCase(),
        totalLaps: Number(s.TotalLaps || 0),
        isNew: Boolean(s.New === "true" || s.New === true),
      }));
      const curTyre = stints.length ? stints[stints.length - 1] : { compound: "UNKNOWN", totalLaps: 0, isNew: false };

      const secRaw = td.Sectors || {};
      const secArr = Array.isArray(secRaw) ? secRaw : [secRaw["0"], secRaw["1"], secRaw["2"]];
      const lastSectors = [0, 1, 2].map((i) => {
        const sv = secArr[i] || {};
        const val = sv.Value || sv.PreviousValue || "";
        const sSec = parseLapSec(val);
        if (sv.OverallFastest && sSec && (!overallBestSectors[i] || sSec < overallBestSectors[i])) {
          overallBestSectors[i] = sSec;
          overallBestHolders[i] = tla;
        }
        return {
          value: val,
          overallFastest: Boolean(sv.OverallFastest),
          personalFastest: Boolean(sv.PersonalFastest),
          segments: [],
        };
      });

      const bestSecRaw = st.BestSectors || {};
      const bestSecArr = Array.isArray(bestSecRaw) ? bestSecRaw : [bestSecRaw["0"], bestSecRaw["1"], bestSecRaw["2"]];
      const bestSectors = [0, 1, 2].map((i) => {
        const bv = bestSecArr[i] || {};
        const val = bv.Value || "";
        const bSec = parseLapSec(val);
        if (bSec && (!overallBestSectors[i] || bSec < overallBestSectors[i])) {
          overallBestSectors[i] = bSec;
          overallBestHolders[i] = tla;
        }
        return { value: val, overallFastest: Boolean(bv.Position === 1) };
      });

      const gapStr = pos === 1 ? "Leader" : (td.GapToLeader || "–");
      const ivlObj = td.IntervalToPositionAhead || {};
      const ivlStr = pos === 1 ? "Interval" : (ivlObj.Value || "–");
      const { sec: gapSec, laps: gapLaps } = parseGapSec(gapStr);
      const { sec: intervalSec } = parseGapSec(ivlStr);
      const catching = Boolean(ivlObj.Catching);
      const retired = Boolean(td.Retired || td.KnockedOut);
      const inPit = Boolean(td.InPit);
      const speeds = td.Speeds || {};
      const stVal = speeds.ST?.Value || "";
      const topSpeed = Number(stVal) || Number(speeds.FL?.Value) || Number(speeds.I2?.Value) || 0;

      const numLaps = Number(td.NumberOfLaps || 0);
      if (numLaps > 0 && lastSec) {
        engine.liveLapHistory[num] = engine.liveLapHistory[num] || {};
        engine.liveLapHistory[num][numLaps] = Math.round(lastSec * 1000) / 1000;
        engine.liveLapMeta[num] = engine.liveLapMeta[num] || {};
        engine.liveLapMeta[num][numLaps] = {
          compound: curTyre.compound,
          tyreAge: curTyre.totalLaps,
          pos,
          pit: inPit,
          s1: parseLapSec(lastSectors[0].value),
          s2: parseLapSec(lastSectors[1].value),
          s3: parseLapSec(lastSectors[2].value),
        };
      }

      drivers.push({
        racingNumber: String(num),
        tla,
        fullName: dl.FullName || tla,
        teamName: dl.TeamName || "",
        teamColour: dl.TeamColour || "64748b",
        position: pos,
        gridPos,
        posDelta,
        gap: gapStr,
        gapSec: pos === 1 ? 0 : gapSec,
        gapLaps,
        interval: ivlStr,
        intervalSec,
        catching,
        retired,
        inPit,
        pitOut: Boolean(td.PitOut),
        numberOfLaps: numLaps,
        numberOfPits: Number(td.NumberOfPitStops || Math.max(0, stints.length - 1)),
        lastLap,
        lastLapSec: lastSec,
        lastLapOA: Boolean(lastObj.OverallFastest),
        lastLapPB: Boolean(lastObj.PersonalFastest),
        bestLap,
        bestLapSec: bestSec,
        bestLapOA: Boolean(bestObj.OverallFastest),
        tyre: curTyre,
        stints,
        lastSectors,
        bestSectors,
        potentialLap: "",
        potentialDiff: "",
        topSpeed,
        bestSpeedST: stVal,
        bestSpeedFL: speeds.FL?.Value || "",
        trackLimits: 0,
        ifPitPos: `P${pos}`,
        ifPitGap: "",
        predictedPos: pos,
      });
    }

    drivers.sort((a, b) => a.position - b.position);
    const pitLoss = engine.pitLossOverride || 21.5;
    const running = drivers.filter((d) => !d.retired && d.position < 99);

    for (const d of running) {
      if (d.gapLaps > 0 || d.gapSec == null) {
        d.ifPitPos = `P${d.position}`;
        d.ifPitGap = d.gapLaps > 0 ? `${d.gapLaps}L` : "";
        continue;
      }
      const proj = d.gapSec + pitLoss;
      let rejoinPos = 1;
      let aheadMargin = null;
      for (const o of running) {
        if (o.racingNumber === d.racingNumber || o.gapLaps > 0) continue;
        if (o.gapSec != null && o.gapSec < proj) {
          rejoinPos += 1;
          aheadMargin = proj - o.gapSec;
        }
      }
      d.ifPitPos = `P${rejoinPos}`;
      d.ifPitGap = aheadMargin != null && rejoinPos > 1 ? `+${aheadMargin.toFixed(1)}s` : (rejoinPos === 1 ? "Leader" : "");
      d.predictedPos = d.intervalSec != null && d.intervalSec < 0.8 && d.catching ? Math.max(1, d.position - 1) : d.position;
    }

    const battles = [];
    for (let i = 1; i < running.length; i++) {
      const ch = running[i], tg = running[i - 1];
      if (ch.intervalSec != null && ch.intervalSec <= 1.25 && ch.gapLaps === tg.gapLaps) {
        battles.push({
          pos: ch.position, chaser: ch.tla, chaserColor: ch.teamColour,
          target: tg.tla, targetColor: tg.teamColour, gap: ch.intervalSec,
          drs: ch.intervalSec < 1.0, catching: ch.catching
        });
      }
    }
    battles.sort((a, b) => a.gap - b.gap);

    const rcRaw = Array.isArray(raw.RaceControlMessages)
      ? raw.RaceControlMessages
      : ((raw.RaceControlMessages && raw.RaceControlMessages.Messages) || []);
    const rcList = Array.isArray(rcRaw) ? rcRaw : Object.values(rcRaw);
    const { rcMessages, trackLimits, penalties } = parseRaceControl(rcList);
    for (const d of drivers) {
      const tl = trackLimits.find((x) => x.tla === d.tla);
      if (tl) d.trackLimits = tl.count;
    }

    const radioRaw = (raw.TeamRadio && raw.TeamRadio.Captures) || raw.TeamRadio || [];
    const radioList = Array.isArray(radioRaw) ? radioRaw : Object.values(radioRaw);
    const pathPrefix = sess.Path ? `${F1_STATIC_BASE}${sess.Path}` : "";
    const radios = radioList.slice(-40).reverse().map((r) => {
      const num = String(r.RacingNumber || r.driver_number || "");
      const dl = driverList[num] || {};
      const clip = r.Path || r.recording_url || "";
      const audioUrl = clip.startsWith("http") ? clip : (pathPrefix && clip ? `${pathPrefix}${clip}` : "");
      return {
        utc: r.Utc || r.date || "",
        istTime: utcToIstHms(r.Utc || r.date || ""),
        racingNumber: num,
        tla: dl.Tla || `#${num}`,
        teamColour: dl.TeamColour || "64748b",
        audioUrl,
        transcript: null,
      };
    });

    // Lap history output
    const lapHistory = {};
    if (engine.mode === "replay" && raw.LapHistory) {
      Object.assign(lapHistory, raw.LapHistory);
    } else {
      for (const d of drivers) {
        const hist = engine.liveLapHistory[d.racingNumber] || {};
        const meta = engine.liveLapMeta[d.racingNumber] || {};
        const ks = Object.keys(hist).map(Number).sort((a, b) => a - b);
        if (ks.length) {
          lapHistory[d.racingNumber] = ks.map((k) => ({ lap: k, t: hist[k], ...(meta[k] || {}) }));
        }
      }
    }

    // Track map + cars
    let trackMap = { available: false, source: "none", points: [], cars: [] };
    if (engine.trackGeom && engine.trackGeom.points) {
      const g = engine.trackGeom;
      const cars = [];
      const progMap = raw.CarProgress || {};
      const gpsMap = raw.CarPositions || {};
      for (const d of running) {
        let cx = null, cy = null;
        const pos = gpsMap[d.racingNumber];
        if (pos && g.scale) {
          const rx = pos[0] * Math.cos(g.rotRad) - pos[1] * Math.sin(g.rotRad);
          const ry = pos[0] * Math.sin(g.rotRad) + pos[1] * Math.cos(g.rotRad);
          cx = g.ox + (rx - g.minX) * g.scale;
          cy = g.h - (g.oy + (ry - g.minY) * g.scale);
        } else if (progMap[d.racingNumber] != null) {
          const prog = ((Number(progMap[d.racingNumber]) % 1) + 1) % 1;
          const pt = g.points[Math.min(g.points.length - 1, Math.floor(prog * g.points.length))];
          if (pt) { cx = pt[0]; cy = pt[1]; }
        }
        if (cx != null && cy != null) {
          cars.push({ racingNumber: d.racingNumber, tla: d.tla, teamColour: d.teamColour, position: d.position, inPit: d.inPit, x: cx, y: cy });
        }
      }
      trackMap = {
        available: true, source: "multiviewer", circuitName: g.circuitName || circuit.ShortName || "",
        points: g.points, corners: g.corners || [], sectorSplits: g.sectorSplits || [0.333, 0.667],
        pitLane: null, pitGarages: null, cars
      };
    }

    return {
      mode: engine.mode,
      connectionStatus: engine.connectionStatus,
      lastUpdateTs: Date.now() / 1000,
      pitLoss,
      session: {
        name: meeting.Name || "Formula 1 Grand Prix",
        officialName: meeting.OfficialName || "",
        location: meeting.Location || "",
        countryCode: country.Code || "",
        circuit: circuit.ShortName || "",
        circuitKey: circuit.Key || null,
        meetingNumber: meeting.Number || 0,
        sessionKey: sess.Key || null,
        sessionType: sess.Type || "Race",
        sessionName: sess.Name || sess.Type || "Race",
        sessionStatus: sess.SessionStatus || "",
        currentLap: Number(lapCount.CurrentLap || 0),
        totalLaps: Number(lapCount.TotalLaps || 0),
        remainingTime: extClock.Remaining || "",
      },
      weather: {
        trackTemp: weather.TrackTemp || "",
        airTemp: weather.AirTemp || "",
        humidity: weather.Humidity || "",
        windSpeed: weather.WindSpeed || "",
        windDir: weather.WindDirection || "",
        rainfall: weather.Rainfall || "0",
      },
      trackStatus: {
        status: String(trackStatus.Status || "1"),
        message: String(trackStatus.Message || "AllClear"),
      },
      overallBestLap: formatSecLap(overallBestLap),
      overallBestSectors: overallBestSectors.map((x) => formatSecLap(x)),
      overallBestSectorHolders: overallBestHolders,
      drivers,
      battles: battles.slice(0, 8),
      trackLimits,
      penalties,
      raceControl: rcMessages,
      teamRadio: radios,
      standings: {
        season: engine.standingsBase.season || "",
        round: engine.standingsBase.round || 0,
        drivers: engine.standingsBase.drivers || [],
        constructors: engine.standingsBase.constructors || [],
        liveOverlay: false,
      },
      trackMap,
      lapHistory,
      replay: engine.replay.meta,
    };
  }

  async function ensureTrackGeometry(circuitKey, year) {
    if (!circuitKey) return;
    const sig = `${circuitKey}:${year}`;
    if (sig === engine.loadedCircuitSig) return;
    engine.loadedCircuitSig = sig;
    const raw = await fetchJsonOrSeed(
      `${MULTIVIEWER_BASE}/${circuitKey}/${year || new Date().getFullYear()}`,
      `/data/seed/circuit_${circuitKey}.json`
    );
    const geom = normalizeCircuitGeometry(raw);
    if (geom) {
      engine.trackGeom = geom;
      emitSnapshot();
    }
  }

  // --- SignalR Live Connection (On-Device) ---
  let signalrSocket = null;
  async function startLiveSignalR() {
    if (engine.mode !== "live") return;
    engine.connectionStatus = "connecting";
    emitSnapshot();
    try {
      const negUrl = `https://${F1_SIGNALR_HOST}/negotiate?clientProtocol=1.5&connectionData=${encodeURIComponent(HUB_DATA)}`;
      const negResp = await nativeFetch(negUrl);
      if (!negResp.ok) throw new Error(`Negotiate ${negResp.status}`);
      const neg = await negResp.json();
      const token = neg.ConnectionToken;
      if (!token) throw new Error("No ConnectionToken");

      const wsUrl = `wss://${F1_SIGNALR_HOST}/connect?clientProtocol=1.5&transport=webSockets&connectionToken=${encodeURIComponent(token)}&connectionData=${encodeURIComponent(HUB_DATA)}`;
      signalrSocket = new NativeWebSocket(wsUrl);
      signalrSocket.onopen = () => {
        engine.connectionStatus = "live";
        signalrSocket.send(JSON.stringify({ H: "Streaming", M: "Subscribe", A: [TOPICS], I: 1 }));
        emitSnapshot();
      };
      signalrSocket.onmessage = async (ev) => {
        if (engine.mode !== "live") return;
        try {
          const data = JSON.parse(ev.data);
          if (data.R && typeof data.R === "object") {
            for (const [k, v] of Object.entries(data.R)) {
              if (k.endsWith(".z") && typeof v === "string") {
                const dec = await decompressZ(v);
                if (dec) engine.raw[k.slice(0, -2)] = dec;
              } else {
                engine.raw[k] = v;
              }
            }
            const ck = engine.raw?.SessionInfo?.Meeting?.Circuit?.Key;
            if (ck) ensureTrackGeometry(ck, new Date().getFullYear());
            emitSnapshot();
          }
          if (Array.isArray(data.M)) {
            let changed = false;
            for (const msg of data.M) {
              if (msg.H === "Streaming" && msg.M === "feed" && Array.isArray(msg.A) && msg.A.length >= 2) {
                let topic = msg.A[0];
                let payload = msg.A[1];
                if (topic.endsWith(".z") && typeof payload === "string") {
                  topic = topic.slice(0, -2);
                  payload = await decompressZ(payload);
                }
                if (payload != null) {
                  engine.raw[topic] = deepMerge(engine.raw[topic] || {}, payload);
                  changed = true;
                }
              }
            }
            if (changed) {
              const ck = engine.raw?.SessionInfo?.Meeting?.Circuit?.Key;
              if (ck) ensureTrackGeometry(ck, new Date().getFullYear());
              emitSnapshot();
            }
          }
        } catch {}
      };
      signalrSocket.onclose = () => {
        if (engine.mode === "live") {
          engine.connectionStatus = "reconnecting";
          emitSnapshot();
          setTimeout(startLiveSignalR, 4000);
        }
      };
      signalrSocket.onerror = () => {
        try { signalrSocket.close(); } catch {}
      };
    } catch {
      engine.connectionStatus = "reconnecting";
      emitSnapshot();
      setTimeout(() => { if (engine.mode === "live") startLiveSignalR(); }, 6000);
    }
  }

  // --- On-Device OpenF1 Replay Engine ---
  async function loadReplaySession(sessionKey) {
    engine.mode = "replay";
    engine.connectionStatus = "replay";
    if (signalrSocket) { try { signalrSocket.close(); } catch {} signalrSocket = null; }
    if (engine.replay.timer) { clearInterval(engine.replay.timer); engine.replay.timer = null; }

    engine.replay.active = true;
    engine.replay.playing = false;
    engine.replay.sessionLabel = "Downloading OpenF1 session telemetry…";
    engine.replay.meta = { active: true, playing: false, speed: engine.replay.speed, currentLap: 1, totalLaps: 1, progress: 0, sessionLabel: engine.replay.sessionLabel };
    emitSnapshot();

    const [sessArr, drvArr, lapsArr, posArr, ivlArr, stintsArr, rcArr, radioArr] = await Promise.all([
      fetchJsonOrSeed(`${OPENF1_BASE}/sessions?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/drivers?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/laps?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/position?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/intervals?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/stints?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/race_control?session_key=${sessionKey}`),
      fetchJsonOrSeed(`${OPENF1_BASE}/team_radio?session_key=${sessionKey}`),
    ]);

    const sess = (sessArr && sessArr[0]) || {};
    const driverList = {};
    for (const d of (drvArr || [])) {
      driverList[String(d.driver_number)] = {
        Tla: d.name_acronym || `#${d.driver_number}`,
        FullName: d.full_name || d.broadcast_name || d.name_acronym || "",
        TeamName: d.team_name || "",
        TeamColour: d.team_colour || "64748b",
      };
    }

    const totalLaps = Math.max(1, ...(lapsArr || []).map((l) => Number(l.lap_number || 0)));
    const lapHistoryByDrv = {};
    for (const l of (lapsArr || [])) {
      const n = String(l.driver_number);
      const ln = Number(l.lap_number || 0);
      if (!ln) continue;
      lapHistoryByDrv[n] = lapHistoryByDrv[n] || [];
      if (l.lap_duration) {
        lapHistoryByDrv[n].push({
          lap: ln,
          t: Math.round(Number(l.lap_duration) * 1000) / 1000,
          s1: l.duration_sector_1 || null,
          s2: l.duration_sector_2 || null,
          s3: l.duration_sector_3 || null,
          pit: Boolean(l.is_pit_out_lap),
        });
      }
    }

    const frames = [];
    const lapsSorted = [...(lapsArr || [])].sort((a, b) => new Date(a.date_start || 0) - new Date(b.date_start || 0));
    const maxFrames = Math.min(totalLaps, 78);

    for (let lap = 1; lap <= maxFrames; lap++) {
      const timingLines = {};
      const appLines = {};
      let cutoffTs = 0;
      for (const l of lapsSorted) {
        if (Number(l.lap_number) <= lap) {
          const ts = new Date(l.date_start || 0).getTime();
          if (ts > cutoffTs) cutoffTs = ts;
        }
      }
      const posLatest = {};
      for (const p of (posArr || [])) {
        if (new Date(p.date || 0).getTime() <= cutoffTs) posLatest[String(p.driver_number)] = p.position;
      }
      const ivlLatest = {};
      for (const iv of (ivlArr || [])) {
        if (new Date(iv.date || 0).getTime() <= cutoffTs) ivlLatest[String(iv.driver_number)] = iv;
      }

      for (const num of Object.keys(driverList)) {
        const drvLaps = (lapsArr || []).filter((x) => String(x.driver_number) === num && Number(x.lap_number) <= lap);
        const curLapObj = drvLaps[drvLaps.length - 1] || {};
        const validTimes = drvLaps.map((x) => Number(x.lap_duration)).filter((v) => Number.isFinite(v) && v > 0);
        const bestSec = validTimes.length ? Math.min(...validTimes) : null;
        const iv = ivlLatest[num] || {};
        const pos = posLatest[num] || 99;
        timingLines[num] = {
          Position: pos,
          NumberOfLaps: lap,
          GapToLeader: pos === 1 ? "Leader" : (iv.gap_to_leader != null ? `+${iv.gap_to_leader}` : "–"),
          IntervalToPositionAhead: { Value: pos === 1 ? "Interval" : (iv.interval != null ? `+${iv.interval}` : "–"), Catching: false },
          LastLapTime: { Value: curLapObj.lap_duration ? formatSecLap(curLapObj.lap_duration) : "" },
          BestLapTime: { Value: bestSec ? formatSecLap(bestSec) : "" },
          Sectors: {
            "0": { Value: curLapObj.duration_sector_1 ? formatSecLap(curLapObj.duration_sector_1) : "" },
            "1": { Value: curLapObj.duration_sector_2 ? formatSecLap(curLapObj.duration_sector_2) : "" },
            "2": { Value: curLapObj.duration_sector_3 ? formatSecLap(curLapObj.duration_sector_3) : "" },
          },
          InPit: Boolean(curLapObj.is_pit_out_lap),
        };
        const drvStints = (stintsArr || []).filter((s) => String(s.driver_number) === num && Number(s.lap_start || 1) <= lap);
        appLines[num] = {
          GridPos: (posLatest[num] || 20),
          Stints: drvStints.map((s) => ({
            Compound: s.compound || "UNKNOWN",
            TotalLaps: Math.max(0, Math.min(lap, Number(s.lap_end || lap)) - Number(s.lap_start || 1) + Number(s.tyre_age_at_start || 0)),
          })),
        };
      }

      const rcSlice = (rcArr || []).filter((m) => Number(m.lap_number || 0) <= lap);
      const radSlice = (radioArr || []).filter((r) => new Date(r.date || 0).getTime() <= cutoffTs);
      const carProgress = {};
      Object.keys(driverList).forEach((num, idx) => {
        const pos = posLatest[num] || (idx + 1);
        carProgress[num] = ((lap * 0.27) + (1 - pos * 0.032) + 10) % 1;
      });

      frames.push({
        lap,
        SessionInfo: {
          Key: sessionKey, Name: sess.session_name || "Race", Type: sess.session_type || "Race",
          Meeting: {
            Name: sess.country_name ? `${sess.country_name} Grand Prix` : (sess.location || "Grand Prix"),
            OfficialName: sess.session_name || "",
            Location: sess.location || "",
            Country: { Code: sess.country_code || "" },
            Circuit: { ShortName: sess.circuit_short_name || "", Key: sess.circuit_key || null }
          }
        },
        DriverList: driverList,
        TimingData: { Lines: timingLines },
        TimingAppData: { Lines: appLines },
        LapCount: { CurrentLap: lap, TotalLaps: totalLaps },
        TrackStatus: { Status: "1", Message: "AllClear" },
        RaceControlMessages: rcSlice,
        TeamRadio: radSlice,
        LapHistory: Object.fromEntries(Object.entries(lapHistoryByDrv).map(([n, arr]) => [n, arr.filter((e) => e.lap <= lap)])),
        CarProgress: carProgress,
      });
    }

    engine.replay.frames = frames;
    engine.replay.totalLaps = totalLaps;
    engine.replay.cursorIdx = 0;
    engine.replay.playing = true;
    engine.replay.sessionLabel = `${sess.year || ""} ${sess.country_name || sess.location || ""} · ${sess.session_name || ""}`.trim();
    if (sess.circuit_key) await ensureTrackGeometry(sess.circuit_key, sess.year || 2026);
    applyReplayFrame(0);

    engine.replay.timer = setInterval(() => {
      if (engine.mode !== "replay" || !engine.replay.playing || !engine.replay.frames.length) return;
      const next = engine.replay.cursorIdx + 1;
      if (next >= engine.replay.frames.length) {
        engine.replay.playing = false;
        engine.replay.meta.playing = false;
        emitSnapshot();
        return;
      }
      applyReplayFrame(next);
    }, Math.max(250, Math.round(1400 / Math.max(0.5, engine.replay.speed / 4))));
  }

  function applyReplayFrame(idx) {
    const frames = engine.replay.frames;
    if (!frames.length) return;
    const safeIdx = Math.max(0, Math.min(frames.length - 1, idx));
    engine.replay.cursorIdx = safeIdx;
    const f = frames[safeIdx];
    engine.raw = f;
    engine.replay.meta = {
      active: true,
      playing: engine.replay.playing,
      speed: engine.replay.speed,
      currentLap: f.lap,
      totalLaps: engine.replay.totalLaps,
      progress: frames.length > 1 ? safeIdx / (frames.length - 1) : 1,
      sessionLabel: engine.replay.sessionLabel,
    };
    emitSnapshot();
  }

  // --- Intercept /ws and /api/* cleanly ---
  class StandaloneWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      engine.wsClients.add(this);
      setTimeout(() => {
        this.readyState = 1;
        if (typeof this.onopen === "function") this.onopen({});
        emitSnapshot();
      }, 40);
    }
    send() {}
    close() {
      this.readyState = 3;
      engine.wsClients.delete(this);
    }
  }

  window.WebSocket = function (url, protocols) {
    if (typeof url === "string" && (url.includes("/ws") || url.startsWith("ws://localhost") || url.startsWith("ws://127.0.0.1") || url.startsWith("wss://localhost"))) {
      if (url.endsWith("/ws")) return new StandaloneWebSocket(url);
    }
    return protocols !== undefined ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
  };

  function jsonResp(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json" }
    });
  }

  window.fetch = async function (input, init) {
    const rawUrl = typeof input === "string" ? input : (input && input.url) || "";
    if (!rawUrl.startsWith("/api/")) {
      return nativeFetch(input, init);
    }
    const parsed = new URL(rawUrl, location.origin);
    const path = parsed.pathname;
    const q = parsed.searchParams;

    if (path === "/api/health") {
      return jsonResp({ ok: true, standalone: true, mode: engine.mode, status: engine.connectionStatus });
    }
    if (path === "/api/state") {
      return jsonResp(engine.latestSnapshot || buildSnapshot());
    }
    if (path === "/api/sessions") {
      const year = q.get("year") || String(new Date().getFullYear());
      const arr = await fetchJsonOrSeed(`${OPENF1_BASE}/sessions?year=${year}`, `/data/seed/sessions_${year}.json`);
      const norm = (Array.isArray(arr) ? arr : []).map((s) => ({
        session_key: s.session_key,
        session_name: s.session_name,
        session_type: s.session_type,
        country_name: s.country_name || s.location,
        location: s.location,
        circuit_short_name: s.circuit_short_name,
        circuit_key: s.circuit_key,
        date_start: s.date_start,
      })).reverse();
      return jsonResp({ sessions: norm });
    }
    if (path === "/api/schedule") {
      const year = Number(q.get("year") || 2026);
      const seeded = await fetchJsonOrSeed(`/data/seed/schedule_${year}.json`, null);
      if (seeded && Array.isArray(seeded.rounds) && seeded.rounds.length) return jsonResp(seeded);
      const jol = await fetchJsonOrSeed(`${JOLPICA_BASE}/${year}.json`, `/data/seed/schedule_2026.json`);
      if (jol && Array.isArray(jol.rounds)) return jsonResp(jol);
      const rawRaces = jol?.MRData?.RaceTable?.Races || [];
      const nowMs = Date.now();
      let foundNext = false;
      const rounds = rawRaces.map((r) => {
        const dtIso = `${r.date || ""}T${r.time || "14:00:00Z"}`;
        const raceMs = new Date(dtIso).getTime();
        let status = "UPCOMING";
        if (Number.isFinite(raceMs) && raceMs < nowMs) {
          status = "COMPLETED";
        } else if (!foundNext) {
          status = "NEXT";
          foundNext = true;
        }
        const sessions = [];
        if (r.FirstPractice?.date) sessions.push({ name: "Practice 1", utc: `${r.FirstPractice.date}T${r.FirstPractice.time || "11:00:00Z"}`, isRace: false });
        if (r.SecondPractice?.date) sessions.push({ name: "Practice 2", utc: `${r.SecondPractice.date}T${r.SecondPractice.time || "15:00:00Z"}`, isRace: false });
        if (r.ThirdPractice?.date) sessions.push({ name: "Practice 3", utc: `${r.ThirdPractice.date}T${r.ThirdPractice.time || "10:30:00Z"}`, isRace: false });
        if (r.SprintQualifying?.date) sessions.push({ name: "Sprint Qualifying", utc: `${r.SprintQualifying.date}T${r.SprintQualifying.time || "14:30:00Z"}`, isRace: false });
        if (r.Sprint?.date) sessions.push({ name: "Sprint", utc: `${r.Sprint.date}T${r.Sprint.time || "11:00:00Z"}`, isRace: false });
        if (r.Qualifying?.date) sessions.push({ name: "Qualifying", utc: `${r.Qualifying.date}T${r.Qualifying.time || "14:00:00Z"}`, isRace: false });
        if (r.date) sessions.push({ name: "Race", utc: dtIso, isRace: true });
        return {
          round: Number(r.round || 0),
          raceName: r.raceName || "",
          country: r.Circuit?.Location?.country || "",
          countryCode: (r.Circuit?.Location?.country || "F1").slice(0, 3).toUpperCase(),
          locality: r.Circuit?.Location?.locality || "",
          circuitId: r.Circuit?.circuitId || "",
          circuitName: r.Circuit?.circuitName || "",
          circuitShort: r.Circuit?.Location?.locality || r.Circuit?.circuitName || "",
          circuitKey: null,
          lat: Number(r.Circuit?.Location?.lat || 0),
          lon: Number(r.Circuit?.Location?.long || 0),
          gmtOffsetHours: 0,
          hasSprint: Boolean(r.Sprint),
          status,
          startDate: sessions[0]?.utc?.slice(0, 10) || r.date || "",
          endDate: r.date || "",
          sessions,
          outline: null,
        };
      });
      return jsonResp({ year, rounds });
    }
    if (path === "/api/circuit") {
      const ck = q.get("circuit_key");
      const year = q.get("year") || 2026;
      const raw = ck ? await fetchJsonOrSeed(`${MULTIVIEWER_BASE}/${ck}/${year}`, `/data/seed/circuit_${ck}.json`) : null;
      const geom = normalizeCircuitGeometry(raw);
      return jsonResp(geom ? { available: true, ...geom } : { available: false, points: [] });
    }
    if (path === "/api/mode") {
      const target = q.get("mode") || "live";
      if (target === "live") {
        engine.mode = "live";
        engine.replay.active = false;
        engine.replay.playing = false;
        engine.replay.meta.active = false;
        if (engine.replay.timer) { clearInterval(engine.replay.timer); engine.replay.timer = null; }
        startLiveSignalR();
      }
      return jsonResp({ mode: engine.mode });
    }
    if (path === "/api/replay/load") {
      const sk = Number(q.get("session_key") || 0);
      if (!sk) return jsonResp({ error: "Missing session_key" }, 400);
      loadReplaySession(sk);
      return jsonResp({ ok: true, replay: engine.replay.meta });
    }
    if (path === "/api/replay/control") {
      const action = q.get("action") || "";
      const val = q.get("value") || "0";
      if (action === "play") engine.replay.playing = true;
      else if (action === "pause") engine.replay.playing = false;
      else if (action === "speed") engine.replay.speed = Math.max(0.5, Math.min(32, Number(val) || 4));
      else if (action === "seek_pct") {
        const idx = Math.round(Number(val) * Math.max(0, engine.replay.frames.length - 1));
        applyReplayFrame(idx);
      } else if (action === "seek_lap") {
        const idx = Math.max(0, Math.min(engine.replay.frames.length - 1, Number(val) - 1));
        applyReplayFrame(idx);
      }
      engine.replay.meta.playing = engine.replay.playing;
      engine.replay.meta.speed = engine.replay.speed;
      emitSnapshot();
      return jsonResp({ ok: true, replay: engine.replay.meta });
    }
    if (path === "/api/settings/pitloss") {
      const val = q.get("value");
      engine.pitLossOverride = val ? Number(val) : null;
      emitSnapshot();
      return jsonResp({ pitLoss: engine.pitLossOverride || 21.5 });
    }
    if (path === "/api/radio/transcribe") {
      return jsonResp({ ok: true });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  // Bootstrap standalone standings + live F1 SignalR immediately
  (async () => {
    const seedStand = await fetchJsonOrSeed(`${JOLPICA_BASE}/current/driverStandings.json`, "/data/seed/standings.json");
    if (seedStand && seedStand.drivers) {
      engine.standingsBase = seedStand;
    } else if (seedStand?.MRData?.StandingsTable?.StandingsLists?.[0]) {
      const dl = seedStand.MRData.StandingsTable.StandingsLists[0];
      engine.standingsBase = {
        season: dl.season,
        round: Number(dl.round || 0),
        drivers: (dl.DriverStandings || []).map((it) => ({
          position: Number(it.position || 0),
          points: Number(it.points || 0),
          wins: Number(it.wins || 0),
          tla: it.Driver?.code || "",
          name: `${it.Driver?.givenName || ""} ${it.Driver?.familyName || ""}`.trim(),
          team: it.Constructors?.[0]?.name || "",
        })),
        constructors: [],
      };
    }
    startLiveSignalR();
  })();
})();

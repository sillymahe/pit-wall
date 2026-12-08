/* Apex Pitwall Frontend — Clean Leaderboard + Turn-Numbered Track Map + Multi-Driver Lap Chart */
const ALL_COLUMNS = [
  { id: "pos", label: "POS", min: 40, fr: 0.72 },
  { id: "driver", label: "DRIVER", min: 92, fr: 1.65 },
  { id: "gap", label: "GAP", min: 56, fr: 1.0 },
  { id: "interval", label: "INT", min: 58, fr: 1.05 },
  { id: "tyre", label: "TYRE", min: 50, fr: 0.85 },
  { id: "lastLap", label: "LAST LAP", min: 64, fr: 1.08 },
  { id: "bestLap", label: "BEST LAP", min: 64, fr: 1.08 },
  { id: "s1", label: "S1", min: 52, fr: 0.9 },
  { id: "s2", label: "S2", min: 52, fr: 0.9 },
  { id: "s3", label: "S3", min: 52, fr: 0.9 },
  { id: "ifPit", label: "IF PIT", min: 80, fr: 1.42 },
  { id: "pred", label: "PRED", min: 38, fr: 0.68 },
  { id: "bestSectors", label: "BEST SECTORS", min: 145, fr: 2.35 },
  { id: "potentialLap", label: "POTENTIAL", min: 68, fr: 1.12 },
  { id: "potentialDiff", label: "POT DIFF", min: 58, fr: 0.95 },
  { id: "stints", label: "STINT HIST", min: 70, fr: 1.2 },
  { id: "pits", label: "PITS", min: 34, fr: 0.62 },
  { id: "laps", label: "LAPS", min: 38, fr: 0.68 },
  { id: "topSpeed", label: "SPEED", min: 46, fr: 0.82 },
  { id: "bestSpeeds", label: "MAX ST/FL", min: 66, fr: 1.1 },
  { id: "trackLimits", label: "TL", min: 32, fr: 0.55 },
];

const PRESETS = {
  compact: ["pos", "driver", "gap", "interval", "tyre", "lastLap", "bestLap", "ifPit"],
  balanced: ["pos", "driver", "gap", "interval", "tyre", "lastLap", "bestLap", "s1", "s2", "s3", "ifPit", "pred"],
  full: ["pos", "driver", "gap", "interval", "tyre", "stints", "lastLap", "bestLap", "potentialLap", "s1", "s2", "s3", "topSpeed", "pits", "ifPit", "pred"],
};

const TYRE_LETTER = { SOFT: "S", MEDIUM: "M", HARD: "H", INTERMEDIATE: "I", WET: "W", UNKNOWN: "?" };
const TYRE_COLOR = { SOFT: "#ef4444", MEDIUM: "#eab308", HARD: "#e2e8f0", INTERMEDIATE: "#22c55e", WET: "#3b82f6", UNKNOWN: "#64748b" };

const MAX_FAV_TEAMS = 3;
const MAX_FAV_DRIVERS = 8;

const CANON_TEAMS = [
  { key: "mercedes", name: "Mercedes", color: "27F4D2" },
  { key: "ferrari", name: "Ferrari", color: "E80020" },
  { key: "red bull", name: "Red Bull Racing", color: "3671C6" },
  { key: "mclaren", name: "McLaren", color: "FF8000" },
  { key: "racing bulls", name: "Racing Bulls", color: "6692FF" },
  { key: "alpine", name: "Alpine", color: "0093CC" },
  { key: "haas", name: "Haas F1 Team", color: "B6BABD" },
  { key: "audi", name: "Audi", color: "F50537" },
  { key: "williams", name: "Williams", color: "64C4FF" },
  { key: "aston martin", name: "Aston Martin", color: "229971" },
  { key: "cadillac", name: "Cadillac", color: "D4AF37" },
];

let state = null;
let ws = null;
let selectedDrivers = loadSelectedDrivers();
let favoriteTeams = loadJsonArray("apex_fav_teams", MAX_FAV_TEAMS, (x) => canonTeamKey(x));
let favoriteDrivers = loadJsonArray("apex_fav_drivers", MAX_FAV_DRIVERS, (x) => String(x).trim().toUpperCase());
let favFilterActive = localStorage.getItem("apex_fav_filter") === "true";
let favToastTimer = null;
let hideOutliers = true;
let rcFilter = "all";
let soundAlerts = localStorage.getItem("apex_sound") !== "false";
let lastTrackStatus = null;
let alertContextSig = "";
let alertsPrimed = false;
const seenRcAlertKeys = new Set();
const recentAlertCategoryAt = {};
let sharedAudioCtx = null;
let testAlertIdx = 0;
let activeYear = 2026;
let sessionsCache = [];
let activeCols = loadCols("Race");

function loadJsonArray(key, maxLen, normFn) {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const out = [];
        for (const item of parsed) {
          const val = normFn ? normFn(item) : String(item);
          if (val && !out.includes(val)) out.push(val);
          if (out.length >= maxLen) break;
        }
        return out;
      }
    }
  } catch {}
  return [];
}

function saveFavorites() {
  localStorage.setItem("apex_fav_teams", JSON.stringify(favoriteTeams));
  localStorage.setItem("apex_fav_drivers", JSON.stringify(favoriteDrivers));
  localStorage.setItem("apex_fav_filter", String(favFilterActive));
}

function loadSelectedDrivers() {
  try {
    const raw = localStorage.getItem("apex_selected_drivers");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    }
  } catch {}
  return [];
}

function saveSelectedDrivers() {
  localStorage.setItem("apex_selected_drivers", JSON.stringify(selectedDrivers));
}

function loadCols(sessionType) {
  try {
    const raw = localStorage.getItem(`apex_cols_v3_${sessionType}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch {}
  return [...PRESETS.balanced];
}

function saveCols(sessionType, cols) {
  localStorage.setItem(`apex_cols_v3_${sessionType}`, JSON.stringify(cols));
}

function getColDef(id) {
  return ALL_COLUMNS.find((c) => c.id === id) || { id, label: id.toUpperCase(), min: 64, fr: 1.0 };
}

function getColWidthExpr(col) {
  return `minmax(${col.min}px, ${col.fr}fr)`;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function contrastText(hex) {
  const clean = String(hex || "64748b").replace("#", "");
  if (clean.length !== 6) return "#ffffff";
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum > 152 ? "#090d16" : "#ffffff";
}

function canonTeamKey(teamName) {
  const t = String(teamName || "").toLowerCase().trim();
  if (!t) return "";
  if (t.includes("racing bulls") || t.startsWith("rb ") || t === "rb" || t.includes("vcarb") || t.includes("visa cash")) return "racing bulls";
  if (t.includes("alphatauri") || t.includes("alpha tauri")) return "alphatauri";
  if (t.includes("red bull")) return "red bull";
  if (t.includes("ferrari")) return "ferrari";
  if (t.includes("mercedes")) return "mercedes";
  if (t.includes("mclaren")) return "mclaren";
  if (t.includes("alpine")) return "alpine";
  if (t.includes("haas")) return "haas";
  if (t.includes("alfa romeo")) return "alfaromeo";
  if (t.includes("sauber") || t.includes("stake")) return "kicksauber";
  if (t.includes("audi")) return "audi";
  if (t.includes("williams")) return "williams";
  if (t.includes("aston")) return "aston martin";
  if (t.includes("cadillac")) return "cadillac";
  return t;
}

function teamColorByTla(tla) {
  const d = (state?.drivers || []).find((x) => x.tla === tla);
  return d?.teamColour || "475569";
}

function teamLogoSvg(teamName, surface = "pill", bgHex = null, size = 15) {
  const key = canonTeamKey(teamName);
  const isLightBg = surface === "pill" && bgHex && contrastText(bgHex) === "#090d16";

  let file = "";
  let cls = "";

  switch (key) {
    case "ferrari":
      file = "ferrari.png";
      break;
    case "red bull":
      file = "redbull.png";
      break;
    case "kicksauber":
      file = "kicksauber.png";
      break;
    case "haas":
      file = "haas.png";
      break;
    case "mclaren":
      if (surface === "dark") {
        file = "mclaren.png";
      } else {
        file = "mclaren-white.png";
        if (isLightBg) cls = "logo-dark";
      }
      break;
    case "alpine":
      if (surface === "dark") {
        file = "alpine.png";
      } else {
        file = "alpine-white.png";
        if (isLightBg) cls = "logo-dark";
      }
      break;
    case "mercedes":
      file = isLightBg ? "mercedes.png" : "mercedes-white.png";
      break;
    case "aston martin":
      file = isLightBg ? "astonmartin.png" : "astonmartin-white.png";
      break;
    case "audi":
      file = isLightBg ? "audi.png" : "audi-white.png";
      break;
    case "cadillac":
      file = isLightBg ? "cadillac.png" : "cadillac-white.png";
      break;
    case "williams":
      file = (surface === "pill" && isLightBg) ? "williams.png" : "williams-white.png";
      break;
    case "racing bulls":
      file = (surface === "pill" && isLightBg) ? "racingbulls.png" : "racingbulls-white.png";
      break;
    case "alphatauri":
      file = "alphatauri.png";
      if (!isLightBg) cls = "logo-white";
      break;
    case "alfaromeo":
      file = "alfaromeo.svg";
      if (!isLightBg) cls = "logo-white";
      break;
    default:
      return `<span class="team-logo" style="width:${size}px;height:${size}px"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="currentColor"/></svg></span>`;
  }

  return `<span class="team-logo" style="width:${size}px;height:${size}px"><img src="/logos/${file}" alt="${esc(teamName)}" class="team-logo-img ${cls}" /></span>`;
}

function fmtLapTime(sec) {
  if (!sec || !Number.isFinite(sec)) return "–";
  const m = Math.floor(sec / 60);
  const r = (sec - m * 60).toFixed(3).padStart(6, "0");
  return m > 0 ? `${m}:${r}` : r;
}

function getAudioCtx() {
  try {
    if (!sharedAudioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) sharedAudioCtx = new Ctx();
    }
    if (sharedAudioCtx && sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

["pointerdown", "keydown"].forEach((evt) => {
  window.addEventListener(evt, () => getAudioCtx(), { once: true, passive: true });
});

function syncSoundButtons() {
  const hdr = document.getElementById("soundHeaderBtn");
  if (hdr) {
    hdr.classList.toggle("on", soundAlerts);
    hdr.classList.toggle("muted", !soundAlerts);
    hdr.title = soundAlerts
      ? "Flag, VSC & Safety Car Sound Alerts: ON (Click to mute)"
      : "Flag, VSC & Safety Car Sound Alerts: MUTED (Click to enable)";
    hdr.innerHTML = soundAlerts
      ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>`
      : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`;
  }
  const tog = document.getElementById("soundToggle");
  if (tog) tog.textContent = `Alerts: ${soundAlerts ? "ON" : "OFF"}`;
}

const SOUND_PROFILES = {
  red: { wave: "sawtooth", gain: 0.085, notes: [[880, 0, 0.14], [659, 0.16, 0.14], [523, 0.32, 0.16], [880, 0.52, 0.18]] },
  sc: { wave: "triangle", gain: 0.11, notes: [[659, 0, 0.12], [880, 0.14, 0.14], [659, 0.32, 0.12], [880, 0.46, 0.2]] },
  vsc: { wave: "triangle", gain: 0.1, notes: [[740, 0, 0.1], [988, 0.12, 0.14], [740, 0.3, 0.1], [988, 0.42, 0.18]] },
  double_yellow: { wave: "triangle", gain: 0.095, notes: [[784, 0, 0.09], [784, 0.13, 0.09], [932, 0.26, 0.15]] },
  yellow: { wave: "triangle", gain: 0.09, notes: [[784, 0, 0.1], [784, 0.14, 0.14]] },
  green: { wave: "sine", gain: 0.1, notes: [[587, 0, 0.11], [880, 0.12, 0.2]] },
  blue: { wave: "sine", gain: 0.075, notes: [[1046, 0, 0.09], [1318, 0.1, 0.13]] },
  bw: { wave: "triangle", gain: 0.095, notes: [[523, 0, 0.12], [392, 0.14, 0.2]] },
  black_orange: { wave: "sawtooth", gain: 0.075, notes: [[440, 0, 0.13], [330, 0.15, 0.16], [440, 0.33, 0.18]] },
  black: { wave: "sawtooth", gain: 0.08, notes: [[392, 0, 0.16], [294, 0.18, 0.24]] },
  chequered: { wave: "triangle", gain: 0.1, notes: [[523, 0, 0.1], [659, 0.11, 0.1], [784, 0.22, 0.1], [1046, 0.34, 0.26]] },
};

function playFlagSound(alertType = "yellow") {
  if (!soundAlerts) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const prof = SOUND_PROFILES[alertType] || SOUND_PROFILES.yellow;
  const base = ctx.currentTime + 0.01;
  for (const [freq, offset, dur] of prof.notes) {
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = prof.wave;
      osc.frequency.setValueAtTime(freq, base + offset);
      gain.gain.setValueAtTime(0.001, base + offset);
      gain.gain.linearRampToValueAtTime(prof.gain, base + offset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0008, base + offset + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(base + offset);
      osc.stop(base + offset + dur + 0.02);
    } catch {}
  }
}

function beepAlert(type = "yellow") {
  playFlagSound(type);
}

function classifyFlagAlert(m) {
  if (!m) return null;
  const upper = String(m.message || "").toUpperCase();
  const flag = String(m.flag || "").toUpperCase();
  const cat = String(m.category || "").toUpperCase();

  if (upper.includes("VIRTUAL SAFETY CAR") || /\bVSC\b/.test(upper)) {
    const ending = upper.includes("ENDING");
    return {
      type: "vsc",
      swatchText: "VSC",
      title: ending ? "VSC ENDING" : "VIRTUAL SAFETY CAR",
      durationMs: 8500,
    };
  }
  if (upper.includes("SAFETY CAR") || cat === "SAFETYCAR") {
    const inLap = upper.includes("IN THIS LAP") || upper.includes("ENDING");
    return {
      type: "sc",
      swatchText: "SC",
      title: inLap ? "SAFETY CAR IN" : "SAFETY CAR DEPLOYED",
      durationMs: 9000,
    };
  }
  if (flag === "RED" || upper.includes("RED FLAG") || upper.includes("SESSION SUSPENDED")) {
    return { type: "red", swatchText: "RED", title: "RED FLAG", durationMs: 9500 };
  }
  if (flag === "CHEQUERED" || upper.includes("CHEQUERED")) {
    return { type: "chequered", swatchText: "", title: "CHEQUERED FLAG", durationMs: 9000 };
  }
  if (flag === "BLACK AND WHITE" || upper.includes("BLACK AND WHITE")) {
    return { type: "bw", swatchText: "B/W", title: "BLACK & WHITE FLAG", durationMs: 7500 };
  }
  if (flag === "BLACK AND ORANGE" || upper.includes("BLACK AND ORANGE")) {
    return { type: "black_orange", swatchText: "B/O", title: "BLACK & ORANGE FLAG", durationMs: 8000 };
  }
  if (flag === "BLACK" || upper.includes("BLACK FLAG") || upper.includes("DISQUALIFIED")) {
    return { type: "black", swatchText: "BLK", title: "BLACK FLAG", durationMs: 8500 };
  }
  if (flag === "DOUBLE YELLOW" || upper.includes("DOUBLE YELLOW")) {
    return { type: "double_yellow", swatchText: "2×Y", title: "DOUBLE YELLOW FLAG", durationMs: 7500 };
  }
  if (flag === "YELLOW" || upper.includes("YELLOW FLAG") || upper.includes("YELLOW IN")) {
    return { type: "yellow", swatchText: "YEL", title: "YELLOW FLAG", durationMs: 6800 };
  }
  if (flag === "BLUE" || upper.includes("BLUE FLAG")) {
    return { type: "blue", swatchText: "BLU", title: "BLUE FLAG", durationMs: 5500 };
  }
  if (flag === "GREEN" || flag === "CLEAR" || upper.includes("GREEN FLAG") || upper.includes("GREEN LIGHT") || upper.includes("TRACK CLEAR")) {
    return { type: "green", swatchText: "GRN", title: "GREEN FLAG", durationMs: 6000 };
  }
  return null;
}

function pushLiveAlert({ type, swatchText, title, message, lap, istTime, durationMs = 7000 }) {
  const stack = document.getElementById("liveAlertStack");
  if (!stack) return;

  playFlagSound(type);

  const card = document.createElement("div");
  card.className = `live-alert-card alert-${type}`;
  card.style.setProperty("--alert-dur", `${durationMs}ms`);
  const metaParts = [];
  if (lap) metaParts.push(`L${lap}`);
  if (istTime) metaParts.push(istTime);
  const metaTxt = metaParts.join(" · ");

  card.innerHTML = `
    <div class="alert-flag-swatch swatch-${type}">${esc(swatchText || "")}</div>
    <div class="alert-body">
      <div class="alert-head-row">
        <span class="alert-title">${esc(title)}</span>
        ${metaTxt ? `<span class="alert-meta mono">${esc(metaTxt)}</span>` : ""}
      </div>
      <div class="alert-msg">${esc(message)}</div>
    </div>
    <button class="alert-dismiss" type="button" title="Dismiss">✕</button>
    <div class="alert-timer-bar"></div>
  `;

  const removeCard = () => {
    if (!card.parentNode) return;
    card.classList.add("leaving");
    setTimeout(() => card.remove(), 240);
  };
  card.querySelector(".alert-dismiss")?.addEventListener("click", removeCard);

  stack.prepend(card);
  while (stack.children.length > 4) {
    stack.lastElementChild?.remove();
  }
  setTimeout(removeCard, durationMs);
}

function rcAlertKey(m) {
  return `${m.utc || ""}|${m.lap || ""}|${m.message || ""}`;
}

function processLiveFlagAlerts(stCode, ts) {
  const sess = state?.session || {};
  const rp = state?.replay || {};
  const ctxSig = `${state?.mode || "live"}:${sess.sessionKey || ""}:${rp.sessionLabel || ""}`;

  if (ctxSig !== alertContextSig) {
    alertContextSig = ctxSig;
    alertsPrimed = false;
    seenRcAlertKeys.clear();
    lastTrackStatus = null;
  }

  const rcList = state?.raceControl || [];
  // First state packet for a session/replay primes the baseline silently so history isn't spammed
  if (!alertsPrimed) {
    for (const m of rcList) seenRcAlertKeys.add(rcAlertKey(m));
    lastTrackStatus = stCode;
    alertsPrimed = true;
    return;
  }

  const now = Date.now();
  // rcList is newest-first; scan oldest->newest for unseen flag / SC / VSC items
  const newFlagItems = [];
  for (let i = rcList.length - 1; i >= 0; i--) {
    const m = rcList[i];
    const key = rcAlertKey(m);
    if (seenRcAlertKeys.has(key)) continue;
    seenRcAlertKeys.add(key);
    const info = classifyFlagAlert(m);
    if (info) newFlagItems.push({ m, info });
  }

  // If user scrubbed replay cursor by many laps at once (>4 new alerts in one frame), don't flood
  if (newFlagItems.length <= 4) {
    for (const { m, info } of newFlagItems) {
      recentAlertCategoryAt[info.type] = now;
      pushLiveAlert({
        type: info.type,
        swatchText: info.swatchText,
        title: info.title,
        message: m.message,
        lap: m.lap || sess.currentLap,
        istTime: m.istTime || "",
        durationMs: info.durationMs,
      });
    }
  }

  // TrackStatus fallback / transition detection (Yellow, SC, VSC, Red, Green recovery)
  if (lastTrackStatus !== null && stCode !== lastTrackStatus) {
    let tsAlert = null;
    if (stCode === "2") {
      tsAlert = { type: "yellow", swatchText: "YEL", title: "YELLOW FLAG", message: ts.message || "Track sector under yellow flag caution", durationMs: 6800 };
    } else if (stCode === "4") {
      tsAlert = { type: "sc", swatchText: "SC", title: "SAFETY CAR DEPLOYED", message: ts.message || "Safety Car on track", durationMs: 9000 };
    } else if (stCode === "6" || stCode === "7") {
      const ending = stCode === "7";
      tsAlert = { type: "vsc", swatchText: "VSC", title: ending ? "VSC ENDING" : "VIRTUAL SAFETY CAR", message: ts.message || (ending ? "Virtual Safety Car ending" : "Virtual Safety Car deployed"), durationMs: 8500 };
    } else if (stCode === "5") {
      tsAlert = { type: "red", swatchText: "RED", title: "RED FLAG", message: ts.message || "Session suspended", durationMs: 9500 };
    } else if (stCode === "1" && lastTrackStatus !== "1") {
      tsAlert = { type: "green", swatchText: "GRN", title: "GREEN FLAG — TRACK CLEAR", message: ts.message || "Racing resumed · Track Clear", durationMs: 6000 };
    }

    if (tsAlert) {
      const prevAt = recentAlertCategoryAt[tsAlert.type] || 0;
      if (now - prevAt > 3500) {
        recentAlertCategoryAt[tsAlert.type] = now;
        pushLiveAlert({
          ...tsAlert,
          lap: sess.currentLap || rp.currentLap || "",
          istTime: "",
        });
      }
    }
  }
  lastTrackStatus = stCode;
}

function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state" && msg.data) {
      const prevType = state?.session?.sessionType;
      state = msg.data;
      if (state.session?.sessionType && state.session.sessionType !== prevType) {
        activeCols = loadCols(state.session.sessionType);
      }
      render();
    }
  };
  ws.onclose = () => setTimeout(connectWS, 1500);
}

function isFavTeam(teamName) {
  const k = canonTeamKey(teamName);
  return Boolean(k && favoriteTeams.includes(k));
}

function isFavDriverTla(tla) {
  const t = String(tla || "").trim().toUpperCase();
  return Boolean(t && favoriteDrivers.includes(t));
}

function isMatchedByFavs(d) {
  return isFavDriverTla(d?.tla) || isFavTeam(d?.teamName || d?.team);
}

function showFavToast(msg) {
  const modalOpen = !document.getElementById("favsModal")?.classList.contains("hidden");
  const el = document.getElementById(modalOpen ? "favLimitToast" : "globalToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(favToastTimer);
  favToastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
}

function toggleFavoriteTeam(teamKey) {
  teamKey = canonTeamKey(teamKey);
  if (!teamKey) return;
  if (favoriteTeams.includes(teamKey)) {
    favoriteTeams = favoriteTeams.filter((k) => k !== teamKey);
  } else {
    if (favoriteTeams.length >= MAX_FAV_TEAMS) {
      showFavToast(`Max ${MAX_FAV_TEAMS} favorite teams allowed — deselect a team first.`);
      return;
    }
    favoriteTeams = [...favoriteTeams, teamKey];
  }
  saveFavorites();
  refreshFavoritesViews();
}

function toggleFavoriteDriver(tla) {
  tla = String(tla || "").trim().toUpperCase();
  if (!tla) return;
  if (favoriteDrivers.includes(tla)) {
    favoriteDrivers = favoriteDrivers.filter((x) => x !== tla);
  } else {
    if (favoriteDrivers.length >= MAX_FAV_DRIVERS) {
      showFavToast(`Max ${MAX_FAV_DRIVERS} favorite drivers allowed (6–8 recommended).`);
      return;
    }
    favoriteDrivers = [...favoriteDrivers, tla];
  }
  saveFavorites();
  refreshFavoritesViews();
}

function getMatchedFavDriverNums() {
  const drivers = state?.drivers || [];
  const matched = drivers.filter((d) => isMatchedByFavs(d)).map((d) => d.racingNumber);
  return matched;
}

function updateFavBadges() {
  const badge = document.getElementById("favsCountBadge");
  if (badge) badge.textContent = `${favoriteTeams.length}T · ${favoriteDrivers.length}D`;

  const filterBtn = document.getElementById("favFilterBtn");
  const hasFavs = favoriteTeams.length > 0 || favoriteDrivers.length > 0;
  if (filterBtn) {
    filterBtn.classList.toggle("active", favFilterActive && hasFavs);
    const matchedCnt = state ? getMatchedFavDriverNums().length : favoriteDrivers.length;
    filterBtn.textContent = hasFavs ? `★ FAVS (${matchedCnt})` : "★ FAVS";
  }

  const tabBadge = document.getElementById("favsTabBadge");
  if (tabBadge) {
    tabBadge.textContent = favoriteTeams.length + favoriteDrivers.length;
  }
}

function refreshFavoritesViews() {
  updateFavBadges();
  if (!document.getElementById("favsModal")?.classList.contains("hidden")) {
    renderFavsModal();
  }
  if (state) {
    renderSelectionViews();
    renderFavsLookup();
    renderStandings();
  }
}

function toggleDriverSelection(num) {
  num = String(num);
  if (selectedDrivers.includes(num)) {
    selectedDrivers = selectedDrivers.filter((x) => x !== num);
  } else {
    selectedDrivers = [...selectedDrivers, num];
  }
  saveSelectedDrivers();
  renderSelectionViews();
}

function renderSelectionViews() {
  updateFavBadges();
  renderTower();
  renderTrackMap();
  renderLapChart();
  renderCompareTab();
  renderDriverDropdown();
  if (typeof renderActiveFullView === "function") renderActiveFullView();
}

function render() {
  if (!state) return;

  const connPill = document.getElementById("connPill");
  const connLabel = document.getElementById("connLabel");
  connPill.classList.remove("live", "replay");
  if (state.mode === "replay") {
    connPill.classList.add("replay");
    connLabel.textContent = "REPLAY";
  } else if (state.connectionStatus === "connected") {
    connPill.classList.add("live");
    connLabel.textContent = state.session?.sessionStatus === "Finalised" ? "FINALISED" : "LIVE";
  } else {
    connLabel.textContent = (state.connectionStatus || "CONNECTING").toUpperCase();
  }

  const sess = state.session || {};
  document.getElementById("sessionCountry").textContent = sess.countryCode || "F1";
  document.getElementById("sessionTitle").textContent = sess.name || "Formula 1 Grand Prix";
  document.getElementById("sessionType").textContent = sess.sessionName || sess.sessionType || "RACE";
  document.getElementById("lapCounter").textContent = sess.totalLaps ? `${sess.currentLap} / ${sess.totalLaps}` : (sess.remainingTime || "--");
  document.getElementById("pitLossTag").textContent = `${Number(state.pitLoss || 22).toFixed(1)}s`;

  const ts = state.trackStatus || {};
  const tPill = document.getElementById("trackStatusPill");
  const tTxt = document.getElementById("trackStatusText");
  tPill.className = "track-pill";
  const stCode = String(ts.status || "1");
  if (stCode === "1") {
    tPill.classList.add("status-clear");
    tTxt.textContent = "TRACK CLEAR";
  } else if (stCode === "2") {
    tPill.classList.add("status-yellow");
    tTxt.textContent = "YELLOW FLAG";
  } else if (stCode === "4" || stCode === "6" || stCode === "7") {
    tPill.classList.add("status-sc");
    tTxt.textContent = stCode === "4" ? "SAFETY CAR" : "VIRTUAL SC";
  } else if (stCode === "5") {
    tPill.classList.add("status-red");
    tTxt.textContent = "RED FLAG";
  } else {
    tPill.classList.add("status-yellow");
    tTxt.textContent = (ts.message || "CAUTION").toUpperCase();
  }
  processLiveFlagAlerts(stCode, ts);

  const w = state.weather || {};
  document.getElementById("wTrack").textContent = w.trackTemp ? `${w.trackTemp}°` : "--°";
  document.getElementById("wAir").textContent = w.airTemp ? `${w.airTemp}°` : "--°";
  document.getElementById("wHum").textContent = w.humidity ? `${w.humidity}%` : "--%";
  document.getElementById("wWind").textContent = w.windSpeed ? `${w.windSpeed}m/s` : "--";

  const rp = state.replay || {};
  const rpBar = document.getElementById("replayBar");
  const hero = document.getElementById("heroPitwall");
  if (state.mode === "replay" && rp.active) {
    rpBar.classList.remove("hidden");
    hero.classList.add("with-replay");
    document.getElementById("replayLabel").textContent = rp.sessionLabel || "Archive Session";
    document.getElementById("rpPlayPause").textContent = rp.playing ? "PAUSE" : "PLAY";
    document.getElementById("rpLapText").textContent = `L${rp.currentLap || 1}`;
    document.getElementById("rpTotalText").textContent = `L${rp.totalLaps || "--"}`;
    document.getElementById("rpSlider").value = Math.round((rp.progress || 0) * 100);
    document.querySelectorAll(".speed-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.speed) === Number(rp.speed));
    });
  } else {
    rpBar.classList.add("hidden");
    hero.classList.remove("with-replay");
  }

  renderSelectionViews();
  renderFavsLookup();
  renderBattles();
  renderRaceControl();
  renderStandings();
  renderRadio();
}

function renderTower() {
  const allDrivers = state.drivers || [];
  const hasFavs = favoriteTeams.length > 0 || favoriteDrivers.length > 0;
  const filteringFavs = favFilterActive && hasFavs;
  const drivers = filteringFavs ? allDrivers.filter((d) => isMatchedByFavs(d)) : allDrivers;

  document.getElementById("gridCountHint").textContent = filteringFavs
    ? `${drivers.length} / ${allDrivers.length} FAVS`
    : `${allDrivers.length} CARS`;

  const selPill = document.getElementById("selStatusPill");
  if (selectedDrivers.length > 0) {
    selPill.classList.remove("hidden");
    document.getElementById("selStatusTxt").textContent = `${selectedDrivers.length} selected`;
  } else {
    selPill.classList.add("hidden");
  }

  const colDefs = activeCols.map((id) => getColDef(id));
  const template = colDefs.map(getColWidthExpr).join(" ");
  const minGridWidth = colDefs.reduce((acc, c) => acc + c.min, 0) + Math.max(0, colDefs.length - 1) * 5 + 20;
  const thead = document.getElementById("towerHead");
  const pRow = document.getElementById("towerPurpleRow");
  const tbody = document.getElementById("towerBody");

  thead.style.gridTemplateColumns = template;
  thead.style.minWidth = `${minGridWidth}px`;
  thead.innerHTML = colDefs.map((c) => `<div>${esc(c.label)}</div>`).join("");

  // Purple best sector header row aligned with BEST LAP and S1 / S2 / S3 columns
  const obs = state.overallBestSectors || [];
  const holders = state.overallBestSectorHolders || [];
  const hasBestCol = activeCols.includes("bestLap");
  pRow.style.gridTemplateColumns = template;
  pRow.style.minWidth = `${minGridWidth}px`;
  tbody.style.minWidth = `${minGridWidth}px`;
  pRow.innerHTML = activeCols.map((id) => {
    if (id === "s1") {
      return `<div class="purple-cell mono"><span class="purple-tla">${esc(holders[0] || "S1 BEST")}</span><span class="purple-val">${esc(obs[0] || "–")}</span></div>`;
    }
    if (id === "s2") {
      return `<div class="purple-cell mono"><span class="purple-tla">${esc(holders[1] || "S2 BEST")}</span><span class="purple-val">${esc(obs[1] || "–")}</span></div>`;
    }
    if (id === "s3") {
      return `<div class="purple-cell mono"><span class="purple-tla">${esc(holders[2] || "S3 BEST")}</span><span class="purple-val">${esc(obs[2] || "–")}</span></div>`;
    }
    if (((hasBestCol && id === "bestLap") || (!hasBestCol && id === "lastLap")) && state.overallBestLap) {
      return `<div class="purple-cell mono"><span class="purple-tla">SESSION</span><span class="purple-val">${esc(state.overallBestLap)}</span></div>`;
    }
    return `<div></div>`;
  }).join("");

  if (!allDrivers.length) {
    tbody.innerHTML = `<div class="empty-state">Waiting for F1 timing data… or click <b>REPLAY / ARCHIVE</b> to watch any 2023–2026 Grand Prix.</div>`;
    return;
  }

  if (!drivers.length && filteringFavs) {
    tbody.innerHTML = `<div class="empty-state">No drivers in this session match your selected favorites. <button class="btn-sm" id="clearTowerFavFilterBtn" type="button">Show All Cars</button></div>`;
    document.getElementById("clearTowerFavFilterBtn")?.addEventListener("click", () => {
      favFilterActive = false;
      saveFavorites();
      refreshFavoritesViews();
    });
    return;
  }

  tbody.innerHTML = drivers.map((d) => {
    const color = `#${d.teamColour || "64748b"}`;
    const isSel = selectedDrivers.includes(d.racingNumber);
    const isFav = isMatchedByFavs(d);
    const podCls = d.position === 1 ? "p1" : (d.position === 2 ? "p2" : (d.position === 3 ? "p3" : ""));
    const cells = activeCols.map((cid) => renderCell(cid, d)).join("");
    return `<div class="driver-row ${podCls} ${isSel ? "selected" : ""} ${isFav ? "is-fav" : ""} ${d.retired ? "retired" : ""}" data-num="${esc(d.racingNumber)}" style="grid-template-columns:${template}; --team-color:${color}">${cells}</div>`;
  }).join("");

  tbody.querySelectorAll(".driver-row").forEach((row) => {
    row.addEventListener("click", () => toggleDriverSelection(row.dataset.num));
  });
}

function renderSectorCell(d, idx) {
  const s = (d.lastSectors || [])[idx] || {};
  if (s.overallFastest) return `<div class="cell mono sec-val"><span class="time-oa-pill">${esc(s.value || "–")}</span></div>`;
  if (s.personalFastest) return `<div class="cell mono sec-val"><span class="time-pb-pill">${esc(s.value || "–")}</span></div>`;
  return `<div class="cell mono sec-val time-dim">${esc(s.value || "–")}</div>`;
}

function renderCell(cid, d) {
  switch (cid) {
    case "pos": {
      if (d.posDelta > 0) return `<div class="cell cell-pos"><span class="pos-delta-pill up mono">+${d.posDelta}</span></div>`;
      if (d.posDelta < 0) return `<div class="cell cell-pos"><span class="pos-delta-pill down mono">-${Math.abs(d.posDelta)}</span></div>`;
      return `<div class="cell cell-pos"><span class="pos-delta-pill flat mono">–</span></div>`;
    }
    case "driver": {
      const bg = `#${d.teamColour || "475569"}`;
      const fg = contrastText(d.teamColour);
      const logo = teamLogoSvg(d.teamName, "pill", d.teamColour, 14);
      const star = isMatchedByFavs(d) ? `<span class="dp-fav-star" title="Favorite">★</span>` : "";
      let tags = "";
      if (d.inPit) tags += `<span class="drv-tag tag-pit">PIT</span>`;
      else if (d.retired) tags += `<span class="drv-tag tag-out">OUT</span>`;
      return `<div class="cell cell-driver"><div class="driver-pill" style="background:${bg}; color:${fg}"><span class="dp-pos mono">${d.position < 99 ? d.position : "–"}</span>${logo}<span class="dp-tla">${esc(d.tla)}</span>${star}${tags}</div></div>`;
    }
    case "gap":
      return `<div class="cell mono">${d.retired ? "DNF" : esc(d.gap || "–")}</div>`;
    case "interval": {
      const drs = d.intervalSec !== null && d.intervalSec < 1.0 && d.position > 1 && !d.retired;
      if (drs) return `<div class="cell mono"><span class="int-drs">${esc(d.interval || "–")}</span></div>`;
      if (d.catching && d.position > 1 && !d.retired) return `<div class="cell mono"><span class="gap-pill-green">${esc(d.interval || "–")}</span></div>`;
      return `<div class="cell mono">${esc(d.interval || "–")}</div>`;
    }
    case "tyre": {
      const comp = (d.tyre?.compound || "UNKNOWN").toUpperCase();
      const letter = TYRE_LETTER[comp] || "?";
      const age = d.tyre?.totalLaps ?? 0;
      return `<div class="cell cell-tyre"><span class="tyre-ring tyre-${comp}">${letter}</span><span class="tyre-age mono">${age}L</span></div>`;
    }
    case "stints": {
      const dots = (d.stints || []).map((s) => `<span class="stint-dot" style="background:${TYRE_COLOR[s.compound] || "#64748b"}" title="${s.compound} (${s.totalLaps}L)"></span>`).join("");
      return `<div class="cell"><div class="stint-dots">${dots || "–"}</div></div>`;
    }
    case "lastLap": {
      if (d.lastLapOA) return `<div class="cell mono"><span class="time-oa-pill">${esc(d.lastLap || "–")}</span></div>`;
      if (d.lastLapPB) return `<div class="cell mono"><span class="time-pb-pill">${esc(d.lastLap || "–")}</span></div>`;
      return `<div class="cell mono">${esc(d.lastLap || "–")}</div>`;
    }
    case "bestLap": {
      if (d.bestLapOA) return `<div class="cell mono"><span class="time-oa-pill">${esc(d.bestLap || "–")}</span></div>`;
      return `<div class="cell mono">${esc(d.bestLap || "–")}</div>`;
    }
    case "s1": return renderSectorCell(d, 0);
    case "s2": return renderSectorCell(d, 1);
    case "s3": return renderSectorCell(d, 2);
    case "bestSectors": {
      const secs = (d.bestSectors || []).map((s) => `<span class="sec-val mono ${s.overallFastest ? "time-oa" : "time-dim"}">${esc(s.value || "–")}</span>`).join("");
      return `<div class="cell sectors-group">${secs}</div>`;
    }
    case "ifPit":
      return `<div class="cell ifpit-pill mono"><b>${esc(d.ifPitPos || "–")}</b> <span>${esc(d.ifPitGap || "")}</span></div>`;
    case "pred":
      return `<div class="cell mono">P${d.predictedPos || d.position}</div>`;
    case "potentialLap":
      return `<div class="cell mono time-dim">${esc(d.potentialLap || "–")}</div>`;
    case "potentialDiff":
      return `<div class="cell mono time-dim">${esc(d.potentialDiff || "–")}</div>`;
    case "pits":
      return `<div class="cell mono time-dim">${d.numberOfPits ?? 0}</div>`;
    case "laps":
      return `<div class="cell mono time-dim">${d.numberOfLaps ?? 0}</div>`;
    case "topSpeed":
      return `<div class="cell mono time-dim">${d.topSpeed || "–"}</div>`;
    case "bestSpeeds":
      return `<div class="cell mono time-dim">${d.bestSpeedST || "–"}/${d.bestSpeedFL || "–"}</div>`;
    case "trackLimits":
      return `<div class="cell mono ${d.trackLimits >= 3 ? "time-oa" : "time-dim"}">${d.trackLimits || 0}</div>`;
    default:
      return `<div class="cell">–</div>`;
  }
}

function _pointAtT(pts, ts, targetT) {
  const n = pts.length;
  if (!n) return [500, 270];
  const t = ((targetT % 1) + 1) % 1;
  for (let i = 1; i < n; i++) {
    if (ts[i] >= t) {
      const t0 = ts[i - 1], t1 = ts[i];
      const frac = (t - t0) / Math.max(1e-6, t1 - t0);
      return [
        pts[i - 1][0] + frac * (pts[i][0] - pts[i - 1][0]),
        pts[i - 1][1] + frac * (pts[i][1] - pts[i - 1][1]),
      ];
    }
  }
  const t0 = ts[n - 1];
  const frac = (t - t0) / Math.max(1e-6, 1.0 - t0);
  return [
    pts[n - 1][0] + frac * (pts[0][0] - pts[n - 1][0]),
    pts[n - 1][1] + frac * (pts[0][1] - pts[n - 1][1]),
  ];
}

function _tangentAtT(pts, ts, targetT) {
  const pA = _pointAtT(pts, ts, targetT - 0.008);
  const pB = _pointAtT(pts, ts, targetT + 0.008);
  const dx = pB[0] - pA[0], dy = pB[1] - pA[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  return [dx / len, dy / len];
}

function computePitGarages(tm) {
  const pts = tm?.points || [];
  const pitPts = tm?.pitLane?.points || [];
  if (!pts.length || pitPts.length < 4) return null;

  const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const cy = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  const nearestTrackPt = (qx, qy) => {
    let best = pts[0], bestD = Infinity;
    for (const p of pts) {
      const d = Math.hypot(qx - p[0], qy - p[1]);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  };

  const m = pitPts.length;
  const i0 = Math.max(1, Math.floor(m * 0.22));
  const i1 = Math.min(m - 2, Math.ceil(m * 0.78));
  const pA = pitPts[i0], pB = pitPts[i1];
  const dx = pB[0] - pA[0], dy = pB[1] - pA[1];
  const segLen = Math.hypot(dx, dy);
  if (segLen < 12) return null;

  const tx = dx / segLen, ty = dy / segLen;
  const midX = (pA[0] + pB[0]) / 2, midY = (pA[1] + pB[1]) / 2;
  const nt = nearestTrackPt(midX, midY);
  let nx = midX - nt[0], ny = midY - nt[1];
  let nLen = Math.hypot(nx, ny);
  if (nLen < 2.5) {
    nx = -ty; ny = tx;
    if ((midX - cx) * nx + (midY - cy) * ny < 0) { nx = -nx; ny = -ny; }
    nLen = 1;
  } else {
    // Project onto perpendicular of pit straight so garage building aligns squarely with pit lane
    const perpX = -ty, perpY = tx;
    const dot = nx * perpX + ny * perpY;
    const sign = dot >= 0 ? 1 : -1;
    nx = perpX * sign;
    ny = perpY * sign;
    nLen = 1;
  }

  const garageCount = 10;
  const usableLen = segLen * 0.88;
  const bayW = usableLen / garageCount;
  const bayDepth = 9.5;
  const offsetDist = 11.5;
  const angleDeg = Math.atan2(ty, tx) * (180 / Math.PI);

  // Team colors palette for garage bays (derived from grid teams or canonical colors)
  const palette = ["#27F4D2", "#E80020", "#3671C6", "#FF8000", "#6692FF", "#0093CC", "#B6BABD", "#F50537", "#64C4FF", "#229971"];
  const bays = [];
  for (let i = 0; i < garageCount; i++) {
    const frac = -0.44 + ((i + 0.5) / garageCount) * 0.88;
    const bx = midX + tx * (frac * segLen) + nx * offsetDist;
    const by = midY + ty * (frac * segLen) + ny * offsetDist;
    bays.push({
      cx: bx,
      cy: by,
      w: Math.max(4, bayW - 1.4),
      h: bayDepth,
      color: palette[i % palette.length],
    });
  }

  const labelPos = [midX + nx * (offsetDist + 13.5), midY + ny * (offsetDist + 13.5)];
  return {
    midX,
    midY,
    tx,
    ty,
    nx,
    ny,
    usableLen,
    offsetDist,
    bayDepth,
    angleDeg,
    bays,
    labelPos,
    nearestTrackPt,
    cx,
    cy,
  };
}

function render2DTrackSvg(tm, els, opts = {}) {
  const { svgEl, haloPath, fgPath, garagesLayer, pitLayer, sectorsLayer, sfLayer, cornersLayer, carsLayer, emptyEl } = els;
  if (!tm || !tm.available || !tm.points || !tm.points.length) {
    emptyEl?.classList.remove("hidden");
    haloPath?.setAttribute("d", "");
    fgPath?.setAttribute("d", "");
    if (garagesLayer) garagesLayer.innerHTML = "";
    if (pitLayer) pitLayer.innerHTML = "";
    if (sectorsLayer) sectorsLayer.innerHTML = "";
    if (sfLayer) sfLayer.innerHTML = "";
    if (cornersLayer) cornersLayer.innerHTML = "";
    if (carsLayer) carsLayer.innerHTML = "";
    return null;
  }

  emptyEl?.classList.add("hidden");

  const pts = tm.points;
  const n = pts.length;
  const ts = (tm.t && tm.t.length === n) ? tm.t : pts.map((_, i) => i / n);
  const garages = computePitGarages(tm);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const expand = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const p of pts) expand(p[0], p[1]);
  for (const cn of (tm.corners || [])) expand(cn.x, cn.y);
  for (const p of (tm.pitLane?.points || [])) expand(p[0], p[1]);
  if (garages) {
    expand(garages.labelPos[0], garages.labelPos[1]);
    for (const b of garages.bays) expand(b.cx, b.cy);
  }
  if (tm.sfLine?.length === 4) {
    expand(tm.sfLine[0], tm.sfLine[1]);
    expand(tm.sfLine[2], tm.sfLine[3]);
  }

  let bbox = null;
  if (Number.isFinite(minX)) {
    const pad = opts.pad ?? 28;
    const vw = Math.max(100, (maxX - minX) + pad * 2);
    const vh = Math.max(80, (maxY - minY) + pad * 2);
    bbox = { x: minX - pad, y: minY - pad, w: vw, h: vh };
    if (!opts.preserveViewBox) {
      svgEl.setAttribute("viewBox", `${bbox.x.toFixed(1)} ${bbox.y.toFixed(1)} ${bbox.w.toFixed(1)} ${bbox.h.toFixed(1)}`);
    }
  } else if (tm.viewBox && !opts.preserveViewBox) {
    svgEl.setAttribute("viewBox", tm.viewBox);
  }

  const dStr = "M " + pts.map((p) => `${p[0]} ${p[1]}`).join(" L ") + " Z";
  haloPath?.setAttribute("d", dStr);
  fgPath?.setAttribute("d", dStr);

  // Sectors 1, 2, 3
  const splits = (Array.isArray(tm.sectorSplits) && tm.sectorSplits.length === 2)
    ? tm.sectorSplits
    : [0.333, 0.667];
  const t1 = Math.max(0.05, Math.min(0.85, Number(splits[0]) || 0.333));
  const t2 = Math.max(t1 + 0.05, Math.min(0.95, Number(splits[1]) || 0.667));
  const pS1 = _pointAtT(pts, ts, t1);
  const pS2 = _pointAtT(pts, ts, t2);

  const s1Pts = [pts[0]];
  const s2Pts = [pS1];
  const s3Pts = [pS2];
  for (let i = 1; i < n; i++) {
    if (ts[i] < t1) s1Pts.push(pts[i]);
    else if (ts[i] < t2) s2Pts.push(pts[i]);
    else s3Pts.push(pts[i]);
  }
  s1Pts.push(pS1);
  s2Pts.push(pS2);
  s3Pts.push(pts[0]);

  const toPath = (arr) => "M " + arr.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" L ");
  const cx = pts.reduce((a, p) => a + p[0], 0) / n;
  const cy = pts.reduce((a, p) => a + p[1], 0) / n;

  const sectorTick = (pt, tVal) => {
    const [tx, ty] = _tangentAtT(pts, ts, tVal);
    let nx = -ty, ny = tx;
    if ((pt[0] - cx) * nx + (pt[1] - cy) * ny < 0) { nx = -nx; ny = -ny; }
    return `<line class="sector-tick" x1="${(pt[0] - nx * 9).toFixed(1)}" y1="${(pt[1] - ny * 9).toFixed(1)}" x2="${(pt[0] + nx * 9).toFixed(1)}" y2="${(pt[1] + ny * 9).toFixed(1)}" />`;
  };
  const sectorBadge = (tMid, label, cls) => {
    const pt = _pointAtT(pts, ts, tMid);
    const [tx, ty] = _tangentAtT(pts, ts, tMid);
    let nx = -ty, ny = tx;
    if ((pt[0] - cx) * nx + (pt[1] - cy) * ny < 0) { nx = -nx; ny = -ny; }
    return `
      <g class="sector-badge ${cls}" transform="translate(${(pt[0] + nx * 18).toFixed(1)}, ${(pt[1] + ny * 18).toFixed(1)})">
        <rect x="-11" y="-7.5" width="22" height="15" rx="4" />
        <text y="0.5">${label}</text>
      </g>`;
  };

  if (sectorsLayer) {
    sectorsLayer.innerHTML = `
      <path class="sector-path sector-1" d="${toPath(s1Pts)}" />
      <path class="sector-path sector-2" d="${toPath(s2Pts)}" />
      <path class="sector-path sector-3" d="${toPath(s3Pts)}" />
      ${sectorTick(pS1, t1)}
      ${sectorTick(pS2, t2)}
      ${sectorBadge(t1 * 0.5, "S1", "sb-1")}
      ${sectorBadge((t1 + t2) * 0.5, "S2", "sb-2")}
      ${sectorBadge((t2 + 1.0) * 0.5, "S3", "sb-3")}
    `;
  }

  // Pit Garages Complex
  if (garagesLayer) {
    if (garages) {
      const apronX = garages.midX + garages.nx * (garages.offsetDist - 1);
      const apronY = garages.midY + garages.ny * (garages.offsetDist - 1);
      const baysSvg = garages.bays.map((b) => `
        <g transform="translate(${b.cx.toFixed(1)}, ${b.cy.toFixed(1)}) rotate(${garages.angleDeg.toFixed(1)})">
          <rect class="pit-garage-bay" x="${(-b.w / 2).toFixed(1)}" y="${(-b.h / 2).toFixed(1)}" width="${b.w.toFixed(1)}" height="${b.h.toFixed(1)}" rx="1.2" />
          <rect x="${(-b.w / 2 + 0.6).toFixed(1)}" y="${(-b.h / 2).toFixed(1)}" width="${Math.max(1, b.w - 1.2).toFixed(1)}" height="2.2" fill="${b.color}" opacity="0.9" />
        </g>`).join("");

      garagesLayer.innerHTML = `
        <g transform="translate(${apronX.toFixed(1)}, ${apronY.toFixed(1)}) rotate(${garages.angleDeg.toFixed(1)})">
          <rect class="pit-apron" x="${(-garages.usableLen / 2 - 4).toFixed(1)}" y="${(-garages.bayDepth / 2 - 4).toFixed(1)}" width="${(garages.usableLen + 8).toFixed(1)}" height="${(garages.bayDepth + 8).toFixed(1)}" rx="3" />
        </g>
        ${baysSvg}
        <g class="pit-badge pit-garage-lbl" transform="translate(${garages.labelPos[0].toFixed(1)}, ${garages.labelPos[1].toFixed(1)})">
          <rect x="-27" y="-6.5" width="54" height="13" rx="3" />
          <text y="0.5">PIT GARAGES</text>
        </g>
      `;
    } else {
      garagesLayer.innerHTML = "";
    }
  }

  // Pit Lane + Clear Entry & Exit Markers
  const pit = tm.pitLane;
  if (pitLayer) {
    if (pit && Array.isArray(pit.points) && pit.points.length >= 2) {
      const pitD = "M " + pit.points.map((p) => `${p[0]} ${p[1]}`).join(" L ");
      const entry = pit.entry || pit.points[0];
      const exit = pit.exit || pit.points[pit.points.length - 1];
      const pIn2 = pit.points[Math.min(2, pit.points.length - 1)];
      const pOutPrev = pit.points[Math.max(0, pit.points.length - 3)];
      const inAng = Math.atan2(pIn2[1] - entry[1], pIn2[0] - entry[0]) * (180 / Math.PI);
      const outAng = Math.atan2(exit[1] - pOutPrev[1], exit[0] - pOutPrev[0]) * (180 / Math.PI);

      const nearestTrackPt = garages ? garages.nearestTrackPt : ((qx, qy) => {
        let best = pts[0], bestD = Infinity;
        for (const p of pts) {
          const d = Math.hypot(qx - p[0], qy - p[1]);
          if (d < bestD) { bestD = d; best = p; }
        }
        return best;
      });
      const pitSideOffset = (pt, pPrev, pNext, dist) => {
        const nt = nearestTrackPt(pt[0], pt[1]);
        let dx = pt[0] - nt[0], dy = pt[1] - nt[1];
        let l = Math.hypot(dx, dy);
        if (l < 2.5 && pPrev && pNext) {
          const tx = pNext[0] - pPrev[0], ty = pNext[1] - pPrev[1];
          const tl = Math.max(1e-6, Math.hypot(tx, ty));
          dx = -ty / tl; dy = tx / tl;
          if ((pt[0] - cx) * dx + (pt[1] - cy) * dy < 0) { dx = -dx; dy = -dy; }
          l = 1;
        }
        return [pt[0] + (dx / Math.max(1e-6, l)) * dist, pt[1] + (dy / Math.max(1e-6, l)) * dist];
      };
      const [inLx, inLy] = pitSideOffset(entry, entry, pIn2, 20);
      const [outLx, outLy] = pitSideOffset(exit, pOutPrev, exit, 20);

      pitLayer.innerHTML = `
        <path class="pit-lane-road" d="${pitD}" />
        <path class="pit-lane-path" d="${pitD}" />
        <circle class="pit-dot pit-in" cx="${entry[0]}" cy="${entry[1]}" r="5.5" />
        <g transform="translate(${entry[0]}, ${entry[1]}) rotate(${inAng.toFixed(1)})">
          <polygon points="-2,-3.5 5,0 -2,3.5" fill="#0b1120" />
        </g>
        <g class="pit-badge pit-in-badge" transform="translate(${inLx.toFixed(1)}, ${inLy.toFixed(1)})">
          <rect x="-22" y="-7" width="44" height="14" rx="3.5" />
          <text y="0.5">PIT ENTRY</text>
        </g>
        <circle class="pit-dot pit-out" cx="${exit[0]}" cy="${exit[1]}" r="5.5" />
        <g transform="translate(${exit[0]}, ${exit[1]}) rotate(${outAng.toFixed(1)})">
          <polygon points="-2,-3.5 5,0 -2,3.5" fill="#0b1120" />
        </g>
        <g class="pit-badge pit-out-badge" transform="translate(${outLx.toFixed(1)}, ${outLy.toFixed(1)})">
          <rect x="-20" y="-7" width="40" height="14" rx="3.5" />
          <text y="0.5">PIT EXIT</text>
        </g>
      `;
    } else {
      pitLayer.innerHTML = "";
    }
  }

  // Start / Finish ("Start-Stop") Checkered Line + S/F badge + direction arrow
  if (sfLayer) {
    if (tm.sfLine && tm.sfLine.length === 4) {
      const [x1, y1, x2, y2] = tm.sfLine;
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const ang = Math.atan2(y2 - y1, x2 - x1) * (180 / Math.PI);
      const barLen = Math.max(24, Math.hypot(x2 - x1, y2 - y1));
      let nx = (x2 - x1) / Math.max(1e-6, Math.hypot(x2 - x1, y2 - y1));
      let ny = (y2 - y1) / Math.max(1e-6, Math.hypot(x2 - x1, y2 - y1));
      if (pit?.points?.length) {
        const pitMid = pit.points[Math.floor(pit.points.length * 0.45)];
        if ((pitMid[0] - mx) * nx + (pitMid[1] - my) * ny > 0) { nx = -nx; ny = -ny; }
      } else if ((mx - cx) * nx + (my - cy) * ny < 0) {
        nx = -nx; ny = -ny;
      }
      const bx = mx + nx * 24;
      const by = my + ny * 24;
      const [dtx, dty] = _tangentAtT(pts, ts, 0.015);
      const dirPt = _pointAtT(pts, ts, 0.015);
      const dirAng = Math.atan2(dty, dtx) * (180 / Math.PI);

      const sqCount = 6;
      const sqW = barLen / sqCount;
      let checks = "";
      for (let i = 0; i < sqCount; i++) {
        const cx0 = -barLen / 2 + i * sqW;
        checks += `<rect x="${cx0.toFixed(1)}" y="-4" width="${sqW.toFixed(1)}" height="4" fill="${i % 2 === 0 ? "#ffffff" : "#0f172a"}" />`;
        checks += `<rect x="${cx0.toFixed(1)}" y="0" width="${sqW.toFixed(1)}" height="4" fill="${i % 2 === 0 ? "#0f172a" : "#ffffff"}" />`;
      }

      sfLayer.innerHTML = `
        <g transform="translate(${mx.toFixed(1)}, ${my.toFixed(1)}) rotate(${ang.toFixed(1)})">
          <rect x="${(-barLen / 2 - 1.5).toFixed(1)}" y="-5.5" width="${(barLen + 3).toFixed(1)}" height="11" rx="2" fill="#dc002e" />
          ${checks}
        </g>
        <g transform="translate(${dirPt[0].toFixed(1)}, ${dirPt[1].toFixed(1)}) rotate(${dirAng.toFixed(1)})">
          <polygon class="sf-dir-arrow" points="-5,-5 6,0 -5,5 -2,0" />
        </g>
        <g class="sf-badge" transform="translate(${bx.toFixed(1)}, ${by.toFixed(1)})">
          <rect x="-13" y="-8" width="26" height="16" rx="4" />
          <text y="0.5">S/F</text>
        </g>
      `;
    } else {
      sfLayer.innerHTML = "";
    }
  }

  if (cornersLayer) {
    cornersLayer.innerHTML = (tm.corners || []).map((cn) => `
      <g transform="translate(${cn.x}, ${cn.y})">
        <circle class="turn-circle" r="9.5"></circle>
        <text class="turn-num">${cn.n}</text>
      </g>`).join("");
  }

  if (carsLayer) {
    const cars = [...(tm.cars || [])].sort((a, b) => b.position - a.position);
    const drvList = state?.drivers || [];
    carsLayer.innerHTML = cars.map((c) => {
      const isSel = selectedDrivers.includes(c.racingNumber);
      const fullDrv = drvList.find((d) => d.racingNumber === c.racingNumber) || c;
      const isFav = isMatchedByFavs(fullDrv);
      const r = isSel ? 11.5 : (opts.showAllLabels ? (c.position <= 3 ? 9.5 : 8) : (favFilterActive && isFav ? 10 : (c.position <= 3 ? 9 : 7.5)));
      const showLbl = opts.showAllLabels || isSel || (favFilterActive && isFav) || (selectedDrivers.length === 0 && !favFilterActive && c.position <= 3);
      return `
        <g class="car-marker ${isSel ? "selected" : ""} ${isFav ? "fav" : ""}" data-num="${esc(c.racingNumber)}" transform="translate(${c.x}, ${c.y})">
          <title>P${c.position} ${esc(c.tla)} (click to toggle selection)</title>
          <circle class="car-dot" r="${r}" fill="#${c.teamColour || "94a3b8"}" />
          ${showLbl ? `<text class="car-label ${opts.showAllLabels ? "car-label-sm" : ""}" x="12" y="4.5">${esc(c.tla)}</text>` : ""}
        </g>`;
    }).join("");

    carsLayer.querySelectorAll(".car-marker").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleDriverSelection(el.dataset.num);
      });
    });
  }

  return bbox;
}

window.computePitGarages = computePitGarages;
window.render2DTrackSvg = render2DTrackSvg;

function renderTrackMap() {
  render2DTrackSvg(state.trackMap || {}, {
    svgEl: document.getElementById("trackMapSvg"),
    haloPath: document.getElementById("trackOutlineHalo"),
    fgPath: document.getElementById("trackOutline"),
    garagesLayer: document.getElementById("mapGaragesLayer"),
    pitLayer: document.getElementById("mapPitLaneLayer"),
    sectorsLayer: document.getElementById("mapSectorsLayer"),
    sfLayer: document.getElementById("mapSfLayer"),
    cornersLayer: document.getElementById("mapCornersLayer"),
    carsLayer: document.getElementById("mapCarsLayer"),
    emptyEl: document.getElementById("mapEmpty"),
  });
}

function getPlottedDriverNums() {
  const drivers = state.drivers || [];
  if (selectedDrivers.length > 0) return selectedDrivers;
  return drivers.slice(0, 5).map((d) => d.racingNumber);
}

function renderDriverDropdown() {
  const drivers = state.drivers || [];
  const lbl = document.getElementById("drvSelectLabel");
  if (selectedDrivers.length === 0) {
    lbl.textContent = "Top 5 (Auto)";
  } else if (selectedDrivers.length <= 3) {
    const tlas = selectedDrivers.map((n) => drivers.find((d) => d.racingNumber === n)?.tla || n);
    lbl.textContent = tlas.join(", ");
  } else {
    lbl.textContent = `${selectedDrivers.length} drivers selected`;
  }

  const list = document.getElementById("drvDropdownList");
  list.innerHTML = drivers.map((d) => {
    const checked = selectedDrivers.includes(d.racingNumber);
    return `
      <div class="drv-dd-item ${checked ? "checked" : ""}" data-num="${esc(d.racingNumber)}">
        <span class="drv-dd-swatch" style="background:#${d.teamColour || "94a3b8"}"></span>
        <span>${esc(d.tla)}</span>
        <span class="mono" style="margin-left:auto; font-size:10px; color:var(--text-muted)">P${d.position}</span>
      </div>`;
  }).join("");

  list.querySelectorAll(".drv-dd-item").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleDriverSelection(el.dataset.num);
    });
  });
}

function renderLapChart() {
  const svg = document.getElementById("lapChartSvg");
  const emptyEl = document.getElementById("lapChartEmpty");
  const tooltip = document.getElementById("lapChartTooltip");
  const hist = state.lapHistory || {};
  const drivers = state.drivers || [];
  const plotNums = getPlottedDriverNums();

  // Build series
  const rawSeries = [];
  const allTimes = [];
  let maxLap = 1;
  for (const num of plotNums) {
    const arr = hist[num] || [];
    if (!arr.length) continue;
    const drv = drivers.find((d) => d.racingNumber === num) || { tla: num, teamColour: "94a3b8" };
    for (const pt of arr) {
      allTimes.push(pt.t);
      if (pt.lap > maxLap) maxLap = pt.lap;
    }
    rawSeries.push({ num, tla: drv.tla, color: `#${drv.teamColour || "94a3b8"}`, pts: arr });
  }

  if (!rawSeries.length || !allTimes.length) {
    svg.innerHTML = "";
    emptyEl.classList.remove("hidden");
    tooltip.classList.add("hidden");
    return;
  }

  emptyEl.classList.add("hidden");

  // Outlier filtering: exclude slow pit/SC laps (> median * 1.07) when HIDE is active
  const sortedTimes = [...allTimes].sort((a, b) => a - b);
  const median = sortedTimes[Math.floor(sortedTimes.length / 2)];
  const ceiling = hideOutliers ? median * 1.075 : Infinity;

  const filteredVals = [];
  const series = rawSeries.map((s) => {
    const pts = s.pts.filter((p) => p.t <= ceiling);
    for (const p of pts) filteredVals.push(p.t);
    return { ...s, pts };
  }).filter((s) => s.pts.length > 0);

  if (!filteredVals.length) {
    svg.innerHTML = "";
    emptyEl.classList.remove("hidden");
    return;
  }

  const W = 640, H = 245;
  const padL = 56, padR = 14, padT = 12, padB = 24;
  const minT = Math.floor((Math.min(...filteredVals) - 0.4) * 2) / 2;
  const maxT = Math.ceil((Math.max(...filteredVals) + 0.4) * 2) / 2;
  const spanT = Math.max(1.0, maxT - minT);
  const spanL = Math.max(2, maxLap - 1);

  const xOf = (lap) => padL + ((lap - 1) / spanL) * (W - padL - padR);
  const yOf = (t) => padT + ((maxT - t) / spanT) * (H - padT - padB);

  let html = "";
  // Y gridlines
  const ySteps = 5;
  for (let i = 0; i <= ySteps; i++) {
    const tv = minT + (spanT * i) / ySteps;
    const y = yOf(tv).toFixed(1);
    html += `<line class="chart-grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
    html += `<text class="chart-axis-lbl" x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end">${fmtLapTime(tv)}</text>`;
  }

  // X ticks
  const stepL = Math.max(1, Math.round(maxLap / 10));
  for (let l = 1; l <= maxLap; l += stepL) {
    const x = xOf(l).toFixed(1);
    html += `<text class="chart-axis-lbl" x="${x}" y="${H - 6}" text-anchor="middle">${l}</text>`;
  }

  // Lines & points
  for (const s of series) {
    const coords = s.pts.map((p) => `${xOf(p.lap).toFixed(1)},${yOf(p.t).toFixed(1)}`).join(" ");
    html += `<polyline fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" points="${coords}" opacity="0.92" />`;
    for (const p of s.pts) {
      html += `<circle cx="${xOf(p.lap).toFixed(1)}" cy="${yOf(p.t).toFixed(1)}" r="2.1" fill="${s.color}" />`;
    }
  }

  html += `<line id="chartHoverLine" x1="-10" y1="${padT}" x2="-10" y2="${H - padB}" stroke="rgba(255,255,255,0.3)" stroke-dasharray="3 3" />`;
  svg.innerHTML = html;

  svg.onmousemove = (e) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const lapGuess = Math.max(1, Math.min(maxLap, Math.round(1 + ((relX - padL) / (W - padL - padR)) * spanL)));
    const hl = document.getElementById("chartHoverLine");
    if (hl) {
      const lx = xOf(lapGuess).toFixed(1);
      hl.setAttribute("x1", lx);
      hl.setAttribute("x2", lx);
    }
    const rows = series.map((s) => {
      const pt = s.pts.find((p) => p.lap === lapGuess);
      return pt ? `<div style="display:flex;justify-content:space-between;gap:10px"><span style="color:${s.color};font-weight:700">${esc(s.tla)}</span><span class="mono">${fmtLapTime(pt.t)}</span></div>` : "";
    }).filter(Boolean).join("");
    if (rows) {
      tooltip.innerHTML = `<div style="font-weight:800;margin-bottom:3px;color:var(--text-dim)">LAP ${lapGuess}</div>${rows}`;
      tooltip.classList.remove("hidden");
    } else {
      tooltip.classList.add("hidden");
    }
  };
  svg.onmouseleave = () => {
    tooltip.classList.add("hidden");
    const hl = document.getElementById("chartHoverLine");
    if (hl) { hl.setAttribute("x1", "-10"); hl.setAttribute("x2", "-10"); }
  };
}

function renderCompareTab() {
  const drivers = state.drivers || [];
  const chosen = selectedDrivers.map((num) => drivers.find((d) => d.racingNumber === num)).filter(Boolean);
  document.getElementById("compareCount").textContent = chosen.length;

  const grid = document.getElementById("compareGrid");
  if (!chosen.length) {
    grid.innerHTML = `<div class="empty-state">Click 1 or more drivers in the Leaderboard or Track Map to compare them side-by-side.</div>`;
    return;
  }

  grid.innerHTML = chosen.map((d) => `
    <div class="cmp-card" style="--team-color:#${d.teamColour || "64748b"}">
      <div class="cmp-head">
        <span style="display:inline-flex;align-items:center;gap:6px">${teamLogoSvg(d.teamName, "dark", null, 15)} P${d.position} · ${esc(d.tla)}</span>
        <span style="font-size:10px; color:var(--text-dim)">#${esc(d.racingNumber)}</span>
      </div>
      <div class="cmp-row"><span>Gap</span><b class="mono">${esc(d.gap || "–")}</b></div>
      <div class="cmp-row"><span>Best Lap</span><b class="mono">${esc(d.bestLap || "–")}</b></div>
      <div class="cmp-row"><span>Potential</span><b class="mono">${esc(d.potentialLap || "–")}</b></div>
      <div class="cmp-row"><span>Tyre</span><b class="mono">${esc(d.tyre?.compound?.[0] || "?")} · ${d.tyre?.totalLaps ?? 0}L</b></div>
      <div class="cmp-row"><span>IF PIT</span><b class="mono">${esc(d.ifPitPos || "–")} ${esc(d.ifPitGap || "")}</b></div>
      <div class="cmp-row"><span>Top Speed</span><b class="mono">${esc(d.bestSpeedST || d.topSpeed || "–")} km/h</b></div>
      <div class="cmp-row"><span>Track Limits</span><b class="mono">${d.trackLimits}${d.bwFlag ? " (B&W)" : ""}</b></div>
    </div>`).join("");
}

function getAvailableTeams() {
  const byKey = new Map();
  for (const t of CANON_TEAMS) {
    byKey.set(t.key, { key: t.key, name: t.name, color: t.color, position: null, points: null, deltaPoints: 0 });
  }
  for (const c of (state?.standings?.constructors || [])) {
    const key = canonTeamKey(c.name);
    if (!key) continue;
    const prev = byKey.get(key) || { key, name: c.name, color: c.teamColour || "64748b" };
    byKey.set(key, {
      ...prev,
      name: c.name || prev.name,
      color: c.teamColour || prev.color,
      position: c.position,
      points: c.points,
      deltaPoints: c.deltaPoints || 0,
    });
  }
  for (const d of (state?.drivers || [])) {
    const key = canonTeamKey(d.teamName);
    if (!key) continue;
    if (!byKey.has(key)) {
      byKey.set(key, { key, name: d.teamName, color: d.teamColour || "64748b", position: null, points: null, deltaPoints: 0 });
    } else if (d.teamColour) {
      byKey.get(key).color = d.teamColour;
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.position && b.position) return a.position - b.position;
    if (a.position) return -1;
    if (b.position) return 1;
    return a.name.localeCompare(b.name);
  });
}

function getAvailableDrivers() {
  const byTla = new Map();
  for (const sd of (state?.standings?.drivers || [])) {
    const tla = String(sd.tla || "").toUpperCase();
    if (!tla) continue;
    byTla.set(tla, {
      tla,
      name: sd.name || tla,
      teamName: sd.team || "",
      teamColour: sd.teamColour || "64748b",
      champPos: sd.position,
      champPts: sd.points,
      deltaPoints: sd.deltaPoints || 0,
      racePos: null,
      racingNumber: "",
    });
  }
  for (const d of (state?.drivers || [])) {
    const tla = String(d.tla || "").toUpperCase();
    if (!tla) continue;
    const prev = byTla.get(tla) || {};
    byTla.set(tla, {
      ...prev,
      tla,
      name: d.fullName || prev.name || tla,
      teamName: d.teamName || prev.teamName || "",
      teamColour: d.teamColour || prev.teamColour || "64748b",
      racePos: d.position < 99 ? d.position : null,
      racingNumber: d.racingNumber || "",
    });
  }
  return Array.from(byTla.values()).sort((a, b) => {
    if (a.racePos && b.racePos) return a.racePos - b.racePos;
    if (a.racePos) return -1;
    if (b.racePos) return 1;
    if (a.champPos && b.champPos) return a.champPos - b.champPos;
    return a.tla.localeCompare(b.tla);
  });
}

function renderFavsModal() {
  const teams = getAvailableTeams();
  const drivers = getAvailableDrivers();
  const q = (document.getElementById("favDriverSearch")?.value || "").toLowerCase().trim();

  document.getElementById("favTeamMeter").textContent = `${favoriteTeams.length} / ${MAX_FAV_TEAMS}`;
  const dMeter = document.getElementById("favDriverMeter");
  dMeter.textContent = `${favoriteDrivers.length} / ${MAX_FAV_DRIVERS}`;
  const dGoal = document.getElementById("favDriverGoalHint");
  if (favoriteDrivers.length >= 6) {
    dGoal.textContent = `Optimal 6–8 range (${favoriteDrivers.length}/${MAX_FAV_DRIVERS})`;
    dGoal.classList.add("optimal");
  } else {
    dGoal.textContent = `Target 6–8 drivers (max ${MAX_FAV_DRIVERS})`;
    dGoal.classList.remove("optimal");
  }

  const teamsGrid = document.getElementById("favTeamsGrid");
  teamsGrid.innerHTML = teams.map((t) => {
    const active = favoriteTeams.includes(t.key);
    const disabled = !active && favoriteTeams.length >= MAX_FAV_TEAMS;
    const logo = teamLogoSvg(t.name, "dark", null, 20);
    const ptsText = t.position ? `P${t.position} · ${t.points} pts` : "Constructor";
    return `
      <button type="button" class="fav-pick-team ${active ? "active" : ""} ${disabled ? "at-limit" : ""}" data-team-key="${esc(t.key)}" style="--team-color:#${t.color || "64748b"}">
        <div class="fav-pick-top">
          ${logo}
          <span class="fav-pick-name">${esc(t.name)}</span>
          <span class="fav-pick-star">${active ? "★" : "☆"}</span>
        </div>
        <div class="fav-pick-meta mono">${esc(ptsText)}</div>
      </button>`;
  }).join("");

  teamsGrid.querySelectorAll(".fav-pick-team").forEach((btn) => {
    btn.addEventListener("click", () => toggleFavoriteTeam(btn.dataset.teamKey));
  });

  const filteredDrvs = drivers.filter((d) =>
    !q || `${d.tla} ${d.name} ${d.teamName}`.toLowerCase().includes(q)
  );
  const driversGrid = document.getElementById("favDriversGrid");
  driversGrid.innerHTML = filteredDrvs.length ? filteredDrvs.map((d) => {
    const active = favoriteDrivers.includes(d.tla);
    const disabled = !active && favoriteDrivers.length >= MAX_FAV_DRIVERS;
    const logo = teamLogoSvg(d.teamName, "dark", null, 15);
    const posStr = d.racePos ? `P${d.racePos}` : (d.champPos ? `WDC P${d.champPos}` : "");
    return `
      <button type="button" class="fav-pick-drv ${active ? "active" : ""} ${disabled ? "at-limit" : ""}" data-tla="${esc(d.tla)}" style="--team-color:#${d.teamColour || "64748b"}">
        <span class="fav-pick-swatch" style="background:#${d.teamColour || "64748b"}"></span>
        ${logo}
        <span class="fav-pick-tla">${esc(d.tla)}</span>
        <span class="fav-pick-fullname">${esc(d.name)}</span>
        <span class="fav-pick-pos mono">${esc(posStr)}</span>
        <span class="fav-pick-star">${active ? "★" : "☆"}</span>
      </button>`;
  }).join("") : `<div class="empty-state">No drivers match "${esc(q)}".</div>`;

  driversGrid.querySelectorAll(".fav-pick-drv").forEach((btn) => {
    btn.addEventListener("click", () => toggleFavoriteDriver(btn.dataset.tla));
  });
}

function renderFavsLookup() {
  const wrap = document.getElementById("favsLookupWrap");
  if (!wrap) return;
  updateFavBadges();

  const hasTeams = favoriteTeams.length > 0;
  const hasDrvs = favoriteDrivers.length > 0;
  if (!hasTeams && !hasDrvs) {
    wrap.innerHTML = `
      <div class="favs-empty-box">
        <div class="favs-empty-title">Quick Performance Watchlist</div>
        <div class="favs-empty-desc">Pick up to <b>3 favorite teams</b> and <b>6–8 favorite drivers</b> to track their gaps, tyres, pace, pit windows, and championship points at a glance.</div>
        <button class="btn-pill" id="openFavsFromTabBtn" type="button">★ Choose Favorite Teams &amp; Drivers</button>
      </div>`;
    document.getElementById("openFavsFromTabBtn")?.addEventListener("click", () => {
      document.getElementById("favsModal").classList.remove("hidden");
      renderFavsModal();
    });
    return;
  }

  const liveDrivers = state?.drivers || [];
  const standingsDrvs = state?.standings?.drivers || [];
  const standingsCons = state?.standings?.constructors || [];

  const teamsHtml = hasTeams ? `
    <div class="favs-sub-row">
      <span class="subhead" style="margin:0">FAVORITE TEAMS (${favoriteTeams.length}/${MAX_FAV_TEAMS})</span>
    </div>
    <div class="fav-teams-perf-grid">
      ${favoriteTeams.map((tKey) => {
        const meta = CANON_TEAMS.find((c) => c.key === tKey) || { key: tKey, name: tKey.toUpperCase(), color: "64748b" };
        const conRow = standingsCons.find((c) => canonTeamKey(c.name) === tKey);
        const teamDrvs = liveDrivers.filter((d) => canonTeamKey(d.teamName) === tKey);
        const teamStandDrvs = standingsDrvs.filter((d) => canonTeamKey(d.team) === tKey);
        const displayName = conRow?.name || teamDrvs[0]?.teamName || meta.name;
        const color = teamDrvs[0]?.teamColour || conRow?.teamColour || meta.color;
        const logo = teamLogoSvg(displayName, "dark", null, 18);
        const conBadge = conRow
          ? `P${conRow.position} · ${conRow.points}p${conRow.deltaPoints ? ` (+${conRow.deltaPoints})` : ""}`
          : "–";

        const drvLines = teamDrvs.length
          ? teamDrvs.map((d) => {
              const comp = (d.tyre?.compound || "?")[0];
              const age = d.tyre?.totalLaps ?? 0;
              return `
                <div class="ft-drv-line">
                  <span class="mono ft-pos">P${d.position < 99 ? d.position : "–"}</span>
                  <span class="ft-tla">${esc(d.tla)}</span>
                  <span class="mono ft-gap">${d.retired ? "OUT" : esc(d.gap || "–")}</span>
                  <span class="tyre-ring tyre-${(d.tyre?.compound || "UNKNOWN").toUpperCase()} ft-tyre">${comp}</span>
                  <span class="mono ft-age">${age}L</span>
                  <span class="mono ft-best">${esc(d.bestLap || d.lastLap || "–")}</span>
                </div>`;
            }).join("")
          : teamStandDrvs.slice(0, 2).map((d) => `
              <div class="ft-drv-line">
                <span class="mono ft-pos">WDC P${d.position}</span>
                <span class="ft-tla">${esc(d.tla)}</span>
                <span class="mono ft-gap" style="margin-left:auto">${d.points} pts</span>
              </div>`).join("");

        return `
          <div class="fav-team-card" data-team-key="${esc(tKey)}" style="--team-color:#${color}" title="Click to plot ${esc(displayName)} drivers on Lap Chart &amp; Map">
            <div class="ft-card-head">
              <div style="display:flex;align-items:center;gap:6px;min-width:0">${logo}<span class="ft-name">${esc(displayName)}</span></div>
              <span class="ft-con-pts mono">${esc(conBadge)}</span>
            </div>
            <div class="ft-drv-list">${drvLines || `<div class="ft-drv-line" style="color:var(--text-muted)">Waiting for session timing…</div>`}</div>
          </div>`;
      }).join("")}
    </div>` : "";

  const favDrvRows = favoriteDrivers.map((tla) => {
    const live = liveDrivers.find((d) => d.tla === tla);
    const st = standingsDrvs.find((d) => d.tla === tla);
    return {
      tla,
      live,
      st,
      sortPos: live ? live.position : (st ? 100 + st.position : 999),
    };
  }).sort((a, b) => a.sortPos - b.sortPos);

  const drvsHtml = hasDrvs ? `
    <div class="favs-sub-row" style="margin-top:4px">
      <span class="subhead" style="margin:0">FAVORITE DRIVERS (${favoriteDrivers.length}/${MAX_FAV_DRIVERS})</span>
      <span style="font-size:10px;color:var(--text-muted)">Click row to plot/compare</span>
    </div>
    <div class="fav-drvs-table">
      ${favDrvRows.map(({ tla, live, st }) => {
        const teamName = live?.teamName || st?.team || "";
        const col = live?.teamColour || st?.teamColour || "64748b";
        const logo = teamLogoSvg(teamName, "dark", null, 13);
        const isSel = live && selectedDrivers.includes(live.racingNumber);
        if (!live) {
          return `
            <div class="fd-row" style="--team-color:#${col}">
              <span class="mono fd-pos">–</span>
              <span class="fd-drv">${logo}<b>${esc(tla)}</b></span>
              <span class="fd-name-muted">${esc(st?.name || tla)}</span>
              <span class="mono fd-wdc" style="margin-left:auto">${st ? `WDC P${st.position} · ${st.points}p` : "No session data"}</span>
            </div>`;
        }
        const comp = (live.tyre?.compound || "UNKNOWN").toUpperCase();
        const letter = TYRE_LETTER[comp] || "?";
        const age = live.tyre?.totalLaps ?? 0;
        const drs = live.intervalSec !== null && live.intervalSec < 1.0 && live.position > 1 && !live.retired;
        const lastCls = live.lastLapOA ? "time-oa" : (live.lastLapPB ? "time-pb" : "");
        const deltaHtml = live.posDelta > 0
          ? `<span class="fd-delta up">+${live.posDelta}</span>`
          : (live.posDelta < 0 ? `<span class="fd-delta down">-${Math.abs(live.posDelta)}</span>` : "");
        return `
          <div class="fd-row ${isSel ? "selected" : ""} ${live.retired ? "retired" : ""}" data-num="${esc(live.racingNumber)}" style="--team-color:#${col}">
            <span class="mono fd-pos">P${live.position < 99 ? live.position : "–"}${deltaHtml}</span>
            <span class="fd-drv">${logo}<b>${esc(live.tla)}</b></span>
            <span class="mono fd-gap">${live.retired ? "DNF" : esc(live.gap || "–")}</span>
            <span class="mono fd-int ${drs ? "drs" : ""}">${drs ? `${esc(live.interval)} DRS` : esc(live.interval || "–")}</span>
            <span class="fd-tyre"><span class="tyre-ring tyre-${comp}">${letter}</span><b class="mono">${age}L</b></span>
            <span class="mono fd-lap ${lastCls}" title="Last Lap / Best Lap">${esc(live.lastLap || "–")}</span>
            <span class="mono fd-ifpit" title="Rejoin if pit">${esc(live.ifPitPos || "–")}</span>
            <span class="mono fd-wdc">${st ? `WDC P${st.position}` : ""}</span>
          </div>`;
      }).join("")}
    </div>` : "";

  wrap.innerHTML = `
    <div class="favs-toolbar">
      <div class="favs-summary mono">${favoriteTeams.length}/3 Teams · ${favoriteDrivers.length}/8 Drivers</div>
      <div class="favs-actions">
        <button class="btn-sm" id="favPlotBtn" type="button">Plot Favs</button>
        <button class="chip ${favFilterActive ? "active" : ""}" id="favTabFilterBtn" type="button">Filter Tower</button>
        <button class="btn-sm" id="favEditBtn" type="button">★ Edit</button>
      </div>
    </div>
    <div class="favs-scroll">${teamsHtml}${drvsHtml}</div>`;

  document.getElementById("favEditBtn")?.addEventListener("click", () => {
    document.getElementById("favsModal").classList.remove("hidden");
    renderFavsModal();
  });
  document.getElementById("favTabFilterBtn")?.addEventListener("click", () => {
    favFilterActive = !favFilterActive;
    saveFavorites();
    refreshFavoritesViews();
  });
  document.getElementById("favPlotBtn")?.addEventListener("click", () => {
    const matched = getMatchedFavDriverNums();
    if (matched.length) {
      selectedDrivers = matched;
      saveSelectedDrivers();
      renderSelectionViews();
      switchTab("laptimes");
    }
  });
  wrap.querySelectorAll(".fav-team-card").forEach((card) => {
    card.addEventListener("click", () => {
      const tk = card.dataset.teamKey;
      const nums = (state?.drivers || []).filter((d) => canonTeamKey(d.teamName) === tk).map((d) => d.racingNumber);
      if (nums.length) {
        selectedDrivers = nums;
        saveSelectedDrivers();
        renderSelectionViews();
      }
    });
  });
  wrap.querySelectorAll(".fd-row[data-num]").forEach((row) => {
    row.addEventListener("click", () => toggleDriverSelection(row.dataset.num));
  });
}

function renderRaceControl() {
  const pens = state.penalties || [];
  document.getElementById("penaltiesWideStrip").innerHTML = pens.length
    ? pens.map((p) => {
        const col = teamColorByTla(p.tla);
        const fg = contrastText(col);
        return `
        <div class="pen-card">
          <div style="display:flex;align-items:center;gap:7px">
            <span class="pen-tla-pill" style="background:#${col};color:${fg}">${esc(p.tla || "FIA")}</span>
            <span>${esc(p.label || p.message)}${p.reason ? ` · <small style="color:var(--text-muted)">${esc(p.reason)}</small>` : ""}</span>
          </div>
          <span class="${p.served ? "pen-served" : "pen-pending"}">${p.served ? "SERVED" : "ACTIVE"}</span>
        </div>`;
      }).join("")
    : `<span style="color:var(--text-muted); font-size:11px">No penalties issued</span>`;

  const tls = state.trackLimits || [];
  document.getElementById("trackLimitsWideStrip").innerHTML = tls.length
    ? tls.map((t) => {
        const drv = (state?.drivers || []).find((x) => x.tla === t.tla);
        const col = drv?.teamColour || "475569";
        const fg = contrastText(col);
        const logo = teamLogoSvg(drv?.teamName || "", "pill", col, 14);
        return `<span class="tl-pill" style="background:#${col};color:${fg}"><span style="display:inline-flex;align-items:center;gap:4px">${logo}${esc(t.tla)}</span><b class="mono">${t.count}${t.bwFlag ? " ⚑" : ""}</b></span>`;
      }).join("")
    : `<span style="color:var(--text-muted); font-size:11px">Clean so far</span>`;

  const msgs = (state.raceControl || []).filter((m) => {
    if (rcFilter === "all") return true;
    if (rcFilter === "flag") return m.kind === "flag" || m.kind === "bw_flag";
    if (rcFilter === "track_limit") return m.kind === "track_limit" || m.kind === "bw_flag";
    return m.kind === rcFilter;
  });

  document.getElementById("rcFeed").innerHTML = msgs.slice(0, 80).map((m) => `
    <div class="rc-item kind-${esc(m.kind)}">
      <span class="rc-time mono">${esc(m.istTime ? `${m.istTime}` : "–")}</span>
      <span class="rc-lap mono">${m.lap ? `L${m.lap}` : "–"}</span>
      <span class="rc-flag-dot"></span>
      <span>${esc(m.message)}</span>
    </div>`).join("") || `<div class="empty-state">No race control messages match this filter.</div>`;
}

function renderBattles() {
  const battles = state.battles || [];
  document.getElementById("battlesList").innerHTML = battles.length
    ? battles.map((b) => `
      <div class="battle-card">
        <div class="battle-pair">
          <span class="mono" style="color:var(--text-muted)">P${b.pos}</span>
          <span style="color:#${b.chaserColor}">${esc(b.chaser)}</span>
          <span style="color:var(--text-muted)">→</span>
          <span style="color:#${b.targetColor}">${esc(b.target)}</span>
        </div>
        <div class="battle-gap mono">+${b.gap.toFixed(3)}s ${b.drs ? "DRS" : ""}</div>
      </div>`).join("")
    : `<div class="empty-state">No cars within 1.25s right now.</div>`;
}

function renderStandings() {
  const st = state.standings || {};
  document.getElementById("standingsLiveTag").classList.toggle("hidden", !st.liveOverlay);

  const drvEl = document.getElementById("drvStandingsList");
  drvEl.innerHTML = (st.drivers || []).map((r) => {
    const col = r.teamColour || "475569";
    const fg = contrastText(col);
    const logo = teamLogoSvg(r.team, "pill", col, 14);
    const fav = isFavDriverTla(r.tla);
    return `
    <div class="st-row ${fav ? "is-fav" : ""}">
      <span class="st-pos mono">${r.position}</span>
      <div class="st-pill" style="background:#${col};color:${fg}">
        ${logo}
        <span class="st-pill-name">${esc(r.name || r.tla)}</span>
        <button class="st-fav-btn ${fav ? "active" : ""}" data-fav-tla="${esc(r.tla)}" type="button" title="Toggle Favorite Driver (max ${MAX_FAV_DRIVERS})">${fav ? "★" : "☆"}</button>
      </div>
      <div class="st-pts-wrap mono">
        <span class="st-pts">${r.points}</span>
        ${r.deltaPoints ? `<span class="st-delta">+${r.deltaPoints}</span>` : ""}
      </div>
    </div>`;
  }).join("") || `<div class="empty-state">Loading standings…</div>`;

  drvEl.querySelectorAll("[data-fav-tla]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavoriteDriver(btn.dataset.favTla);
    });
  });

  const conEl = document.getElementById("conStandingsList");
  conEl.innerHTML = (st.constructors || []).map((r) => {
    const col = r.teamColour || "475569";
    const fg = contrastText(col);
    const logo = teamLogoSvg(r.name, "pill", col, 14);
    const tKey = canonTeamKey(r.name);
    const fav = favoriteTeams.includes(tKey);
    return `
    <div class="st-row ${fav ? "is-fav" : ""}">
      <span class="st-pos mono">${r.position}</span>
      <div class="st-pill" style="background:#${col};color:${fg}">
        ${logo}
        <span class="st-pill-name">${esc(r.name)}</span>
        <button class="st-fav-btn ${fav ? "active" : ""}" data-fav-team="${esc(tKey)}" type="button" title="Toggle Favorite Team (max ${MAX_FAV_TEAMS})">${fav ? "★" : "☆"}</button>
      </div>
      <div class="st-pts-wrap mono">
        <span class="st-pts">${r.points}</span>
        ${r.deltaPoints ? `<span class="st-delta">+${r.deltaPoints}</span>` : ""}
      </div>
    </div>`;
  }).join("");

  conEl.querySelectorAll("[data-fav-team]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavoriteTeam(btn.dataset.favTeam);
    });
  });
}

function renderRadio() {
  const radios = state.teamRadio || [];
  document.getElementById("radioCount").textContent = radios.length;

  const html = radios.length
    ? radios.map((r) => {
        const tm = r.istTime ? `${r.istTime} IST` : (r.utc ? r.utc.slice(11, 19) : "");
        const col = r.teamColour || "475569";
        const fg = contrastText(col);
        const logo = teamLogoSvg(r.teamName, "pill", col, 14);
        const trHtml = r.transcript
          ? `<div class="radio-transcript">“${esc(r.transcript)}”</div>`
          : `<div class="radio-transcript pending">Transcribing locally…</div>`;
        return `
        <div class="radio-row">
          <div class="radio-top">
            <div style="display:flex;align-items:center;gap:8px">
              <span class="mono" style="color:var(--text-muted)">${esc(tm)}</span>
              <span class="radio-drv-pill" style="background:#${col};color:${fg};display:inline-flex;align-items:center;gap:5px">${logo}${esc(r.tla)}</span>
            </div>
            <button class="radio-play-btn" data-url="${esc(r.audioUrl)}" data-tla="${esc(r.tla)}" data-tm="${esc(tm)}" type="button">▶ PLAY</button>
          </div>
          ${trHtml}
        </div>`;
      }).join("")
    : `<div class="empty-state">No team radio clips captured yet.</div>`;

  for (const id of ["radioListQuick", "radioListFull"]) {
    const el = document.getElementById(id);
    el.innerHTML = html;
    el.querySelectorAll(".radio-play-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const bar = document.getElementById("radioActiveBar");
        const audio = document.getElementById("radioAudio");
        document.getElementById("radioNowPlaying").textContent = `${btn.dataset.tla} · ${btn.dataset.tm}`;
        bar.classList.remove("hidden");
        audio.src = btn.dataset.url;
        audio.play().catch(() => {});
        switchTab("radio");
      });
    });
  }
}

function switchTab(name) {
  document.querySelectorAll("#quickTabs .dock-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".quick-panel .tab-pane").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
}

async function loadSessions(year) {
  activeYear = year;
  const list = document.getElementById("sessionList");
  list.innerHTML = `<div class="empty-state">Loading ${year} sessions…</div>`;
  try {
    const r = await fetch(`/api/sessions?year=${year}`);
    const data = await r.json();
    sessionsCache = data.sessions || [];
    renderSessionList();
  } catch {
    list.innerHTML = `<div class="empty-state">Failed to load sessions.</div>`;
  }
}

function renderSessionList() {
  const q = (document.getElementById("sessionSearch").value || "").toLowerCase();
  const filtered = sessionsCache.filter((s) =>
    `${s.country_name} ${s.circuit_short_name} ${s.location} ${s.session_name}`.toLowerCase().includes(q)
  );
  const list = document.getElementById("sessionList");
  list.innerHTML = filtered.slice(0, 60).map((s) => `
    <div class="session-row" data-key="${s.session_key}">
      <div>
        <b>${esc(s.country_name)} — ${esc(s.session_name)}</b>
        <div style="font-size:11px; color:var(--text-dim)">${esc(s.circuit_short_name)} · ${(s.date_start || "").slice(0, 10)}</div>
      </div>
      <span class="btn-sm">LOAD</span>
    </div>`).join("") || `<div class="empty-state">No matching sessions.</div>`;

  list.querySelectorAll(".session-row").forEach((row) => {
    row.addEventListener("click", async () => {
      row.querySelector(".btn-sm").textContent = "LOADING…";
      await fetch(`/api/replay/load?session_key=${row.dataset.key}`);
      document.getElementById("replayModal").classList.add("hidden");
    });
  });
}

function renderSettingsModal() {
  const actList = document.getElementById("activeColsList");
  const availList = document.getElementById("availColsList");
  const avail = ALL_COLUMNS.filter((c) => !activeCols.includes(c.id));

  actList.innerHTML = activeCols.map((id, idx) => `
    <div class="col-item" draggable="true" data-idx="${idx}" data-id="${id}">
      <span>☰ ${esc(getColDef(id).label)}</span>
      <button data-remove="${id}" type="button">✕</button>
    </div>`).join("");

  availList.innerHTML = avail.map((c) => `
    <div class="col-item">
      <span>${esc(c.label)}</span>
      <button data-add="${c.id}" type="button">+ ADD</button>
    </div>`).join("") || `<div class="empty-state">All columns active!</div>`;

  const sType = state?.session?.sessionType || "Race";

  actList.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (activeCols.length <= 3) return;
      activeCols = activeCols.filter((x) => x !== btn.dataset.remove);
      saveCols(sType, activeCols);
      renderSettingsModal();
      renderTower();
    });
  });

  availList.querySelectorAll("[data-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCols.push(btn.dataset.add);
      saveCols(sType, activeCols);
      renderSettingsModal();
      renderTower();
    });
  });

  let dragIdx = null;
  actList.querySelectorAll(".col-item").forEach((el) => {
    el.addEventListener("dragstart", () => { dragIdx = Number(el.dataset.idx); });
    el.addEventListener("dragover", (e) => e.preventDefault());
    el.addEventListener("drop", () => {
      const dropIdx = Number(el.dataset.idx);
      if (dragIdx === null || dragIdx === dropIdx) return;
      const [moved] = activeCols.splice(dragIdx, 1);
      activeCols.splice(dropIdx, 0, moved);
      saveCols(sType, activeCols);
      renderSettingsModal();
      renderTower();
    });
  });
}

function wireUI() {
  document.querySelectorAll("#quickTabs .dock-tab").forEach((t) => {
    t.addEventListener("click", () => switchTab(t.dataset.tab));
  });

  document.getElementById("clearSelBtn").addEventListener("click", () => {
    selectedDrivers = [];
    saveSelectedDrivers();
    renderSelectionViews();
  });

  // Multi-driver dropdown
  const dd = document.getElementById("drvDropdown");
  document.getElementById("drvSelectBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    dd.classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!dd.contains(e.target) && e.target.id !== "drvSelectBtn") {
      dd.classList.add("hidden");
    }
  });
  document.getElementById("ddTop3").addEventListener("click", (e) => {
    e.stopPropagation();
    selectedDrivers = (state?.drivers || []).slice(0, 3).map((d) => d.racingNumber);
    saveSelectedDrivers();
    renderSelectionViews();
  });
  document.getElementById("ddTop5").addEventListener("click", (e) => {
    e.stopPropagation();
    selectedDrivers = (state?.drivers || []).slice(0, 5).map((d) => d.racingNumber);
    saveSelectedDrivers();
    renderSelectionViews();
  });
  document.getElementById("ddFavs").addEventListener("click", (e) => {
    e.stopPropagation();
    const matched = getMatchedFavDriverNums();
    if (!matched.length) {
      dd.classList.add("hidden");
      document.getElementById("favsModal").classList.remove("hidden");
      renderFavsModal();
      return;
    }
    selectedDrivers = matched;
    saveSelectedDrivers();
    renderSelectionViews();
  });
  document.getElementById("ddAll").addEventListener("click", (e) => {
    e.stopPropagation();
    selectedDrivers = (state?.drivers || []).map((d) => d.racingNumber);
    saveSelectedDrivers();
    renderSelectionViews();
  });
  document.getElementById("ddClear").addEventListener("click", (e) => {
    e.stopPropagation();
    selectedDrivers = [];
    saveSelectedDrivers();
    renderSelectionViews();
  });

  document.getElementById("outliersHideBtn").addEventListener("click", () => {
    hideOutliers = true;
    document.getElementById("outliersHideBtn").classList.add("active");
    document.getElementById("outliersShowBtn").classList.remove("active");
    renderLapChart();
  });
  document.getElementById("outliersShowBtn").addEventListener("click", () => {
    hideOutliers = false;
    document.getElementById("outliersShowBtn").classList.add("active");
    document.getElementById("outliersHideBtn").classList.remove("active");
    renderLapChart();
  });

  document.querySelectorAll("#rcFilters .chip").forEach((c) => {
    c.addEventListener("click", () => {
      rcFilter = c.dataset.filter;
      document.querySelectorAll("#rcFilters .chip").forEach((x) => x.classList.toggle("active", x === c));
      renderRaceControl();
    });
  });

  document.getElementById("modeBtn").addEventListener("click", () => {
    document.getElementById("replayModal").classList.remove("hidden");
    loadSessions(activeYear);
  });

  document.getElementById("favsBtn").addEventListener("click", () => {
    document.getElementById("favsModal").classList.remove("hidden");
    renderFavsModal();
  });

  document.getElementById("favFilterBtn").addEventListener("click", () => {
    if (favoriteTeams.length === 0 && favoriteDrivers.length === 0) {
      document.getElementById("favsModal").classList.remove("hidden");
      renderFavsModal();
      return;
    }
    favFilterActive = !favFilterActive;
    saveFavorites();
    refreshFavoritesViews();
  });

  document.getElementById("favDriverSearch").addEventListener("input", renderFavsModal);
  document.getElementById("clearFavTeamsBtn").addEventListener("click", () => {
    favoriteTeams = [];
    saveFavorites();
    refreshFavoritesViews();
  });
  document.getElementById("clearFavDriversBtn").addEventListener("click", () => {
    favoriteDrivers = [];
    saveFavorites();
    refreshFavoritesViews();
  });
  document.getElementById("autoPickFavDriversBtn").addEventListener("click", () => {
    const avail = getAvailableDrivers();
    favoriteDrivers = avail.slice(0, 6).map((d) => d.tla);
    saveFavorites();
    refreshFavoritesViews();
  });

  updateFavBadges();
  renderFavsLookup();

  document.getElementById("settingsBtn").addEventListener("click", () => {
    document.getElementById("settingsModal").classList.remove("hidden");
    document.getElementById("soundToggle").textContent = `Alerts: ${soundAlerts ? "ON" : "OFF"}`;
    renderSettingsModal();
  });

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => document.getElementById(btn.dataset.close).classList.add("hidden"));
  });

  document.querySelectorAll("#yearPills .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#yearPills .chip").forEach((x) => x.classList.toggle("active", x === btn));
      loadSessions(Number(btn.dataset.year));
    });
  });

  document.getElementById("sessionSearch").addEventListener("input", renderSessionList);
  document.getElementById("transcribeAllBtn").addEventListener("click", () => fetch("/api/radio/transcribe"));

  document.getElementById("rpPlayPause").addEventListener("click", () => {
    fetch(`/api/replay/control?action=${state?.replay?.playing ? "pause" : "play"}`);
  });
  document.querySelectorAll(".speed-btn").forEach((b) => {
    b.addEventListener("click", () => fetch(`/api/replay/control?action=speed&value=${b.dataset.speed}`));
  });
  document.getElementById("rpSlider").addEventListener("change", (e) => {
    fetch(`/api/replay/control?action=seek_pct&value=${Number(e.target.value) / 100}`);
  });
  document.getElementById("returnLiveBtn").addEventListener("click", () => fetch("/api/mode?mode=live"));

  document.getElementById("presetCompact").addEventListener("click", () => {
    activeCols = [...PRESETS.compact];
    saveCols(state?.session?.sessionType || "Race", activeCols);
    renderSettingsModal();
    renderTower();
  });
  document.getElementById("presetBalanced").addEventListener("click", () => {
    activeCols = [...PRESETS.balanced];
    saveCols(state?.session?.sessionType || "Race", activeCols);
    renderSettingsModal();
    renderTower();
  });
  document.getElementById("presetFull").addEventListener("click", () => {
    activeCols = [...PRESETS.full];
    saveCols(state?.session?.sessionType || "Race", activeCols);
    renderSettingsModal();
    renderTower();
  });
  document.getElementById("pitLossSave").addEventListener("click", () => {
    const v = document.getElementById("pitLossInput").value;
    if (v) fetch(`/api/settings/pitloss?value=${encodeURIComponent(v)}`);
  });
  document.getElementById("pitLossAuto").addEventListener("click", () => {
    document.getElementById("pitLossInput").value = "";
    fetch("/api/settings/pitloss");
  });
  syncSoundButtons();

  document.getElementById("soundHeaderBtn")?.addEventListener("click", () => {
    soundAlerts = !soundAlerts;
    localStorage.setItem("apex_sound", String(soundAlerts));
    syncSoundButtons();
    if (soundAlerts) playFlagSound("green");
  });

  document.getElementById("soundToggle").addEventListener("click", () => {
    soundAlerts = !soundAlerts;
    localStorage.setItem("apex_sound", String(soundAlerts));
    syncSoundButtons();
    if (soundAlerts) playFlagSound("green");
  });

  document.getElementById("testSoundBtn")?.addEventListener("click", () => {
    const samples = [
      { type: "sc", swatchText: "SC", title: "SAFETY CAR DEPLOYED", message: "FIA SAFETY CAR DEPLOYED", lap: state?.session?.currentLap || 18 },
      { type: "vsc", swatchText: "VSC", title: "VIRTUAL SAFETY CAR", message: "VIRTUAL SAFETY CAR DEPLOYED", lap: state?.session?.currentLap || 22 },
      { type: "yellow", swatchText: "YEL", title: "YELLOW FLAG", message: "YELLOW IN TRACK SECTOR 8", lap: state?.session?.currentLap || 25 },
      { type: "green", swatchText: "GRN", title: "GREEN FLAG — TRACK CLEAR", message: "GREEN LIGHT - PIT EXIT OPEN / TRACK CLEAR", lap: state?.session?.currentLap || 26 },
      { type: "blue", swatchText: "BLU", title: "BLUE FLAG", message: "WAVED BLUE FLAG FOR CAR 18 (STR)", lap: state?.session?.currentLap || 31 },
      { type: "bw", swatchText: "B/W", title: "BLACK & WHITE FLAG", message: "CAR 63 (RUS) - TRACK LIMITS", lap: state?.session?.currentLap || 38 },
      { type: "red", swatchText: "RED", title: "RED FLAG", message: "RED FLAG — SESSION SUSPENDED", lap: state?.session?.currentLap || 42 },
      { type: "chequered", swatchText: "", title: "CHEQUERED FLAG", message: "CHEQUERED FLAG — END OF SESSION", lap: state?.session?.totalLaps || 58 },
    ];
    const pick = samples[testAlertIdx % samples.length];
    testAlertIdx += 1;
    pushLiveAlert({ ...pick, istTime: "LIVE TEST", durationMs: 6500 });
  });
}

wireUI();
connectWS();

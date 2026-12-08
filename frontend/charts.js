/* Apex Pitwall Analytics Suite — Timing / Lap Times / 12 Interactive Charts */
(() => {
  let activeView = "timing";
  let activeChart = "positions";
  let chartHideOutliers = true;
  let gapCapSec = 120;
  let degCompoundFilter = "ALL";
  let driverTimesNum = null;
  let ltViewOutliers = true;

  const COMP_COLOR = {
    SOFT: "#ef4444",
    MEDIUM: "#eab308",
    HARD: "#e2e8f0",
    INTERMEDIATE: "#22c55e",
    WET: "#3b82f6",
    UNKNOWN: "#64748b",
  };

  const COMP_TEXT = {
    SOFT: "#ffffff",
    MEDIUM: "#090d16",
    HARD: "#090d16",
    INTERMEDIATE: "#090d16",
    WET: "#ffffff",
    UNKNOWN: "#ffffff",
  };

  const CHART_META = {
    positions: {
      title: "Race Positions",
      sub: "Lap-by-lap position traces, pit stops & tyre compounds (hover any lap for full order)",
    },
    gap: {
      title: "Gap to Leader",
      sub: "Time gap to P1 across the race distance (seconds)",
    },
    strategy: {
      title: "Tyre Strategy",
      sub: "Compound usage and stint lengths per driver across race laps",
    },
    fastest: {
      title: "Fastest Laps",
      sub: "Personal best lap time ranking & gap to overall session best",
    },
    evolution: {
      title: "Lap Time Evolution",
      sub: "Multi-driver lap-by-lap pace progression across the session",
    },
    pace_drivers: {
      title: "Pace: Drivers",
      sub: "Clean-lap median race pace & interquartile spread (excludes Lap 1, pit & SC laps)",
    },
    pace_teams: {
      title: "Pace: Teams",
      sub: "Constructor clean-lap median pace comparison across all teams",
    },
    degradation: {
      title: "Tyre Degradation",
      sub: "Fuel-uncorrected lap time progression by stint age & compound slope",
    },
    avg_pos: {
      title: "Average Positions",
      sub: "Average running position with best/worst position range across the race",
    },
    traffic: {
      title: "Traffic & Clean Air",
      sub: "Share of laps in clean air (>= 1.5s) vs traffic (< 1.5s) and pace impact",
    },
    top_speed: {
      title: "Top Speed",
      sub: "Maximum speed trap (ST) and finish line (FL) velocities per driver",
    },
    driver_times: {
      title: "Driver Times",
      sub: "Full lap-by-lap sector, gap, tyre & speed breakdown for a selected driver",
    },
  };

  function getDriversSorted() {
    return [...(state?.drivers || [])].sort((a, b) => a.position - b.position);
  }

  function getPlotDrivers(fallbackCount = 6) {
    const all = getDriversSorted();
    if (typeof selectedDrivers !== "undefined" && selectedDrivers.length > 0) {
      const sel = selectedDrivers.map((n) => all.find((d) => d.racingNumber === n)).filter(Boolean);
      if (sel.length) return sel;
    }
    return all.slice(0, fallbackCount);
  }

  function getEnrichedSeries() {
    const drivers = getDriversSorted();
    const hist = state?.lapHistory || {};
    let maxLap = 1;
    const rawMap = {};

    for (const d of drivers) {
      const pts = (hist[d.racingNumber] || []).map((p) => ({ ...p }));
      for (const p of pts) {
        if (p.lap > maxLap) maxLap = p.lap;
      }
      rawMap[d.racingNumber] = pts;
    }

    // Reconstruct missing pos / gapSec from cumulative lap times when live feed lacked history metadata
    const cumByNum = {};
    for (const d of drivers) {
      let cum = 0;
      const map = {};
      for (const p of rawMap[d.racingNumber]) {
        cum += Number(p.t || 0);
        map[p.lap] = cum;
      }
      cumByNum[d.racingNumber] = map;
    }

    for (let l = 1; l <= maxLap; l++) {
      const lapEntries = [];
      for (const d of drivers) {
        const pt = rawMap[d.racingNumber].find((x) => x.lap === l);
        if (pt) {
          lapEntries.push({ d, pt, cum: cumByNum[d.racingNumber][l] || Infinity });
        }
      }
      if (!lapEntries.length) continue;
      // Sort by explicit pos when available, else cumulative time
      const hasExplicitPos = lapEntries.some((x) => Number.isFinite(x.pt.pos));
      if (!hasExplicitPos) {
        lapEntries.sort((a, b) => a.cum - b.cum);
        const ldrCum = lapEntries[0].cum;
        lapEntries.forEach((item, idx) => {
          item.pt.pos = idx + 1;
          item.pt.gapSec = idx === 0 ? 0.0 : Number((item.cum - ldrCum).toFixed(3));
        });
      } else {
        lapEntries.sort((a, b) => (a.pt.pos || 99) - (b.pt.pos || 99));
        const ldrCum = lapEntries[0].cum;
        lapEntries.forEach((item, idx) => {
          if (item.pt.pos == null) item.pt.pos = idx + 1;
          if (item.pt.gapSec == null && Number.isFinite(item.cum) && Number.isFinite(ldrCum)) {
            item.pt.gapSec = item.pt.pos === 1 ? 0.0 : Number(Math.max(0, item.cum - ldrCum).toFixed(3));
          }
        });
      }
    }

    return { drivers, rawMap, maxLap };
  }

  function cleanLapsForDriver(pts) {
    const valid = pts.filter((p) => p.lap > 1 && !p.pit && Number.isFinite(p.t) && p.t > 30);
    if (!valid.length) return [];
    const sorted = [...valid].map((p) => p.t).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    return valid.filter((p) => p.t <= med * 1.075);
  }

  function medianOf(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function quantile(sorted, q) {
    if (!sorted.length) return 0;
    const pos = (sorted.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    return sorted[base + 1] !== undefined
      ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
      : sorted[base];
  }

  function switchView(view) {
    activeView = view;
    document.querySelectorAll("#viewSubnav .subnav-tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === view);
    });
    const hero = document.getElementById("heroPitwall");
    const lower = document.querySelector(".lower-deck");
    const ltView = document.getElementById("view-laptimes");
    const chView = document.getElementById("view-charts");
    const trView = document.getElementById("view-track");
    const scView = document.getElementById("view-schedule");

    hero?.classList.toggle("hidden", view !== "timing");
    lower?.classList.toggle("hidden", view !== "timing");
    ltView?.classList.toggle("hidden", view !== "laptimes");
    chView?.classList.toggle("hidden", view !== "charts");
    trView?.classList.toggle("hidden", view !== "track");
    scView?.classList.toggle("hidden", view !== "schedule");

    const hint = document.getElementById("subnavHint");
    if (hint) {
      if (view === "timing") hint.textContent = "Live Pitwall · Click any driver to compare";
      else if (view === "laptimes") hint.textContent = "Full-Race Lap Times & Pace Matrix";
      else if (view === "track") hint.textContent = "Interactive 2D / 3D Track Map · Scroll to zoom, drag to move";
      else if (view === "schedule") hint.textContent = "Season Calendar & Interactive 3D Globe · Click a round to fly there";
      else hint.textContent = "Interactive F1 Telemetry Charts · Hover any lap for details";
    }

    renderActiveFullView();
    window.scrollTo(0, 0);
  }

  window.switchMainView = switchView;

  function renderFullLapTimesView() {
    if (!state) return;
    const svg = document.getElementById("ltFullChartSvg");
    const emptyEl = document.getElementById("ltFullEmpty");
    const tooltip = document.getElementById("ltFullTooltip");
    const matrixWrap = document.getElementById("ltMatrixWrap");
    if (!svg || !matrixWrap) return;

    const { rawMap, maxLap } = getEnrichedSeries();
    const plotDrvs = getPlotDrivers(5);
    const rawSeries = [];
    const allTimes = [];
    for (const d of plotDrvs) {
      const pts = rawMap[d.racingNumber] || [];
      if (!pts.length) continue;
      for (const p of pts) allTimes.push(p.t);
      rawSeries.push({ drv: d, color: `#${d.teamColour || "94a3b8"}`, pts });
    }

    if (!rawSeries.length || !allTimes.length) {
      svg.innerHTML = "";
      emptyEl?.classList.remove("hidden");
      matrixWrap.innerHTML = `<div class="empty-state">Waiting for lap-by-lap timing data…</div>`;
      return;
    }

    emptyEl?.classList.add("hidden");
    const sorted = [...allTimes].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const ceiling = ltViewOutliers ? med * 1.075 : Infinity;

    const filteredVals = [];
    const series = rawSeries.map((s) => {
      const pts = s.pts.filter((p) => p.t <= ceiling);
      for (const p of pts) filteredVals.push(p.t);
      return { ...s, pts };
    }).filter((s) => s.pts.length > 0);

    if (filteredVals.length) {
      const W = 1100, H = 320, padL = 62, padR = 24, padT = 18, padB = 28;
      const minT = Math.floor((Math.min(...filteredVals) - 0.35) * 2) / 2;
      const maxT = Math.ceil((Math.max(...filteredVals) + 0.35) * 2) / 2;
      const spanT = Math.max(1.0, maxT - minT);
      const spanL = Math.max(2, maxLap - 1);
      const xOf = (l) => padL + ((l - 1) / spanL) * (W - padL - padR);
      const yOf = (t) => padT + ((maxT - t) / spanT) * (H - padT - padB);

      let html = "";
      for (let i = 0; i <= 6; i++) {
        const tv = minT + (spanT * i) / 6;
        const y = yOf(tv).toFixed(1);
        html += `<line class="chart-grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
        html += `<text class="chart-axis-lbl" x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end">${fmtLapTime(tv)}</text>`;
      }
      const stepL = Math.max(1, Math.round(maxLap / 22));
      for (let l = 1; l <= maxLap; l += stepL) {
        html += `<text class="chart-axis-lbl" x="${xOf(l).toFixed(1)}" y="${H - 8}" text-anchor="middle">${l}</text>`;
      }
      for (const s of series) {
        const coords = s.pts.map((p) => `${xOf(p.lap).toFixed(1)},${yOf(p.t).toFixed(1)}`).join(" ");
        html += `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${coords}" opacity="0.92" />`;
        for (const p of s.pts) {
          html += `<circle cx="${xOf(p.lap).toFixed(1)}" cy="${yOf(p.t).toFixed(1)}" r="${p.pit ? 4 : 2.3}" fill="${p.pit ? "#fb923c" : s.color}" />`;
        }
      }
      html += `<line id="ltFullHoverLine" x1="-10" y1="${padT}" x2="-10" y2="${H - padB}" stroke="rgba(255,255,255,0.35)" stroke-dasharray="3 3" />`;
      svg.innerHTML = html;

      svg.onmousemove = (e) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((e.clientX - rect.left) / rect.width) * W;
        const lapGuess = Math.max(1, Math.min(maxLap, Math.round(1 + ((relX - padL) / (W - padL - padR)) * spanL)));
        const hl = document.getElementById("ltFullHoverLine");
        if (hl) {
          const lx = xOf(lapGuess).toFixed(1);
          hl.setAttribute("x1", lx);
          hl.setAttribute("x2", lx);
        }
        const rows = series.map((s) => {
          const pt = s.pts.find((p) => p.lap === lapGuess);
          return pt ? `<div style="display:flex;justify-content:space-between;gap:12px"><span style="color:${s.color};font-weight:700">${esc(s.drv.tla)}</span><span class="mono">${fmtLapTime(pt.t)}</span></div>` : "";
        }).filter(Boolean).join("");
        if (rows && tooltip) {
          tooltip.innerHTML = `<div style="font-weight:800;margin-bottom:4px;color:var(--text-dim)">LAP ${lapGuess}</div>${rows}`;
          tooltip.classList.remove("hidden");
        } else {
          tooltip?.classList.add("hidden");
        }
      };
      svg.onmouseleave = () => {
        tooltip?.classList.add("hidden");
        const hl = document.getElementById("ltFullHoverLine");
        if (hl) { hl.setAttribute("x1", "-10"); hl.setAttribute("x2", "-10"); }
      };
    }

    // Lap matrix table (newest lap first)
    const headerCols = plotDrvs.map((d) => `<th style="border-top:2px solid #${d.teamColour || "64748b"}">${esc(d.tla)} <small>P${d.position}</small></th>`).join("");
    const oaBest = Math.min(...allTimes);
    const pbByNum = {};
    for (const d of plotDrvs) {
      const ts = (rawMap[d.racingNumber] || []).map((p) => p.t);
      pbByNum[d.racingNumber] = ts.length ? Math.min(...ts) : Infinity;
    }

    let rowsHtml = "";
    for (let l = maxLap; l >= 1; l--) {
      const tds = plotDrvs.map((d) => {
        const pt = (rawMap[d.racingNumber] || []).find((p) => p.lap === l);
        if (!pt) return `<td class="mono time-dim">–</td>`;
        let cls = "";
        if (Math.abs(pt.t - oaBest) < 0.001) cls = "time-oa";
        else if (Math.abs(pt.t - pbByNum[d.racingNumber]) < 0.001) cls = "time-pb";
        const compBadge = pt.pit && pt.compound ? `<span class="lt-pit-tag">${esc(pt.compound[0])}</span>` : "";
        return `<td class="mono ${cls}">${fmtLapTime(pt.t)}${compBadge}</td>`;
      }).join("");
      rowsHtml += `<tr><td class="mono lt-lap-col">L${l}</td>${tds}</tr>`;
    }
    matrixWrap.innerHTML = `<table class="lt-matrix-table"><thead><tr><th>LAP</th>${headerCols}</tr></thead><tbody>${rowsHtml}</tbody></table>`;
  }

  // ==================== 12 INTERACTIVE CHARTS ====================

  function renderChartControls(controlsEl) {
    if (!controlsEl) return;
    if (activeChart === "positions") {
      controlsEl.innerHTML = `<span class="ct-hint">Hover over any lap to inspect positions &amp; movers</span>`;
    } else if (activeChart === "gap") {
      controlsEl.innerHTML = `
        <button class="chip ${gapCapSec === 120 ? "active" : ""}" id="chGapCap120" type="button">Cap &lt; 120s</button>
        <button class="chip ${gapCapSec === Infinity ? "active" : ""}" id="chGapCapAll" type="button">All Gaps</button>`;
      document.getElementById("chGapCap120")?.addEventListener("click", () => { gapCapSec = 120; renderChartsView(); });
      document.getElementById("chGapCapAll")?.addEventListener("click", () => { gapCapSec = Infinity; renderChartsView(); });
    } else if (activeChart === "evolution") {
      controlsEl.innerHTML = `
        <button class="chip ${chartHideOutliers ? "active" : ""}" id="chEvoOutHide" type="button">Hide Pit/SC</button>
        <button class="chip ${!chartHideOutliers ? "active" : ""}" id="chEvoOutShow" type="button">Show All</button>`;
      document.getElementById("chEvoOutHide")?.addEventListener("click", () => { chartHideOutliers = true; renderChartsView(); });
      document.getElementById("chEvoOutShow")?.addEventListener("click", () => { chartHideOutliers = false; renderChartsView(); });
    } else if (activeChart === "degradation") {
      const comps = ["ALL", "SOFT", "MEDIUM", "HARD"];
      controlsEl.innerHTML = comps.map((c) =>
        `<button class="chip ${degCompoundFilter === c ? "active" : ""}" data-deg-comp="${c}" type="button">${c}</button>`
      ).join("");
      controlsEl.querySelectorAll("[data-deg-comp]").forEach((b) => {
        b.addEventListener("click", () => { degCompoundFilter = b.dataset.degComp; renderChartsView(); });
      });
    } else {
      controlsEl.innerHTML = "";
    }
  }

  function renderRacePositionsChart(bodyEl, data) {
    const { drivers, rawMap, maxLap } = data;
    const validDrvs = drivers.filter((d) => (rawMap[d.racingNumber] || []).length > 0);
    if (!validDrvs.length || maxLap < 1) {
      bodyEl.innerHTML = `<div class="empty-state">Waiting for race lap data to plot Race Positions…</div>`;
      return;
    }

    const totalPos = Math.max(validDrvs.length, ...validDrvs.map((d) => d.position < 99 ? d.position : 0));
    const W = 1240;
    const H = Math.max(460, totalPos * 23 + 64);
    const padL = 46, padR = 76, padT = 24, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const minLap = maxLap >= 2 ? 1 : 1;
    const spanL = Math.max(1, maxLap - minLap);

    const xOf = (lap) => padL + ((lap - minLap) / spanL) * plotW;
    const yOf = (pos) => padT + ((pos - 1) / Math.max(1, totalPos - 1)) * plotH;

    let gridSvg = "";
    for (let p = 1; p <= totalPos; p++) {
      const y = yOf(p).toFixed(1);
      gridSvg += `<line class="rc-grid-h" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
      gridSvg += `<text class="rc-y-lbl" x="${padL - 10}" y="${Number(y) + 3.5}" text-anchor="end">P${p}</text>`;
    }
    const lapStep = maxLap > 30 ? 2 : 1;
    for (let l = minLap; l <= maxLap; l += lapStep) {
      const x = xOf(l).toFixed(1);
      gridSvg += `<line class="rc-grid-v" x1="${x}" y1="${padT}" x2="${x}" y2="${H - padB}" />`;
      gridSvg += `<text class="rc-x-lbl" x="${x}" y="${H - 10}" text-anchor="middle">${l}</text>`;
    }

    // Build smooth cubic Bezier curves + pit compound nodes + right-edge driver avatars
    let linesSvg = "";
    let nodesSvg = "";
    let avatarsSvg = "";
    let defsSvg = "";

    const seriesList = [];
    for (const d of validDrvs) {
      const pts = (rawMap[d.racingNumber] || []).filter((p) => Number.isFinite(p.pos) && p.pos >= 1 && p.pos <= totalPos + 2);
      if (!pts.length) continue;
      const color = `#${d.teamColour || "94a3b8"}`;
      const coords = pts.map((p) => ({ lap: p.lap, pos: p.pos, x: xOf(p.lap), y: yOf(p.pos), pt: p }));

      let pathD = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
      for (let i = 1; i < coords.length; i++) {
        const a = coords[i - 1], b = coords[i];
        const dx = (b.x - a.x) * 0.45;
        pathD += ` C ${(a.x + dx).toFixed(1)} ${a.y.toFixed(1)}, ${(b.x - dx).toFixed(1)} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
      }
      linesSvg += `<path class="pos-trace" data-num="${esc(d.racingNumber)}" d="${pathD}" stroke="${color}" />`;

      // Lap dots + pit compound nodes
      let prevComp = "";
      for (let i = 0; i < coords.length; i++) {
        const c = coords[i];
        const comp = (c.pt.compound || "").toUpperCase();
        const isPitStop = Boolean(c.pt.pit) || (i > 0 && comp && prevComp && comp !== prevComp);
        if (comp) prevComp = comp;
        if (isPitStop && comp && comp !== "UNKNOWN") {
          const fill = COMP_COLOR[comp] || "#64748b";
          const txt = COMP_TEXT[comp] || "#fff";
          nodesSvg += `
            <g class="pos-pit-node" data-num="${esc(d.racingNumber)}" transform="translate(${c.x.toFixed(1)}, ${c.y.toFixed(1)})">
              <circle r="7.2" fill="#090d16" stroke="${fill}" stroke-width="2" />
              <text y="0.5" fill="${fill}" font-size="8.5" font-weight="900" text-anchor="middle" dominant-baseline="central">${comp[0]}</text>
            </g>`;
        } else {
          nodesSvg += `<circle class="pos-lap-dot" data-num="${esc(d.racingNumber)}" data-lap="${c.lap}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2.2" fill="${color}" />`;
        }
      }

      // Right-edge avatar / TLA badge
      const last = coords[coords.length - 1];
      const ax = (W - padR + 22).toFixed(1);
      const ay = last.y.toFixed(1);
      const clipId = `avClip_${d.racingNumber}`;
      if (d.headshotUrl) {
        defsSvg += `<clipPath id="${clipId}"><circle cx="${ax}" cy="${ay}" r="10.5" /></clipPath>`;
        avatarsSvg += `
          <g class="pos-avatar-group" data-num="${esc(d.racingNumber)}">
            <circle cx="${ax}" cy="${ay}" r="11.5" fill="#0f162b" stroke="${color}" stroke-width="2" />
            <image href="${esc(d.headshotUrl)}" x="${Number(ax) - 11}" y="${Number(ay) - 11}" width="22" height="22" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMin slice" />
            <text x="${Number(ax) + 15}" y="${Number(ay) + 3}" class="pos-av-tla">${esc(d.tla)}</text>
          </g>`;
      } else {
        avatarsSvg += `
          <g class="pos-avatar-group" data-num="${esc(d.racingNumber)}">
            <rect x="${Number(ax) - 13}" y="${Number(ay) - 8}" width="32" height="16" rx="8" fill="${color}" />
            <text x="${Number(ax) + 3}" y="${Number(ay) + 3}" class="pos-av-pill-txt" fill="${contrastText(d.teamColour)}">${esc(d.tla)}</text>
          </g>`;
      }

      seriesList.push({ drv: d, color, coords });
    }

    bodyEl.innerHTML = `
      <div class="pos-chart-wrap" id="posChartWrap">
        <svg id="posChartSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>${defsSvg}</defs>
          ${gridSvg}
          <line id="posHoverLine" x1="-20" y1="${padT}" x2="-20" y2="${H - padB}" stroke="rgba(255,255,255,0.4)" stroke-dasharray="4 3" />
          <g id="posLinesLayer">${linesSvg}</g>
          <g id="posNodesLayer">${nodesSvg}</g>
          <g id="posAvatarsLayer">${avatarsSvg}</g>
        </svg>
        <div class="pos-hover-card hidden" id="posHoverCard"></div>
      </div>`;

    const svg = document.getElementById("posChartSvg");
    const hoverLine = document.getElementById("posHoverLine");
    const hoverCard = document.getElementById("posHoverCard");
    const wrap = document.getElementById("posChartWrap");

    svg.onmousemove = (e) => {
      const rect = svg.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * W;
      const sy = ((e.clientY - rect.top) / rect.height) * H;
      const lap = Math.max(minLap, Math.min(maxLap, Math.round(minLap + ((sx - padL) / plotW) * spanL)));
      const lx = xOf(lap).toFixed(1);
      hoverLine.setAttribute("x1", lx);
      hoverLine.setAttribute("x2", lx);

      // Find driver nearest cursor Y on this lap
      let hoveredNum = null;
      let bestDy = Infinity;
      const atLap = [];
      for (const s of seriesList) {
        const pt = s.coords.find((c) => c.lap === lap);
        if (!pt) continue;
        const prev = s.coords.find((c) => c.lap === lap - 1);
        const delta = prev ? (prev.pos - pt.pos) : 0;
        atLap.push({ drv: s.drv, color: s.color, pos: pt.pos, delta });
        const dy = Math.abs(pt.y - sy);
        if (dy < bestDy) {
          bestDy = dy;
          hoveredNum = s.drv.racingNumber;
        }
      }
      if (bestDy > 26) hoveredNum = null;

      svg.querySelectorAll(".pos-trace").forEach((el) => {
        const match = hoveredNum && el.dataset.num === hoveredNum;
        el.classList.toggle("highlighted", Boolean(match));
        el.classList.toggle("dimmed", Boolean(hoveredNum && !match));
      });

      if (!atLap.length) {
        hoverCard.classList.add("hidden");
        return;
      }
      atLap.sort((a, b) => a.pos - b.pos);
      const movers = atLap.filter((x) => x.delta !== 0).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 4);
      const moversHtml = movers.length
        ? `<div class="phc-movers">${movers.map((m) =>
            `<span class="${m.delta > 0 ? "up" : "down"}">${m.delta > 0 ? "▲" : "▼"} ${esc(m.drv.tla)} ${m.delta > 0 ? `+${m.delta}` : m.delta}</span>`
          ).join("")}</div>`
        : "";

      hoverCard.innerHTML = `
        <div class="phc-head">Lap ${lap}</div>
        <div class="phc-list">
          ${atLap.map((r) => `
            <div class="phc-row ${hoveredNum === r.drv.racingNumber ? "active" : ""}">
              <span class="mono phc-p">${r.pos}</span>
              <span class="phc-tla" style="color:${r.color}">${esc(r.drv.tla)}</span>
            </div>`).join("")}
        </div>
        ${moversHtml}`;

      hoverCard.classList.remove("hidden");
      const wrapRect = wrap.getBoundingClientRect();
      const cardW = 148;
      const mouseX = e.clientX - wrapRect.left;
      const leftPos = (mouseX + cardW + 24 > wrapRect.width) ? Math.max(8, mouseX - cardW - 18) : mouseX + 18;
      hoverCard.style.left = `${leftPos}px`;
    };

    svg.onmouseleave = () => {
      hoverLine.setAttribute("x1", "-20");
      hoverLine.setAttribute("x2", "-20");
      hoverCard.classList.add("hidden");
      svg.querySelectorAll(".pos-trace").forEach((el) => el.classList.remove("highlighted", "dimmed"));
    };
  }

  function renderGapToLeaderChart(bodyEl, data) {
    const { drivers, rawMap, maxLap } = data;
    const plotDrvs = getPlotDrivers(10);
    const series = [];
    const allGaps = [];
    for (const d of plotDrvs) {
      const pts = (rawMap[d.racingNumber] || []).filter((p) => Number.isFinite(p.gapSec) && p.gapSec <= gapCapSec);
      if (!pts.length) continue;
      for (const p of pts) allGaps.push(p.gapSec);
      series.push({ drv: d, color: `#${d.teamColour || "94a3b8"}`, pts });
    }
    if (!series.length) {
      bodyEl.innerHTML = `<div class="empty-state">No gap-to-leader telemetry available yet.</div>`;
      return;
    }

    const W = 1200, H = 480, padL = 62, padR = 60, padT = 22, padB = 34;
    const maxG = Math.max(5, Math.ceil(Math.max(...allGaps) / 5) * 5);
    const spanL = Math.max(1, maxLap - 1);
    const xOf = (l) => padL + ((l - 1) / spanL) * (W - padL - padR);
    const yOf = (g) => padT + (g / maxG) * (H - padT - padB);

    let html = "";
    for (let i = 0; i <= 6; i++) {
      const gv = (maxG * i) / 6;
      const y = yOf(gv).toFixed(1);
      html += `<line class="rc-grid-h" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
      html += `<text class="rc-y-lbl" x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end">${gv === 0 ? "LDR" : `+${gv.toFixed(0)}s`}</text>`;
    }
    const step = maxLap > 30 ? 2 : 1;
    for (let l = 1; l <= maxLap; l += step) {
      html += `<text class="rc-x-lbl" x="${xOf(l).toFixed(1)}" y="${H - 10}" text-anchor="middle">${l}</text>`;
    }
    for (const s of series) {
      const coords = s.pts.map((p) => `${xOf(p.lap).toFixed(1)},${yOf(p.gapSec).toFixed(1)}`).join(" ");
      html += `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${coords}" opacity="0.9" />`;
      const last = s.pts[s.pts.length - 1];
      html += `<text x="${(xOf(last.lap) + 6).toFixed(1)}" y="${(yOf(last.gapSec) + 3).toFixed(1)}" fill="${s.color}" font-size="10" font-weight="800">${esc(s.drv.tla)}</text>`;
    }
    html += `<line id="gapHoverLine" x1="-20" y1="${padT}" x2="-20" y2="${H - padB}" stroke="rgba(255,255,255,0.4)" stroke-dasharray="4 3" />`;

    bodyEl.innerHTML = `
      <div class="pos-chart-wrap" id="gapChartWrap">
        <svg id="gapChartSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${html}</svg>
        <div class="pos-hover-card hidden" id="gapHoverCard"></div>
      </div>`;

    const svg = document.getElementById("gapChartSvg");
    const hl = document.getElementById("gapHoverLine");
    const hc = document.getElementById("gapHoverCard");
    const wrap = document.getElementById("gapChartWrap");
    svg.onmousemove = (e) => {
      const rect = svg.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * W;
      const lap = Math.max(1, Math.min(maxLap, Math.round(1 + ((sx - padL) / (W - padL - padR)) * spanL)));
      hl.setAttribute("x1", xOf(lap).toFixed(1));
      hl.setAttribute("x2", xOf(lap).toFixed(1));
      const rows = series.map((s) => {
        const pt = s.pts.find((p) => p.lap === lap);
        return pt ? { tla: s.drv.tla, color: s.color, gap: pt.gapSec } : null;
      }).filter(Boolean).sort((a, b) => a.gap - b.gap);
      if (!rows.length) { hc.classList.add("hidden"); return; }
      hc.innerHTML = `<div class="phc-head">Lap ${lap} · Gap</div><div class="phc-list">${rows.map((r, i) =>
        `<div class="phc-row"><span class="mono phc-p">${i + 1}</span><span class="phc-tla" style="color:${r.color}">${esc(r.tla)}</span><span class="mono" style="margin-left:auto;font-size:10px;color:var(--text-dim)">${r.gap === 0 ? "LDR" : `+${r.gap.toFixed(1)}s`}</span></div>`
      ).join("")}</div>`;
      hc.classList.remove("hidden");
      const wr = wrap.getBoundingClientRect();
      const mx = e.clientX - wr.left;
      hc.style.left = `${mx + 180 > wr.width ? Math.max(8, mx - 170) : mx + 18}px`;
    };
    svg.onmouseleave = () => { hl.setAttribute("x1", "-20"); hl.setAttribute("x2", "-20"); hc.classList.add("hidden"); };
  }

  function renderTyreStrategyChart(bodyEl, data) {
    const { drivers, rawMap, maxLap } = data;
    if (!drivers.length) {
      bodyEl.innerHTML = `<div class="empty-state">No stint strategy data available.</div>`;
      return;
    }
    const totalLaps = Math.max(maxLap, state?.session?.totalLaps || 0, 1);

    const rowsHtml = drivers.map((d) => {
      let stints = [];
      if (d.stints && d.stints.length) {
        let cursor = 1;
        stints = d.stints.map((s) => {
          const len = Math.max(1, (s.totalLaps || 0) - (s.startLaps || 0));
          const start = cursor;
          const end = Math.min(totalLaps, start + len - 1);
          cursor = end + 1;
          return { compound: (s.compound || "UNKNOWN").toUpperCase(), start, end, laps: len };
        });
      } else {
        const pts = rawMap[d.racingNumber] || [];
        for (const p of pts) {
          const c = (p.compound || "UNKNOWN").toUpperCase();
          if (!stints.length || stints[stints.length - 1].compound !== c) {
            stints.push({ compound: c, start: p.lap, end: p.lap, laps: 1 });
          } else {
            stints[stints.length - 1].end = p.lap;
            stints[stints.length - 1].laps++;
          }
        }
      }

      const bars = stints.map((st) => {
        const wPct = Math.max(2, ((st.end - st.start + 1) / totalLaps) * 100);
        const bg = COMP_COLOR[st.compound] || "#64748b";
        const fg = COMP_TEXT[st.compound] || "#fff";
        return `<div class="strat-seg" style="width:${wPct.toFixed(2)}%;background:${bg};color:${fg}" title="${st.compound} · L${st.start}–L${st.end} (${st.laps}L)">${wPct > 7 ? `${st.compound[0]} · ${st.laps}L` : st.compound[0]}</div>`;
      }).join("");

      return `
        <div class="strat-row">
          <div class="strat-drv">
            <span class="mono strat-pos">P${d.position < 99 ? d.position : "–"}</span>
            ${teamLogoSvg(d.teamName, "dark", null, 14)}
            <span class="strat-tla" style="color:#${d.teamColour || "fff"}">${esc(d.tla)}</span>
          </div>
          <div class="strat-bar-track">${bars || `<span style="color:var(--text-muted);font-size:10px">No stint data</span>`}</div>
        </div>`;
    }).join("");

    bodyEl.innerHTML = `
      <div class="strat-legend">
        <span><i style="background:#ef4444"></i>Soft</span>
        <span><i style="background:#eab308"></i>Medium</span>
        <span><i style="background:#e2e8f0"></i>Hard</span>
        <span><i style="background:#22c55e"></i>Inter</span>
        <span><i style="background:#3b82f6"></i>Wet</span>
        <span class="mono" style="margin-left:auto;color:var(--text-muted)">Race Distance: ${totalLaps} Laps</span>
      </div>
      <div class="strat-list">${rowsHtml}</div>`;
  }

  function renderFastestLapsChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const rows = drivers.map((d) => {
      const pts = (rawMap[d.racingNumber] || []).map((p) => p.t).filter((x) => Number.isFinite(x) && x > 20);
      const best = d.bestLapSec || (pts.length ? Math.min(...pts) : null);
      return { drv: d, best };
    }).filter((r) => r.best !== null).sort((a, b) => a.best - b.best);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">No fastest lap data recorded yet.</div>`;
      return;
    }
    const minT = rows[0].best;
    const maxDelta = Math.max(1.5, rows[rows.length - 1].best - minT);

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r, i) => {
      const delta = r.best - minT;
      const pct = 18 + (delta / maxDelta) * 78;
      const col = `#${r.drv.teamColour || "64748b"}`;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl"><span class="mono">${i + 1}</span>${teamLogoSvg(r.drv.teamName, "dark", null, 13)}<b>${esc(r.drv.tla)}</b></div>
          <div class="hbar-track"><div class="hbar-fill ${i === 0 ? "is-oa" : ""}" style="width:${pct.toFixed(1)}%;background:${col}"></div></div>
          <div class="hbar-val mono">${fmtLapTime(r.best)} <small>${i === 0 ? "FASTEST" : `+${delta.toFixed(3)}s`}</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderEvolutionChart(bodyEl, data) {
    const { rawMap, maxLap } = data;
    const plotDrvs = getPlotDrivers(6);
    const rawSeries = [];
    const allTimes = [];
    for (const d of plotDrvs) {
      const pts = rawMap[d.racingNumber] || [];
      if (!pts.length) continue;
      for (const p of pts) allTimes.push(p.t);
      rawSeries.push({ drv: d, color: `#${d.teamColour || "94a3b8"}`, pts });
    }
    if (!rawSeries.length) {
      bodyEl.innerHTML = `<div class="empty-state">Collecting lap history…</div>`;
      return;
    }
    const med = medianOf(allTimes);
    const ceiling = chartHideOutliers ? med * 1.075 : Infinity;
    const vals = [];
    const series = rawSeries.map((s) => {
      const pts = s.pts.filter((p) => p.t <= ceiling);
      for (const p of pts) vals.push(p.t);
      return { ...s, pts };
    }).filter((s) => s.pts.length);

    const W = 1200, H = 470, padL = 64, padR = 54, padT = 20, padB = 34;
    const minT = Math.floor((Math.min(...vals) - 0.3) * 2) / 2;
    const maxT = Math.ceil((Math.max(...vals) + 0.3) * 2) / 2;
    const spanT = Math.max(1.0, maxT - minT);
    const spanL = Math.max(1, maxLap - 1);
    const xOf = (l) => padL + ((l - 1) / spanL) * (W - padL - padR);
    const yOf = (t) => padT + ((maxT - t) / spanT) * (H - padT - padB);

    let html = "";
    for (let i = 0; i <= 6; i++) {
      const tv = minT + (spanT * i) / 6;
      const y = yOf(tv).toFixed(1);
      html += `<line class="rc-grid-h" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
      html += `<text class="rc-y-lbl" x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end">${fmtLapTime(tv)}</text>`;
    }
    const step = maxLap > 30 ? 2 : 1;
    for (let l = 1; l <= maxLap; l += step) {
      html += `<text class="rc-x-lbl" x="${xOf(l).toFixed(1)}" y="${H - 10}" text-anchor="middle">${l}</text>`;
    }
    for (const s of series) {
      const coords = s.pts.map((p) => `${xOf(p.lap).toFixed(1)},${yOf(p.t).toFixed(1)}`).join(" ");
      html += `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${coords}" opacity="0.92" />`;
      for (const p of s.pts) {
        html += `<circle cx="${xOf(p.lap).toFixed(1)}" cy="${yOf(p.t).toFixed(1)}" r="2.3" fill="${s.color}" />`;
      }
    }
    html += `<line id="evoHoverLine" x1="-20" y1="${padT}" x2="-20" y2="${H - padB}" stroke="rgba(255,255,255,0.4)" stroke-dasharray="4 3" />`;
    bodyEl.innerHTML = `<div class="pos-chart-wrap" id="evoWrap"><svg id="evoSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${html}</svg><div class="pos-hover-card hidden" id="evoCard"></div></div>`;

    const svg = document.getElementById("evoSvg");
    const hl = document.getElementById("evoHoverLine");
    const hc = document.getElementById("evoCard");
    const wrap = document.getElementById("evoWrap");
    svg.onmousemove = (e) => {
      const rect = svg.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * W;
      const lap = Math.max(1, Math.min(maxLap, Math.round(1 + ((sx - padL) / (W - padL - padR)) * spanL)));
      hl.setAttribute("x1", xOf(lap).toFixed(1));
      hl.setAttribute("x2", xOf(lap).toFixed(1));
      const rows = series.map((s) => {
        const pt = s.pts.find((p) => p.lap === lap);
        return pt ? { tla: s.drv.tla, color: s.color, t: pt.t } : null;
      }).filter(Boolean).sort((a, b) => a.t - b.t);
      if (!rows.length) { hc.classList.add("hidden"); return; }
      hc.innerHTML = `<div class="phc-head">Lap ${lap}</div><div class="phc-list">${rows.map((r, i) =>
        `<div class="phc-row"><span class="mono phc-p">${i + 1}</span><span class="phc-tla" style="color:${r.color}">${esc(r.tla)}</span><span class="mono" style="margin-left:auto;font-size:10px">${fmtLapTime(r.t)}</span></div>`
      ).join("")}</div>`;
      hc.classList.remove("hidden");
      const wr = wrap.getBoundingClientRect();
      const mx = e.clientX - wr.left;
      hc.style.left = `${mx + 185 > wr.width ? Math.max(8, mx - 175) : mx + 18}px`;
    };
    svg.onmouseleave = () => { hl.setAttribute("x1", "-20"); hl.setAttribute("x2", "-20"); hc.classList.add("hidden"); };
  }

  function renderPaceDriversChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const rows = drivers.map((d) => {
      const clean = cleanLapsForDriver(rawMap[d.racingNumber] || []).map((p) => p.t).sort((a, b) => a - b);
      if (!clean.length) return null;
      const med = medianOf(clean);
      const q25 = quantile(clean, 0.25);
      const q75 = quantile(clean, 0.75);
      return { drv: d, med, q25, q75, count: clean.length };
    }).filter(Boolean).sort((a, b) => a.med - b.med);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">Need at least 2 clean laps to compute driver race pace.</div>`;
      return;
    }
    const minT = Math.min(...rows.map((r) => r.q25)) - 0.15;
    const maxT = Math.max(...rows.map((r) => r.q75)) + 0.15;
    const span = Math.max(0.8, maxT - minT);

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r, i) => {
      const lPct = ((r.q25 - minT) / span) * 100;
      const wPct = Math.max(2, ((r.q75 - r.q25) / span) * 100);
      const mPct = ((r.med - minT) / span) * 100;
      const col = `#${r.drv.teamColour || "64748b"}`;
      const delta = r.med - rows[0].med;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl"><span class="mono">${i + 1}</span>${teamLogoSvg(r.drv.teamName, "dark", null, 13)}<b>${esc(r.drv.tla)}</b></div>
          <div class="hbar-track">
            <div class="pace-iqr-bar" style="left:${lPct.toFixed(1)}%;width:${wPct.toFixed(1)}%;background:${col}"></div>
            <div class="pace-med-dot" style="left:${mPct.toFixed(1)}%;border-color:${col}"></div>
          </div>
          <div class="hbar-val mono">${fmtLapTime(r.med)} <small>${i === 0 ? "BENCHMARK" : `+${delta.toFixed(3)}s`} (${r.count}L)</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderPaceTeamsChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const byTeam = new Map();
    for (const d of drivers) {
      const key = typeof canonTeamKey === "function" ? canonTeamKey(d.teamName) : d.teamName;
      if (!key) continue;
      const clean = cleanLapsForDriver(rawMap[d.racingNumber] || []).map((p) => p.t);
      if (!clean.length) continue;
      const prev = byTeam.get(key) || { key, name: d.teamName, color: d.teamColour || "64748b", times: [] };
      prev.times.push(...clean);
      byTeam.set(key, prev);
    }
    const rows = Array.from(byTeam.values()).map((t) => ({
      ...t,
      med: medianOf(t.times),
    })).sort((a, b) => a.med - b.med);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">Need clean laps to compute constructor pace.</div>`;
      return;
    }
    const base = rows[0].med;
    const maxD = Math.max(0.8, rows[rows.length - 1].med - base);

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r, i) => {
      const delta = r.med - base;
      const pct = 20 + (delta / maxD) * 76;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl hbar-lbl-wide"><span class="mono">${i + 1}</span>${teamLogoSvg(r.name, "dark", null, 15)}<b>${esc(r.name)}</b></div>
          <div class="hbar-track"><div class="hbar-fill" style="width:${pct.toFixed(1)}%;background:#${r.color}"></div></div>
          <div class="hbar-val mono">${fmtLapTime(r.med)} <small>${i === 0 ? "FASTEST" : `+${delta.toFixed(3)}s`}</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderTyreDegradationChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const buckets = {};
    for (const d of drivers) {
      const pts = rawMap[d.racingNumber] || [];
      const clean = cleanLapsForDriver(pts);
      const cleanSet = new Set(clean.map((p) => p.lap));
      let stintAge = 0;
      let prevComp = "";
      for (const p of pts) {
        const comp = (p.compound || "").toUpperCase();
        if (!comp || comp === "UNKNOWN") continue;
        if (p.pit || (prevComp && comp !== prevComp)) stintAge = 1;
        else stintAge++;
        prevComp = comp;
        if (!cleanSet.has(p.lap)) continue;
        if (degCompoundFilter !== "ALL" && comp !== degCompoundFilter) continue;
        buckets[comp] = buckets[comp] || {};
        buckets[comp][stintAge] = buckets[comp][stintAge] || [];
        buckets[comp][stintAge].push(p.t);
      }
    }

    const compKeys = Object.keys(buckets).filter((c) => Object.keys(buckets[c]).length >= 2);
    if (!compKeys.length) {
      bodyEl.innerHTML = `<div class="empty-state">Not enough multi-lap stint compound data for degradation curves yet.</div>`;
      return;
    }

    const allPts = [];
    const series = [];
    for (const comp of compKeys) {
      const pts = Object.keys(buckets[comp]).map(Number).sort((a, b) => a - b).map((age) => ({
        age,
        t: medianOf(buckets[comp][age]),
      }));
      // Linear regression slope (s/lap)
      const n = pts.length;
      const mx = pts.reduce((s, p) => s + p.age, 0) / n;
      const my = pts.reduce((s, p) => s + p.t, 0) / n;
      const num = pts.reduce((s, p) => s + (p.age - mx) * (p.t - my), 0);
      const den = pts.reduce((s, p) => s + (p.age - mx) ** 2, 0) || 1;
      const slope = num / den;
      for (const p of pts) allPts.push(p);
      series.push({ comp, color: COMP_COLOR[comp] || "#94a3b8", pts, slope });
    }

    const maxAge = Math.max(5, ...allPts.map((p) => p.age));
    const minT = Math.min(...allPts.map((p) => p.t)) - 0.3;
    const maxT = Math.max(...allPts.map((p) => p.t)) + 0.3;
    const spanT = Math.max(0.8, maxT - minT);

    const W = 1200, H = 430, padL = 64, padR = 30, padT = 20, padB = 34;
    const xOf = (a) => padL + ((a - 1) / Math.max(1, maxAge - 1)) * (W - padL - padR);
    const yOf = (t) => padT + ((maxT - t) / spanT) * (H - padT - padB);

    let svgHtml = "";
    for (let i = 0; i <= 5; i++) {
      const tv = minT + (spanT * i) / 5;
      const y = yOf(tv).toFixed(1);
      svgHtml += `<line class="rc-grid-h" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`;
      svgHtml += `<text class="rc-y-lbl" x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end">${fmtLapTime(tv)}</text>`;
    }
    const ageStep = maxAge > 25 ? 2 : 1;
    for (let a = 1; a <= maxAge; a += ageStep) {
      svgHtml += `<text class="rc-x-lbl" x="${xOf(a).toFixed(1)}" y="${H - 10}" text-anchor="middle">${a}L</text>`;
    }
    for (const s of series) {
      const coords = s.pts.map((p) => `${xOf(p.age).toFixed(1)},${yOf(p.t).toFixed(1)}`).join(" ");
      svgHtml += `<polyline fill="none" stroke="${s.color}" stroke-width="2.4" points="${coords}" />`;
      for (const p of s.pts) {
        svgHtml += `<circle cx="${xOf(p.age).toFixed(1)}" cy="${yOf(p.t).toFixed(1)}" r="3" fill="${s.color}" />`;
      }
    }

    const summaryBar = series.map((s) =>
      `<span class="deg-pill" style="border-color:${s.color};color:${s.color}"><b>${s.comp}</b> ${s.slope >= 0 ? "+" : ""}${s.slope.toFixed(3)}s / lap</span>`
    ).join("");

    bodyEl.innerHTML = `
      <div class="deg-summary">${summaryBar}</div>
      <div class="pos-chart-wrap"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${svgHtml}</svg></div>`;
  }

  function renderAveragePositionsChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const rows = drivers.map((d) => {
      const positions = (rawMap[d.racingNumber] || []).map((p) => p.pos).filter((x) => Number.isFinite(x));
      if (!positions.length) return null;
      const avg = positions.reduce((a, b) => a + b, 0) / positions.length;
      return {
        drv: d,
        avg,
        minP: Math.min(...positions),
        maxP: Math.max(...positions),
      };
    }).filter(Boolean).sort((a, b) => a.avg - b.avg);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">No race position history yet.</div>`;
      return;
    }
    const maxP = Math.max(20, ...rows.map((r) => r.maxP));

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r, i) => {
      const lPct = ((r.minP - 1) / Math.max(1, maxP - 1)) * 92;
      const wPct = Math.max(2, ((r.maxP - r.minP) / Math.max(1, maxP - 1)) * 92);
      const aPct = ((r.avg - 1) / Math.max(1, maxP - 1)) * 92;
      const col = `#${r.drv.teamColour || "64748b"}`;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl"><span class="mono">${i + 1}</span>${teamLogoSvg(r.drv.teamName, "dark", null, 13)}<b>${esc(r.drv.tla)}</b></div>
          <div class="hbar-track">
            <div class="pace-iqr-bar" style="left:${lPct.toFixed(1)}%;width:${wPct.toFixed(1)}%;background:${col}"></div>
            <div class="pace-med-dot" style="left:${aPct.toFixed(1)}%;border-color:${col}"></div>
          </div>
          <div class="hbar-val mono">Avg P${r.avg.toFixed(1)} <small>(P${r.minP}–P${r.maxP})</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderTrafficCleanAirChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const rows = drivers.map((d) => {
      const clean = cleanLapsForDriver(rawMap[d.racingNumber] || []);
      if (!clean.length) return null;
      const air = clean.filter((p) => p.pos === 1 || p.intervalSec == null || p.intervalSec >= 1.5);
      const traf = clean.filter((p) => p.pos !== 1 && p.intervalSec != null && p.intervalSec < 1.5);
      const airPct = (air.length / clean.length) * 100;
      const airMed = medianOf(air.map((p) => p.t));
      const trafMed = medianOf(traf.map((p) => p.t));
      return { drv: d, airPct, airLaps: air.length, trafLaps: traf.length, airMed, trafMed };
    }).filter(Boolean).sort((a, b) => b.airPct - a.airPct);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">Collecting interval &amp; clean-air lap data…</div>`;
      return;
    }

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r) => {
      const paceDiff = (r.airMed && r.trafMed) ? (r.trafMed - r.airMed) : null;
      const paceText = paceDiff !== null
        ? `Traffic ${paceDiff >= 0 ? "+" : ""}${paceDiff.toFixed(2)}s/L`
        : `${r.airLaps}L free · ${r.trafLaps}L traffic`;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl">${teamLogoSvg(r.drv.teamName, "dark", null, 13)}<b>${esc(r.drv.tla)}</b></div>
          <div class="hbar-track traffic-track">
            <div class="traffic-clean-bar" style="width:${r.airPct.toFixed(1)}%"></div>
          </div>
          <div class="hbar-val mono">${r.airPct.toFixed(0)}% Clean <small>${paceText}</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderTopSpeedChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    const rows = drivers.map((d) => {
      const histMax = Math.max(0, ...(rawMap[d.racingNumber] || []).map((p) => p.stSpeed || 0));
      const st = Math.max(Number(d.bestSpeedST || d.topSpeed || 0), histMax);
      const fl = Number(d.bestSpeedFL || 0);
      return { drv: d, st, fl };
    }).filter((r) => r.st > 100).sort((a, b) => b.st - a.st);

    if (!rows.length) {
      bodyEl.innerHTML = `<div class="empty-state">No speed trap telemetry recorded yet.</div>`;
      return;
    }
    const maxS = rows[0].st;
    const minS = Math.max(200, rows[rows.length - 1].st - 8);
    const span = Math.max(10, maxS - minS);

    bodyEl.innerHTML = `<div class="hbar-list">${rows.map((r, i) => {
      const pct = 20 + ((r.st - minS) / span) * 76;
      return `
        <div class="hbar-row">
          <div class="hbar-lbl"><span class="mono">${i + 1}</span>${teamLogoSvg(r.drv.teamName, "dark", null, 13)}<b>${esc(r.drv.tla)}</b></div>
          <div class="hbar-track"><div class="hbar-fill" style="width:${pct.toFixed(1)}%;background:#${r.drv.teamColour || "64748b"}"></div></div>
          <div class="hbar-val mono">${r.st} km/h <small>${r.fl ? `FL ${r.fl}` : ""}</small></div>
        </div>`;
    }).join("")}</div>`;
  }

  function renderDriverTimesChart(bodyEl, data) {
    const { drivers, rawMap } = data;
    if (!drivers.length) {
      bodyEl.innerHTML = `<div class="empty-state">No driver session data available.</div>`;
      return;
    }
    if (!driverTimesNum || !drivers.some((d) => d.racingNumber === driverTimesNum)) {
      driverTimesNum = (typeof selectedDrivers !== "undefined" && selectedDrivers[0]) || drivers[0].racingNumber;
    }
    const chosen = drivers.find((d) => d.racingNumber === driverTimesNum) || drivers[0];
    const pts = [...(rawMap[chosen.racingNumber] || [])].sort((a, b) => b.lap - a.lap);
    const validTimes = pts.map((p) => p.t).filter((t) => Number.isFinite(t));
    const bestT = validTimes.length ? Math.min(...validTimes) : Infinity;

    const pillsHtml = drivers.map((d) =>
      `<button type="button" class="dt-drv-pill ${d.racingNumber === chosen.racingNumber ? "active" : ""}" data-dt-num="${esc(d.racingNumber)}" style="--team-color:#${d.teamColour || "64748b"}">${esc(d.tla)}</button>`
    ).join("");

    const rowsHtml = pts.length ? pts.map((p) => {
      const isPB = Math.abs(p.t - bestT) < 0.001;
      const comp = (p.compound || "").toUpperCase();
      return `
        <tr>
          <td class="mono">L${p.lap}</td>
          <td class="mono">${p.pos ? `P${p.pos}` : "–"}</td>
          <td class="mono ${isPB ? "time-pb" : ""}">${fmtLapTime(p.t)}</td>
          <td class="mono">${p.gapSec != null ? (p.gapSec === 0 ? "LDR" : `+${p.gapSec.toFixed(3)}s`) : "–"}</td>
          <td class="mono">${p.intervalSec != null ? `+${p.intervalSec.toFixed(3)}s` : "–"}</td>
          <td class="mono">${p.s1 ? p.s1.toFixed(3) : "–"}</td>
          <td class="mono">${p.s2 ? p.s2.toFixed(3) : "–"}</td>
          <td class="mono">${p.s3 ? p.s3.toFixed(3) : "–"}</td>
          <td>${comp ? `<span class="tyre-ring tyre-${comp}" style="display:inline-grid">${comp[0]}</span>` : "–"}</td>
          <td class="mono">${p.pit ? `<span class="drv-tag tag-pit">PIT</span>` : ""}</td>
          <td class="mono">${p.stSpeed ? `${p.stSpeed}` : "–"}</td>
        </tr>`;
    }).join("") : `<tr><td colspan="11" class="empty-state">No completed laps yet for ${esc(chosen.tla)}.</td></tr>`;

    bodyEl.innerHTML = `
      <div class="dt-picker-strip">${pillsHtml}</div>
      <div class="lt-matrix-wrap">
        <table class="lt-matrix-table">
          <thead><tr><th>LAP</th><th>POS</th><th>LAP TIME</th><th>GAP</th><th>INT</th><th>S1</th><th>S2</th><th>S3</th><th>TYRE</th><th>PIT</th><th>ST km/h</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;

    bodyEl.querySelectorAll("[data-dt-num]").forEach((b) => {
      b.addEventListener("click", () => {
        driverTimesNum = b.dataset.dtNum;
        renderChartsView();
      });
    });
  }

  function renderChartsView() {
    if (!state) return;
    const meta = CHART_META[activeChart] || CHART_META.positions;
    const titleEl = document.getElementById("chartStageTitle");
    const subEl = document.getElementById("chartStageSub");
    const controlsEl = document.getElementById("chartStageControls");
    const bodyEl = document.getElementById("chartStageBody");
    if (!bodyEl) return;

    if (titleEl) titleEl.textContent = meta.title;
    if (subEl) subEl.textContent = meta.sub;
    renderChartControls(controlsEl);

    const data = getEnrichedSeries();
    switch (activeChart) {
      case "positions": renderRacePositionsChart(bodyEl, data); break;
      case "gap": renderGapToLeaderChart(bodyEl, data); break;
      case "strategy": renderTyreStrategyChart(bodyEl, data); break;
      case "fastest": renderFastestLapsChart(bodyEl, data); break;
      case "evolution": renderEvolutionChart(bodyEl, data); break;
      case "pace_drivers": renderPaceDriversChart(bodyEl, data); break;
      case "pace_teams": renderPaceTeamsChart(bodyEl, data); break;
      case "degradation": renderTyreDegradationChart(bodyEl, data); break;
      case "avg_pos": renderAveragePositionsChart(bodyEl, data); break;
      case "traffic": renderTrafficCleanAirChart(bodyEl, data); break;
      case "top_speed": renderTopSpeedChart(bodyEl, data); break;
      case "driver_times": renderDriverTimesChart(bodyEl, data); break;
    }
  }

  window.renderActiveFullView = function renderActiveFullView() {
    if (activeView === "laptimes") renderFullLapTimesView();
    else if (activeView === "charts") renderChartsView();
    else if (activeView === "track" && typeof renderTrackView === "function") renderTrackView();
    else if (activeView === "schedule" && typeof renderScheduleView === "function") renderScheduleView();
  };

  function wireChartNav() {
    document.querySelectorAll("#viewSubnav .subnav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    document.querySelector(".brand")?.addEventListener("click", () => switchView("timing"));
    document.querySelectorAll("#chartsPillBar .chart-cat-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        activeChart = pill.dataset.chart;
        document.querySelectorAll("#chartsPillBar .chart-cat-pill").forEach((x) => x.classList.toggle("active", x === pill));
        renderChartsView();
      });
    });

    document.getElementById("ltViewTop5")?.addEventListener("click", () => {
      selectedDrivers = getDriversSorted().slice(0, 5).map((d) => d.racingNumber);
      saveSelectedDrivers();
      renderSelectionViews();
    });
    document.getElementById("ltViewFavs")?.addEventListener("click", () => {
      const m = typeof getMatchedFavDriverNums === "function" ? getMatchedFavDriverNums() : [];
      if (m.length) {
        selectedDrivers = m;
        saveSelectedDrivers();
        renderSelectionViews();
      } else {
        document.getElementById("favsModal")?.classList.remove("hidden");
        if (typeof renderFavsModal === "function") renderFavsModal();
      }
    });
    document.getElementById("ltViewAll")?.addEventListener("click", () => {
      selectedDrivers = getDriversSorted().map((d) => d.racingNumber);
      saveSelectedDrivers();
      renderSelectionViews();
    });
    document.getElementById("ltViewOutliersBtn")?.addEventListener("click", (e) => {
      ltViewOutliers = !ltViewOutliers;
      e.currentTarget.classList.toggle("active", ltViewOutliers);
      e.currentTarget.textContent = ltViewOutliers ? "Hide Pit/SC Outliers" : "Showing All Laps";
      renderFullLapTimesView();
    });
  }

  wireChartNav();
})();

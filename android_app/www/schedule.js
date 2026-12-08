/* Apex Pitwall Schedule View — Interactive 3D Globe + Circuit Fly-To & Weekend Timetable */
(() => {
  const COUNTRY_ISO2 = {
    australia: "au",
    china: "cn",
    japan: "jp",
    bahrain: "bh",
    "saudi arabia": "sa",
    usa: "us",
    "united states": "us",
    italy: "it",
    monaco: "mc",
    spain: "es",
    canada: "ca",
    austria: "at",
    uk: "gb",
    "united kingdom": "gb",
    "great britain": "gb",
    belgium: "be",
    hungary: "hu",
    netherlands: "nl",
    azerbaijan: "az",
    singapore: "sg",
    mexico: "mx",
    brazil: "br",
    qatar: "qa",
    uae: "ae",
    "united arab emirates": "ae",
    portugal: "pt",
    turkey: "tr",
    "türkiye": "tr",
  };

  let schedYear = 2026;
  let schedData = null;
  let selectedRoundIdx = 0;
  let tzMode = "local"; // "local" | "track"
  let detailsOpen = false;
  let worldRings = null;
  const circuitFullCache = new Map();

  // Globe camera state
  let camLat = 20.0;
  let camLon = 40.0;
  let camZoom = 1.08;
  let flyAnim = null;
  let flyTrail = null; // { fromLat, fromLon, toLat, toLon }

  let isDragging = false;
  let dragMoved = 0;
  let lastX = 0;
  let lastY = 0;
  let pinHits = [];

  // Subtle background starfield
  const STARS = Array.from({ length: 85 }, (_, i) => ({
    x: ((i * 197 + 43) % 1000) / 1000,
    y: ((i * 313 + 71) % 1000) / 1000,
    r: (i % 3 === 0 ? 1.3 : 0.8),
    a: 0.15 + ((i * 29) % 45) / 100,
  }));

  function iso2ForCountry(country, fallbackCode) {
    const key = String(country || "").toLowerCase().trim();
    if (COUNTRY_ISO2[key]) return COUNTRY_ISO2[key];
    const fc = String(fallbackCode || "").toLowerCase();
    return fc.length === 2 ? fc : "";
  }

  function flagHtml(rnd) {
    const iso2 = iso2ForCountry(rnd.country, rnd.countryCode);
    if (!iso2) return `<span class="sched-iso-pill">${esc(rnd.countryCode || "F1")}</span>`;
    return `<img class="sched-flag-img" src="https://flagcdn.com/w40/${iso2}.png" alt="${esc(rnd.country)}" onerror="this.style.display='none'" />`;
  }

  function fmtDateRange(startStr, endStr) {
    if (!startStr) return "";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const d1 = new Date(`${startStr}T00:00:00Z`);
    const d2 = new Date(`${(endStr || startStr)}T00:00:00Z`);
    if (Number.isNaN(d1.getTime())) return startStr;
    const day1 = String(d1.getUTCDate()).padStart(2, "0");
    const day2 = String(d2.getUTCDate()).padStart(2, "0");
    const m1 = months[d1.getUTCMonth()];
    const m2 = months[d2.getUTCMonth()];
    if (m1 === m2) return `${day1}–${day2} ${m2}`;
    return `${day1} ${m1}–${day2} ${m2}`;
  }

  function fmtSessionRowTime(s) {
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if (tzMode === "track" && s.trackLocal) {
      const [dp, tp] = s.trackLocal.split("T");
      const [y, m, d] = dp.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      return {
        date: `${days[dt.getUTCDay()]} ${String(d).padStart(2, "0")} ${months[m - 1]}`,
        time: (tp || "").slice(0, 5),
      };
    }
    const dt = new Date(s.utc);
    if (Number.isNaN(dt.getTime())) return { date: "–", time: "–" };
    return {
      date: `${days[dt.getDay()]} ${String(dt.getDate()).padStart(2, "0")} ${months[dt.getMonth()]}`,
      time: `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`,
    };
  }

  function miniOutlineSvg(pts) {
    if (!pts || pts.length < 10) {
      return `<svg class="sched-mini-svg" viewBox="0 0 100 56"><circle cx="50" cy="28" r="14" fill="none" stroke="rgba(148,163,184,0.28)" stroke-width="2" stroke-dasharray="4 3"/></svg>`;
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const pad = 40;
    const vw = Math.max(100, maxX - minX + pad * 2);
    const vh = Math.max(80, maxY - minY + pad * 2);
    const d = "M " + pts.map((p) => `${p[0]} ${p[1]}`).join(" L ") + " Z";
    return `<svg class="sched-mini-svg" viewBox="${(minX - pad).toFixed(1)} ${(minY - pad).toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}" preserveAspectRatio="xMidYMid meet"><path d="${d}" /></svg>`;
  }

  async function ensureWorldLand() {
    if (worldRings) return;
    try {
      const r = await fetch("/data/world_land.json");
      if (r.ok) {
        const d = await r.json();
        worldRings = d.rings || [];
        drawGlobe();
      }
    } catch {}
  }

  async function ensureCircuitDetail(rnd) {
    if (!rnd) return;
    const key = `${rnd.circuitKey || ""}:${rnd.circuitShort || rnd.locality}`;
    if (circuitFullCache.has(key)) return;
    circuitFullCache.set(key, null);
    try {
      const qs = new URLSearchParams();
      if (rnd.circuitKey) qs.set("circuit_key", String(rnd.circuitKey));
      if (rnd.circuitShort || rnd.locality) qs.set("circuit_name", rnd.circuitShort || rnd.locality);
      const r = await fetch(`/api/circuit?${qs.toString()}`);
      if (r.ok) {
        const data = await r.json();
        if (data.available && data.points?.length) {
          circuitFullCache.set(key, data);
          if (!rnd.outline) {
            const step = Math.max(1, Math.floor(data.points.length / 68));
            rnd.outline = data.points.filter((_, idx) => idx % step === 0);
            renderScheduleCarousel();
          }
          drawGlobe();
        }
      }
    } catch {}
  }

  async function loadSchedule(year) {
    schedYear = year;
    const listEl = document.getElementById("schedSessionsList");
    if (listEl) listEl.innerHTML = `<div class="empty-state">Loading ${year} calendar…</div>`;
    try {
      const r = await fetch(`/api/schedule?year=${year}`);
      schedData = await r.json();
      const rounds = schedData.rounds || [];
      const nextIdx = rounds.findIndex((x) => x.status === "NEXT");
      selectedRoundIdx = nextIdx >= 0 ? nextIdx : 0;
      renderScheduleAll(true);
    } catch {
      if (listEl) listEl.innerHTML = `<div class="empty-state">Failed to load season schedule.</div>`;
    }
  }

  function renderScheduleCard() {
    const rounds = schedData?.rounds || [];
    const rnd = rounds[selectedRoundIdx];
    if (!rnd) return;

    const badgesEl = document.getElementById("schedRoundBadges");
    const statusCls = rnd.status === "COMPLETED" ? "st-done" : (rnd.status === "NEXT" ? "st-next" : "st-up");
    const sprintBadge = rnd.hasSprint ? `<span class="sched-sprint-badge">SPRINT</span>` : "";
    badgesEl.innerHTML = `
      <span class="sched-round-num">ROUND ${rnd.round}</span>
      ${sprintBadge}
      <span class="sched-status-badge ${statusCls}">${esc(rnd.status)}</span>`;

    document.getElementById("schedFlagWrap").innerHTML = flagHtml(rnd);
    document.getElementById("schedCountryName").textContent = rnd.country || rnd.locality;
    document.getElementById("schedOfficialName").textContent = rnd.raceName;

    const detailsBody = document.getElementById("schedDetailsBody");
    const offsetSign = rnd.gmtOffsetHours >= 0 ? "+" : "";
    detailsBody.innerHTML = `
      <div class="sd-row"><span>Circuit</span><b>${esc(rnd.circuitName)}</b></div>
      <div class="sd-row"><span>Location</span><b>${esc(rnd.locality)}, ${esc(rnd.country)}</b></div>
      <div class="sd-row"><span>Coordinates</span><b class="mono">${rnd.lat.toFixed(3)}°, ${rnd.lon.toFixed(3)}°</b></div>
      <div class="sd-row"><span>Track Timezone</span><b class="mono">UTC${offsetSign}${rnd.gmtOffsetHours}</b></div>`;

    const listEl = document.getElementById("schedSessionsList");
    listEl.innerHTML = (rnd.sessions || []).map((s) => {
      const { date, time } = fmtSessionRowTime(s);
      return `
        <div class="sched-sess-row ${s.isRace ? "is-race" : ""}">
          <span class="ss-name">${esc(s.name)}</span>
          <span class="ss-date mono">${esc(date)}</span>
          <span class="ss-time mono">${esc(time)}</span>
        </div>`;
    }).join("") || `<div class="empty-state">Timetable TBA</div>`;
  }

  function renderScheduleCarousel() {
    const carEl = document.getElementById("schedCarousel");
    const rounds = schedData?.rounds || [];
    if (!carEl) return;

    carEl.innerHTML = rounds.map((rnd, idx) => {
      const active = idx === selectedRoundIdx;
      const stCls = rnd.status === "COMPLETED" ? "st-done" : (rnd.status === "NEXT" ? "st-next" : "st-up");
      return `
        <div class="sched-card ${active ? "active" : ""}" data-r-idx="${idx}">
          <div class="sc-head">
            <span class="sc-r mono">R${rnd.round}</span>
            ${rnd.hasSprint ? `<span class="sched-sprint-badge">SPRINT</span>` : ""}
            <span class="sched-status-badge ${stCls}">${esc(rnd.status)}</span>
          </div>
          <div class="sc-body">
            <div class="sc-info">
              <div class="sc-country">${flagHtml(rnd)}<span>${esc(rnd.country || rnd.locality)}</span></div>
              <div class="sc-dates mono">${esc(fmtDateRange(rnd.startDate, rnd.endDate))}</div>
            </div>
            <div class="sc-mini-track">${miniOutlineSvg(rnd.outline)}</div>
          </div>
        </div>`;
    }).join("");

    carEl.querySelectorAll(".sched-card").forEach((card) => {
      card.addEventListener("click", () => selectRound(Number(card.dataset.rIdx), true));
    });

    const activeCard = carEl.querySelector(".sched-card.active");
    if (activeCard) {
      const targetLeft = activeCard.offsetLeft - carEl.clientWidth / 2 + activeCard.clientWidth / 2;
      carEl.scrollTo({ left: Math.max(0, targetLeft), behavior: "smooth" });
    }
  }

  function selectRound(idx, animate = true) {
    const rounds = schedData?.rounds || [];
    if (!rounds.length) return;
    const prevRnd = rounds[selectedRoundIdx];
    selectedRoundIdx = Math.max(0, Math.min(rounds.length - 1, idx));
    const rnd = rounds[selectedRoundIdx];

    renderScheduleCard();
    renderScheduleCarousel();
    ensureCircuitDetail(rnd);

    if (animate && rnd) {
      flyTrail = prevRnd && prevRnd !== rnd
        ? { fromLat: prevRnd.lat, fromLon: prevRnd.lon, toLat: rnd.lat, toLon: rnd.lon }
        : null;
      animateFlyTo(rnd.lat, rnd.lon, 11.5);
    } else if (rnd) {
      camLat = rnd.lat;
      camLon = rnd.lon;
      camZoom = 11.5;
      drawGlobe();
    }
  }

  function animateFlyTo(targetLat, targetLon, targetZoom) {
    if (flyAnim) cancelAnimationFrame(flyAnim);
    const startLat = camLat;
    const startLon = camLon;
    const startZoom = camZoom;
    let dLon = targetLon - startLon;
    if (dLon > 180) dLon -= 360;
    if (dLon < -180) dLon += 360;

    const duration = 1050;
    const t0 = performance.now();

    function easeInOutCubic(x) {
      return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    }

    function step(now) {
      const p = Math.min(1, (now - t0) / duration);
      const e = easeInOutCubic(p);
      camLat = startLat + (targetLat - startLat) * e;
      camLon = startLon + dLon * e;
      // Subtle dip in zoom mid-flight when flying far across globe
      const dist = Math.hypot(targetLat - startLat, dLon);
      const arcDip = dist > 25 ? Math.sin(Math.PI * p) * Math.min(startZoom, targetZoom) * 0.45 : 0;
      camZoom = Math.max(0.95, startZoom + (targetZoom - startZoom) * e - arcDip);
      drawGlobe();
      if (p < 1) {
        flyAnim = requestAnimationFrame(step);
      } else {
        flyAnim = null;
        flyTrail = null;
        drawGlobe();
      }
    }
    flyAnim = requestAnimationFrame(step);
  }

  // ==================== 3D ORTHOGRAPHIC GLOBE + ZOOMED CIRCUIT RENDERER ====================

  function drawGlobe() {
    const canvas = document.getElementById("schedGlobeCanvas");
    const stage = document.getElementById("scheduleStage");
    if (!canvas || !stage) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(320, stage.clientWidth);
    const ch = Math.max(300, stage.clientHeight);
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Space background
    const bg = ctx.createRadialGradient(cw * 0.58, ch * 0.42, 40, cw * 0.56, ch * 0.44, Math.max(cw, ch) * 0.8);
    bg.addColorStop(0, "#0b1a2e");
    bg.addColorStop(0.55, "#060b16");
    bg.addColorStop(1, "#03060c");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cw, ch);

    // Starfield
    for (const s of STARS) {
      ctx.fillStyle = `rgba(226, 232, 240, ${s.a})`;
      ctx.beginPath();
      ctx.arc(s.x * cw, s.y * ch, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Center globe slightly right of floating left card and above bottom carousel
    const gcx = cw * 0.58;
    const gcy = ch * 0.42;
    const R = Math.min(cw, ch) * 0.37 * camZoom;

    const DEG = Math.PI / 180;
    const phi0 = camLat * DEG;
    const lam0 = camLon * DEG;
    const sinPhi0 = Math.sin(phi0), cosPhi0 = Math.cos(phi0);

    function projSphere(lon, lat) {
      const lam = lon * DEG;
      const phi = lat * DEG;
      const dLam = lam - lam0;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);
      const cosDLam = Math.cos(dLam);
      const cosC = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDLam;
      const x = R * cosPhi * Math.sin(dLam);
      const y = R * (cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDLam);
      return { sx: gcx + x, sy: gcy - y, visible: cosC >= -0.04, cosC };
    }

    // Atmosphere glow & Earth sphere
    const atmoGrad = ctx.createRadialGradient(gcx, gcy, R * 0.86, gcx, gcy, R * 1.12);
    atmoGrad.addColorStop(0, "rgba(56, 189, 248, 0.0)");
    atmoGrad.addColorStop(0.75, "rgba(45, 212, 191, 0.14)");
    atmoGrad.addColorStop(1, "rgba(56, 189, 248, 0.0)");
    ctx.fillStyle = atmoGrad;
    ctx.beginPath();
    ctx.arc(gcx, gcy, R * 1.12, 0, Math.PI * 2);
    ctx.fill();

    // Clip to Earth disk
    ctx.save();
    ctx.beginPath();
    ctx.arc(gcx, gcy, R, 0, Math.PI * 2);
    ctx.clip();

    const oceanGrad = ctx.createRadialGradient(gcx - R * 0.25, gcy - R * 0.25, R * 0.1, gcx, gcy, R);
    oceanGrad.addColorStop(0, "#0f1e36");
    oceanGrad.addColorStop(1, "#060c18");
    ctx.fillStyle = oceanGrad;
    ctx.fillRect(0, 0, cw, ch);

    // Subtle lat/lon graticule
    ctx.strokeStyle = "rgba(148, 163, 184, 0.07)";
    ctx.lineWidth = 1;
    for (let lon = -180; lon < 180; lon += 20) {
      ctx.beginPath();
      let started = false;
      for (let lat = -85; lat <= 85; lat += 5) {
        const p = projSphere(lon, lat);
        if (p.visible) {
          if (!started) { ctx.moveTo(p.sx, p.sy); started = true; }
          else ctx.lineTo(p.sx, p.sy);
        } else {
          started = false;
        }
      }
      ctx.stroke();
    }
    for (let lat = -60; lat <= 60; lat += 20) {
      ctx.beginPath();
      let started = false;
      for (let lon = -180; lon <= 180; lon += 5) {
        const p = projSphere(lon, lat);
        if (p.visible) {
          if (!started) { ctx.moveTo(p.sx, p.sy); started = true; }
          else ctx.lineTo(p.sx, p.sy);
        } else {
          started = false;
        }
      }
      ctx.stroke();
    }

    // World Continents & Islands
    if (worldRings && worldRings.length) {
      ctx.fillStyle = "#16263b";
      ctx.strokeStyle = "rgba(100, 180, 210, 0.26)";
      ctx.lineWidth = 0.9;
      for (const ring of worldRings) {
        let visCount = 0;
        const pts = [];
        for (let i = 0; i < ring.length; i++) {
          const pr = projSphere(ring[i][0], ring[i][1]);
          if (pr.cosC > -0.15) visCount++;
          pts.push(pr);
        }
        if (visCount < 2) continue;
        ctx.beginPath();
        pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.sx, p.sy) : ctx.lineTo(p.sx, p.sy)));
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // Great-circle flight arc during transition
    if (flyTrail) {
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = "rgba(52, 211, 153, 0.7)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= 32; i++) {
        const f = i / 32;
        let dl = flyTrail.toLon - flyTrail.fromLon;
        if (dl > 180) dl -= 360;
        if (dl < -180) dl += 360;
        const p = projSphere(flyTrail.fromLon + dl * f, flyTrail.fromLat + (flyTrail.toLat - flyTrail.fromLat) * f);
        if (p.visible) {
          if (!started) { ctx.moveTo(p.sx, p.sy); started = true; }
          else ctx.lineTo(p.sx, p.sy);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Zoomed-In Circuit Layout Overlay (fades in smoothly when camZoom > 3.2)
    const rounds = schedData?.rounds || [];
    const activeRnd = rounds[selectedRoundIdx];
    if (activeRnd && camZoom > 3.2) {
      const cPr = projSphere(activeRnd.lon, activeRnd.lat);
      if (cPr.visible) {
        const key = `${activeRnd.circuitKey || ""}:${activeRnd.circuitShort || activeRnd.locality}`;
        const fullCirc = circuitFullCache.get(key);
        const pts = fullCirc?.points || activeRnd.outline;
        if (pts && pts.length >= 10) {
          const alpha = Math.min(1, (camZoom - 3.2) / 3.2);
          ctx.save();
          ctx.globalAlpha = alpha;

          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          for (const p of pts) {
            if (p[0] < minX) minX = p[0];
            if (p[0] > maxX) maxX = p[0];
            if (p[1] < minY) minY = p[1];
            if (p[1] > maxY) maxY = p[1];
          }
          const tcx = (minX + maxX) / 2;
          const tcy = (minY + maxY) / 2;
          const tSpan = Math.max(80, maxX - minX, maxY - minY);
          const circPxSize = Math.min(cw, ch) * 0.42 * Math.min(1.4, (camZoom - 2.5) / 8.5);
          const sc = circPxSize / tSpan;

          const toC = (p) => [cPr.sx + (p[0] - tcx) * sc, cPr.sy + (p[1] - tcy) * sc];

          // Green infield park aura (matching video)
          ctx.beginPath();
          pts.forEach((p, idx) => {
            const [px, py] = toC(p);
            if (idx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.closePath();
          ctx.fillStyle = "rgba(34, 150, 110, 0.22)";
          ctx.fill();

          // Circuit asphalt & bright racing line
          ctx.strokeStyle = "rgba(15, 23, 42, 0.85)";
          ctx.lineWidth = Math.max(6, 11 * (circPxSize / 300));
          ctx.lineJoin = "round";
          ctx.lineCap = "round";
          ctx.stroke();

          ctx.strokeStyle = "#cbd5e1";
          ctx.lineWidth = Math.max(2.2, 3.6 * (circPxSize / 300));
          ctx.stroke();

          // Pit lane & Start/Finish if full geometry is loaded
          if (fullCirc?.pitLane?.points?.length >= 2) {
            ctx.save();
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            fullCirc.pitLane.points.forEach((p, idx) => {
              const [px, py] = toC(p);
              if (idx === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            });
            ctx.strokeStyle = "#fb923c";
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.restore();
          }

          if (fullCirc?.sfLine?.length === 4) {
            const [sx1, sy1] = toC([fullCirc.sfLine[0], fullCirc.sfLine[1]]);
            const [sx2, sy2] = toC([fullCirc.sfLine[2], fullCirc.sfLine[3]]);
            ctx.beginPath();
            ctx.moveTo(sx1, sy1);
            ctx.lineTo(sx2, sy2);
            ctx.strokeStyle = "#dc002e";
            ctx.lineWidth = 3.5;
            ctx.stroke();
          }

          ctx.restore();
        }
      }
    }

    ctx.restore(); // End globe clip

    // Subtle crisp Earth rim outline
    ctx.beginPath();
    ctx.arc(gcx, gcy, R, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.24)";
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Draw GP Pins on visible hemisphere
    pinHits = [];
    for (let i = 0; i < rounds.length; i++) {
      const rnd = rounds[i];
      const p = projSphere(rnd.lon, rnd.lat);
      if (!p.visible) continue;
      const isAct = i === selectedRoundIdx;

      if (isAct) {
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, 11, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(52, 211, 153, 0.24)";
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(p.sx, p.sy, isAct ? 6.2 : 4.2, 0, Math.PI * 2);
      ctx.fillStyle = isAct ? "#34d399" : (rnd.status === "COMPLETED" ? "#2dd4bf" : "#38bdf8");
      ctx.fill();
      ctx.strokeStyle = "#060b16";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (isAct) {
        const lbl = rnd.country || rnd.locality;
        ctx.font = "800 11px Inter, sans-serif";
        const tw = ctx.measureText(lbl).width + 14;
        ctx.beginPath();
        ctx.roundRect(p.sx - tw / 2, p.sy - 26, tw, 18, 999);
        ctx.fillStyle = "rgba(6, 11, 22, 0.9)";
        ctx.fill();
        ctx.strokeStyle = "rgba(52, 211, 153, 0.7)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#ecfdf5";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, p.sx, p.sy - 17);
      }

      pinHits.push({ idx: i, sx: p.sx, sy: p.sy, r: isAct ? 14 : 10 });
    }
  }

  function renderScheduleAll(flyInitial = false) {
    renderScheduleCard();
    renderScheduleCarousel();
    const rounds = schedData?.rounds || [];
    const rnd = rounds[selectedRoundIdx];
    if (rnd) {
      ensureCircuitDetail(rnd);
      if (flyInitial) {
        camLat = rnd.lat;
        camLon = rnd.lon;
        camZoom = 1.25;
        setTimeout(() => animateFlyTo(rnd.lat, rnd.lon, 11.0), 120);
      }
    }
    drawGlobe();
  }

  function wireScheduleEvents() {
    document.getElementById("schedBackMainBtn")?.addEventListener("click", () => {
      if (typeof window.switchMainView === "function") window.switchMainView("timing");
    });
    document.getElementById("schedYearSelect")?.addEventListener("change", (e) => {
      loadSchedule(Number(e.target.value));
    });
    document.getElementById("schedGlobeResetBtn")?.addEventListener("click", () => {
      const rnd = (schedData?.rounds || [])[selectedRoundIdx];
      animateFlyTo(rnd ? rnd.lat : 20, rnd ? rnd.lon : 25, 1.08);
    });
    document.getElementById("schedPrevRoundBtn")?.addEventListener("click", () => {
      selectRound(selectedRoundIdx - 1, true);
    });
    document.getElementById("schedNextRoundBtn")?.addEventListener("click", () => {
      selectRound(selectedRoundIdx + 1, true);
    });
    document.getElementById("schedCircuitToggle")?.addEventListener("click", () => {
      detailsOpen = !detailsOpen;
      document.getElementById("schedDetailsBody")?.classList.toggle("hidden", !detailsOpen);
      const arr = document.getElementById("schedDetailsArrow");
      if (arr) arr.textContent = detailsOpen ? "▴" : "▾";
    });

    document.querySelectorAll("#schedTzToggle .sched-tz-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        tzMode = btn.dataset.tz;
        document.querySelectorAll("#schedTzToggle .sched-tz-btn").forEach((x) => x.classList.toggle("active", x === btn));
        renderScheduleCard();
      });
    });

    document.getElementById("schedScrollLeft")?.addEventListener("click", () => {
      document.getElementById("schedCarousel")?.scrollBy({ left: -480, behavior: "smooth" });
    });
    document.getElementById("schedScrollRight")?.addEventListener("click", () => {
      document.getElementById("schedCarousel")?.scrollBy({ left: 480, behavior: "smooth" });
    });

    const canvas = document.getElementById("schedGlobeCanvas");
    if (canvas) {
      canvas.addEventListener("wheel", (e) => {
        e.preventDefault();
        if (flyAnim) { cancelAnimationFrame(flyAnim); flyAnim = null; }
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        camZoom = Math.max(0.85, Math.min(18.0, camZoom * factor));
        drawGlobe();
      }, { passive: false });

      canvas.addEventListener("mousedown", (e) => {
        if (flyAnim) { cancelAnimationFrame(flyAnim); flyAnim = null; }
        isDragging = true;
        dragMoved = 0;
        lastX = e.clientX;
        lastY = e.clientY;
      });

      canvas.addEventListener("click", (e) => {
        if (dragMoved > 5) return;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        for (const p of pinHits) {
          if (Math.hypot(x - p.sx, y - p.sy) <= p.r) {
            selectRound(p.idx, true);
            break;
          }
        }
      });
    }

    window.addEventListener("mousemove", (e) => {
      if (!isDragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      dragMoved += Math.hypot(dx, dy);
      lastX = e.clientX;
      lastY = e.clientY;

      const sens = 0.28 / Math.max(0.7, camZoom);
      camLon -= dx * sens;
      if (camLon > 180) camLon -= 360;
      if (camLon < -180) camLon += 360;
      camLat = Math.max(-80, Math.min(80, camLat + dy * sens));
      drawGlobe();
    });

    window.addEventListener("mouseup", () => {
      isDragging = false;
    });

    window.addEventListener("resize", () => {
      if (!document.getElementById("view-schedule")?.classList.contains("hidden")) {
        drawGlobe();
      }
    });
  }

  window.renderScheduleView = function renderScheduleView() {
    ensureWorldLand();
    if (!schedData) {
      loadSchedule(schedYear);
    } else {
      drawGlobe();
    }
  };

  wireScheduleEvents();
})();

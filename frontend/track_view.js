/* Apex Pitwall Track View — Full-Screen 2D (with Pit Garages) & Interactive 3D Map + Compact Timing Tower */
(() => {
  let tvMode = "2d"; // "2d" | "3d"
  let dragMode3d = "pan"; // "pan" | "orbit"

  // 2D zoom/pan state (in SVG viewBox units)
  let baseBox2d = null;
  let zoom2d = 1.0;
  let pan2dX = 0.0;
  let pan2dY = 0.0;

  // 3D camera state
  let cam3d = {
    yaw: -0.35,
    pitch: 0.78,
    zoom: 1.12,
    panX: 0.0,
    panZ: 0.0,
  };

  let hitCars3d = [];
  let isDragging = false;
  let dragKind = "pan";
  let lastMouseX = 0;
  let lastMouseY = 0;
  let dragMovedDist = 0;

  function renderTrackViewTower() {
    const listEl = document.getElementById("trackViewTowerList");
    const cntEl = document.getElementById("tvCarsCount");
    if (!listEl) return;

    const drivers = [...(state?.drivers || [])].sort((a, b) => a.position - b.position);
    if (cntEl) cntEl.textContent = `${drivers.length} CARS`;

    if (!drivers.length) {
      listEl.innerHTML = `<div class="empty-state">Waiting for timing feed…</div>`;
      return;
    }

    listEl.innerHTML = drivers.map((d) => {
      const col = `#${d.teamColour || "64748b"}`;
      const isSel = typeof selectedDrivers !== "undefined" && selectedDrivers.includes(d.racingNumber);
      const isFav = typeof isMatchedByFavs === "function" && isMatchedByFavs(d);

      // 3 sector progress bars (inspired by live tracker sidebar)
      const secsHtml = [0, 1, 2].map((i) => {
        const s = (d.lastSectors || [])[i] || {};
        let cls = "dim";
        if (s.overallFastest) cls = "oa";
        else if (s.personalFastest) cls = "pb";
        else if (s.value) cls = "done";
        else {
          const segs = s.segments || [];
          if (segs.some((sg) => sg !== "none")) cls = "active";
        }
        return `<span class="tv-sec-bar ${cls}"></span>`;
      }).join("");

      const gapStr = d.retired ? "OUT" : (d.position === 1 ? "Leader" : (d.gap || "–"));
      return `
        <div class="tv-tower-row ${isSel ? "selected" : ""} ${d.retired ? "retired" : ""}" data-num="${esc(d.racingNumber)}">
          <span class="tv-pos mono">${d.position < 99 ? d.position : "–"}</span>
          <span class="tv-team-bar" style="background:${col}"></span>
          <span class="tv-tla" style="color:${col}">${esc(d.tla)}${isFav ? `<i class="tv-fav-dot">★</i>` : ""}</span>
          <div class="tv-sec-bars">${secsHtml}</div>
          <span class="tv-gap mono">${esc(gapStr)}</span>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".tv-tower-row").forEach((row) => {
      row.addEventListener("click", () => {
        if (typeof toggleDriverSelection === "function") {
          toggleDriverSelection(row.dataset.num);
        }
      });
    });
  }

  function apply2dViewBox() {
    const svgEl = document.getElementById("trackView2DSvg");
    if (!svgEl || !baseBox2d) return;
    const w = baseBox2d.w / zoom2d;
    const h = baseBox2d.h / zoom2d;
    const cx = baseBox2d.x + baseBox2d.w / 2 + pan2dX;
    const cy = baseBox2d.y + baseBox2d.h / 2 + pan2dY;
    svgEl.setAttribute("viewBox", `${(cx - w / 2).toFixed(1)} ${(cy - h / 2).toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`);
  }

  function renderTrackView2D() {
    const tm = state?.trackMap || {};
    const svgEl = document.getElementById("trackView2DSvg");
    if (!svgEl || typeof render2DTrackSvg !== "function") return;

    const bbox = render2DTrackSvg(tm, {
      svgEl,
      haloPath: document.getElementById("tv2dHalo"),
      fgPath: null,
      garagesLayer: document.getElementById("tv2dGaragesLayer"),
      pitLayer: document.getElementById("tv2dPitLaneLayer"),
      sectorsLayer: document.getElementById("tv2dSectorsLayer"),
      sfLayer: document.getElementById("tv2dSfLayer"),
      cornersLayer: document.getElementById("tv2dCornersLayer"),
      carsLayer: document.getElementById("tv2dCarsLayer"),
      emptyEl: document.getElementById("trackViewEmpty"),
    }, { pad: 36, showAllLabels: true, preserveViewBox: true });

    if (bbox) {
      baseBox2d = bbox;
      apply2dViewBox();
    }
  }

  // ==================== INTERACTIVE 3D TRACK RENDERER ====================

  function renderTrackView3D() {
    const canvas = document.getElementById("trackView3DCanvas");
    const emptyEl = document.getElementById("trackViewEmpty");
    const tm = state?.trackMap || {};
    if (!canvas) return;

    if (!tm.available || !tm.points || !tm.points.length) {
      emptyEl?.classList.remove("hidden");
      return;
    }
    emptyEl?.classList.add("hidden");

    const wrap = document.getElementById("trackView3DWrap");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(300, wrap.clientWidth);
    const ch = Math.max(260, wrap.clientHeight);
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Clear background with subtle atmospheric radial gradient
    const bgGrad = ctx.createRadialGradient(cw * 0.5, ch * 0.45, 20, cw * 0.5, ch * 0.5, Math.max(cw, ch) * 0.72);
    bgGrad.addColorStop(0, "#121f3d");
    bgGrad.addColorStop(1, "#070b15");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, cw, ch);

    const pts = tm.points;
    const n = pts.length;
    const ts = (tm.t && tm.t.length === n) ? tm.t : pts.map((_, i) => i / n);

    // Center world coordinates around track bounding box center
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const worldCx = (minX + maxX) / 2;
    const worldCz = (minY + maxY) / 2;
    const span = Math.max(100, maxX - minX, maxY - minY);
    const baseScale = (Math.min(cw, ch) * 0.88) / span;

    const cosY = Math.cos(cam3d.yaw), sinY = Math.sin(cam3d.yaw);
    const cosP = Math.cos(cam3d.pitch), sinP = Math.sin(cam3d.pitch);

    function project(x2d, wy, z2d) {
      const lx = (x2d - worldCx) - cam3d.panX;
      const lz = (z2d - worldCz) - cam3d.panZ;
      const ly = wy;

      // Rotate around Y (yaw)
      const rx = lx * cosY - lz * sinY;
      const rz = lx * sinY + lz * cosY;

      // Rotate around X (pitch)
      const ry = ly * cosP - rz * sinP;
      const depth = ly * sinP + rz * cosP;

      const focal = 1550;
      const persp = focal / Math.max(260, focal + depth * 0.85);
      const sc = baseScale * cam3d.zoom * persp;
      return {
        sx: cw / 2 + rx * sc,
        sy: ch * 0.52 - ry * sc,
        depth,
        sc,
      };
    }

    // 1. Subtle 3D ground grid
    ctx.strokeStyle = "rgba(148, 163, 184, 0.06)";
    ctx.lineWidth = 1;
    const gridR = span * 0.72;
    const stepG = span / 8;
    for (let g = -gridR; g <= gridR; g += stepG) {
      const a = project(worldCx + g, -1, worldCz - gridR);
      const b = project(worldCx + g, -1, worldCz + gridR);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();

      const c = project(worldCx - gridR, -1, worldCz + g);
      const d = project(worldCx + gridR, -1, worldCz + g);
      ctx.beginPath();
      ctx.moveTo(c.sx, c.sy);
      ctx.lineTo(d.sx, d.sy);
      ctx.stroke();
    }

    // 2. Green circuit infield ground plane inside track loop (matching 3D video aesthetic)
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const pr = project(pts[i][0], -0.4, pts[i][1]);
      if (i === 0) ctx.moveTo(pr.sx, pr.sy);
      else ctx.lineTo(pr.sx, pr.sy);
    }
    ctx.closePath();
    ctx.fillStyle = "rgba(22, 92, 74, 0.24)";
    ctx.fill();

    // 3. Draw 3D extruded track base & asphalt ribbon
    const projTrack = pts.map((p) => project(p[0], 0, p[1]));
    const avgSc = projTrack.reduce((s, p) => s + p.sc, 0) / projTrack.length;

    // Track drop shadow / extruded embankment
    ctx.beginPath();
    pts.forEach((p, i) => {
      const pr = project(p[0], -3.2, p[1]);
      if (i === 0) ctx.moveTo(pr.sx, pr.sy);
      else ctx.lineTo(pr.sx, pr.sy);
    });
    ctx.closePath();
    ctx.strokeStyle = "rgba(2, 6, 23, 0.82)";
    ctx.lineWidth = Math.max(8, 16 * avgSc);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();

    // Asphalt roadbed
    ctx.beginPath();
    projTrack.forEach((pr, i) => {
      if (i === 0) ctx.moveTo(pr.sx, pr.sy);
      else ctx.lineTo(pr.sx, pr.sy);
    });
    ctx.closePath();
    ctx.strokeStyle = "#2b364a";
    ctx.lineWidth = Math.max(6, 11.5 * avgSc);
    ctx.stroke();

    // 4. Color-differentiated Sector racing strips on track (S1 cyan, S2 amber, S3 rose)
    const splits = (Array.isArray(tm.sectorSplits) && tm.sectorSplits.length === 2)
      ? tm.sectorSplits
      : [0.333, 0.667];
    const t1 = Math.max(0.05, Math.min(0.85, Number(splits[0]) || 0.333));
    const t2 = Math.max(t1 + 0.05, Math.min(0.95, Number(splits[1]) || 0.667));
    const pS1 = _pointAtT(pts, ts, t1);
    const pS2 = _pointAtT(pts, ts, t2);

    const s1Arr = [pts[0]];
    const s2Arr = [pS1];
    const s3Arr = [pS2];
    for (let i = 1; i < n; i++) {
      if (ts[i] < t1) s1Arr.push(pts[i]);
      else if (ts[i] < t2) s2Arr.push(pts[i]);
      else s3Arr.push(pts[i]);
    }
    s1Arr.push(pS1);
    s2Arr.push(pS2);
    s3Arr.push(pts[0]);

    for (const [arr, col] of [[s1Arr, "#38bdf8"], [s2Arr, "#f59e0b"], [s3Arr, "#f43f5e"]]) {
      ctx.beginPath();
      arr.forEach((p, idx) => {
        const pr = project(p[0], 0.5, p[1]);
        if (idx === 0) ctx.moveTo(pr.sx, pr.sy);
        else ctx.lineTo(pr.sx, pr.sy);
      });
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(2.2, 3.6 * avgSc);
      ctx.stroke();
    }

    // 5. Pit Lane (3D Road + Dashed Path + Entry & Exit Markers)
    const pit = tm.pitLane;
    if (pit && Array.isArray(pit.points) && pit.points.length >= 2) {
      const pitProj = pit.points.map((p) => project(p[0], 0.2, p[1]));
      ctx.beginPath();
      pitProj.forEach((pr, i) => (i === 0 ? ctx.moveTo(pr.sx, pr.sy) : ctx.lineTo(pr.sx, pr.sy)));
      ctx.strokeStyle = "#1e293b";
      ctx.lineWidth = Math.max(4, 7 * avgSc);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();

      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      pitProj.forEach((pr, i) => (i === 0 ? ctx.moveTo(pr.sx, pr.sy) : ctx.lineTo(pr.sx, pr.sy)));
      ctx.strokeStyle = "#fb923c";
      ctx.lineWidth = Math.max(1.8, 2.5 * avgSc);
      ctx.stroke();
      ctx.restore();

      const entry = pit.entry || pit.points[0];
      const exit = pit.exit || pit.points[pit.points.length - 1];
      const ePr = project(entry[0], 1.5, entry[1]);
      const xPr = project(exit[0], 1.5, exit[1]);

      // Pit Entry marker
      ctx.beginPath();
      ctx.arc(ePr.sx, ePr.sy, 5, 0, Math.PI * 2);
      ctx.fillStyle = "#22c55e";
      ctx.fill();
      ctx.strokeStyle = "#090d16";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      drawPillLabel(ctx, ePr.sx, ePr.sy - 14, "PIT ENTRY", "#22c55e", "#86efac");

      // Pit Exit marker
      ctx.beginPath();
      ctx.arc(xPr.sx, xPr.sy, 5, 0, Math.PI * 2);
      ctx.fillStyle = "#fb923c";
      ctx.fill();
      ctx.strokeStyle = "#090d16";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      drawPillLabel(ctx, xPr.sx, xPr.sy - 14, "PIT EXIT", "#fb923c", "#fdba74");
    }

    // 6. 3D Extruded Pit Garages Complex (true 3D prisms sorted by depth!)
    const garages = typeof computePitGarages === "function" ? computePitGarages(tm) : null;
    if (garages) {
      // Concrete paddock apron
      const hw = garages.usableLen / 2 + 4;
      const hd = garages.bayDepth / 2 + 4;
      const ax = garages.midX + garages.nx * (garages.offsetDist - 1);
      const ay = garages.midY + garages.ny * (garages.offsetDist - 1);
      const apronCorners = [
        [-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd],
      ].map(([u, v]) => project(
        ax + garages.tx * u + garages.nx * v,
        0.1,
        ay + garages.ty * u + garages.ny * v
      ));
      ctx.beginPath();
      apronCorners.forEach((p, i) => (i === 0 ? ctx.moveTo(p.sx, p.sy) : ctx.lineTo(p.sx, p.sy)));
      ctx.closePath();
      ctx.fillStyle = "rgba(51, 65, 85, 0.55)";
      ctx.fill();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.3)";
      ctx.lineWidth = 1;
      ctx.stroke();

      // Depth-sort 3D garage buildings
      const bayHeight = 7.2;
      const baysSorted = garages.bays.map((b) => {
        const cPr = project(b.cx, bayHeight * 0.5, b.cy);
        return { b, depth: cPr.depth };
      }).sort((a, b) => b.depth - a.depth);

      for (const { b } of baysSorted) {
        draw3DBox(ctx, project, b.cx, b.cy, b.w, b.h, bayHeight, garages.tx, garages.ty, garages.nx, garages.ny, b.color);
      }

      const gLblPr = project(garages.labelPos[0], bayHeight + 4, garages.labelPos[1]);
      drawPillLabel(ctx, gLblPr.sx, gLblPr.sy - 8, "PIT GARAGES", "rgba(148, 163, 184, 0.6)", "#e2e8f0");
    }

    // 7. 3D Start/Finish Checkered Line & Overhead Gantry Arch
    if (tm.sfLine && tm.sfLine.length === 4) {
      const [x1, y1, x2, y2] = tm.sfLine;
      const pL = project(x1, 0.8, y1);
      const pR = project(x2, 0.8, y2);
      const tL = project(x1, 14, y1);
      const tR = project(x2, 14, y2);

      // Checkered track line
      ctx.beginPath();
      ctx.moveTo(pL.sx, pL.sy);
      ctx.lineTo(pR.sx, pR.sy);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(3, 5 * avgSc);
      ctx.stroke();
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(pL.sx, pL.sy);
      ctx.lineTo(pR.sx, pR.sy);
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = Math.max(2.5, 4 * avgSc);
      ctx.stroke();
      ctx.restore();

      // 3D overhead gantry bridge
      ctx.beginPath();
      ctx.moveTo(pL.sx, pL.sy);
      ctx.lineTo(tL.sx, tL.sy);
      ctx.lineTo(tR.sx, tR.sy);
      ctx.lineTo(pR.sx, pR.sy);
      ctx.strokeStyle = "#dc002e";
      ctx.lineWidth = 2.6;
      ctx.stroke();

      const topMidX = (tL.sx + tR.sx) / 2;
      const topMidY = (tL.sy + tR.sy) / 2;
      drawPillLabel(ctx, topMidX, topMidY - 8, "S/F", "#ffffff", "#ffffff", "#dc002e");
    }

    // 8. Corner Numbers
    ctx.font = "700 9px Inter, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const cn of (tm.corners || [])) {
      const cPr = project(cn.x, 0.5, cn.y);
      ctx.beginPath();
      ctx.arc(cPr.sx, cPr.sy, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(24, 34, 56, 0.86)";
      ctx.fill();
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText(String(cn.n), cPr.sx, cPr.sy + 0.5);
    }

    // 9. Depth-sorted 3D Cars with Drop Shadows & Floating Labels
    const cars = tm.cars || [];
    const drvList = state?.drivers || [];
    hitCars3d = [];

    const carsProj = cars.map((c) => {
      const gPr = project(c.x, 0.6, c.y);
      const bPr = project(c.x, 3.8, c.y);
      return { c, gPr, bPr };
    }).sort((a, b) => b.bPr.depth - a.bPr.depth);

    for (const { c, gPr, bPr } of carsProj) {
      const isSel = typeof selectedDrivers !== "undefined" && selectedDrivers.includes(c.racingNumber);
      const fullDrv = drvList.find((d) => d.racingNumber === c.racingNumber) || c;
      const isFav = typeof isMatchedByFavs === "function" && isMatchedByFavs(fullDrv);
      const col = `#${c.teamColour || "94a3b8"}`;
      const r = isSel ? 9.5 : (isFav ? 8 : (c.position <= 3 ? 7.5 : 6.2));

      // Ground drop shadow
      ctx.beginPath();
      ctx.ellipse(gPr.sx, gPr.sy, r * 1.15, r * 0.65, 0, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
      ctx.fill();

      // Elevated 3D car puck
      if (isSel) {
        ctx.beginPath();
        ctx.arc(bPr.sx, bPr.sy, r + 4, 0, Math.PI * 2);
        ctx.strokeStyle = "#22d3ee";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(bPr.sx, bPr.sy, r, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.strokeStyle = isSel ? "#ffffff" : "#0b1120";
      ctx.lineWidth = 2;
      ctx.stroke();

      // Top highlight specular dot
      ctx.beginPath();
      ctx.arc(bPr.sx - r * 0.25, bPr.sy - r * 0.25, r * 0.28, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
      ctx.fill();

      // Floating TLA badge
      ctx.font = "800 10px 'JetBrains Mono', monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const lblX = bPr.sx + r + 5;
      const lblY = bPr.sy - 1;
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = "#090d16";
      ctx.strokeText(c.tla, lblX, lblY);
      ctx.fillStyle = isSel ? "#67e8f9" : "#ffffff";
      ctx.fillText(c.tla, lblX, lblY);

      hitCars3d.push({ num: c.racingNumber, sx: bPr.sx, sy: bPr.sy, r: r + 6 });
    }
  }

  function drawPillLabel(ctx, x, y, text, strokeCol, textCol, fillCol = "rgba(11, 17, 32, 0.92)") {
    ctx.font = "800 8.5px 'JetBrains Mono', monospace";
    const w = ctx.measureText(text).width + 10;
    const h = 14;
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - h / 2, w, h, 3.5);
    ctx.fillStyle = fillCol;
    ctx.fill();
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1.1;
    ctx.stroke();
    ctx.fillStyle = textCol;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x, y + 0.5);
  }

  function draw3DBox(ctx, project, cx, cy, w, d, h, tx, ty, nx, ny, accentColor) {
    const hw = w / 2, hd = d / 2;
    const basePts = [
      [cx - tx * hw - nx * hd, cy - ty * hw - ny * hd],
      [cx + tx * hw - nx * hd, cy + ty * hw - ny * hd],
      [cx + tx * hw + nx * hd, cy + ty * hw + ny * hd],
      [cx - tx * hw + nx * hd, cy - ty * hw + ny * hd],
    ];
    const bot = basePts.map(([x, z]) => project(x, 0.2, z));
    const top = basePts.map(([x, z]) => project(x, h, z));

    // Side faces (painter-sorted by average depth)
    const faces = [
      { idx: [0, 1], color: "#1e293b", door: accentColor },
      { idx: [1, 2], color: "#273549" },
      { idx: [2, 3], color: "#1a2336" },
      { idx: [3, 0], color: "#273549" },
    ].map((f) => {
      const a = f.idx[0], b = f.idx[1];
      const avgD = (bot[a].depth + bot[b].depth + top[a].depth + top[b].depth) / 4;
      return { ...f, a, b, avgD };
    }).sort((p, q) => q.avgD - p.avgD);

    for (const f of faces) {
      ctx.beginPath();
      ctx.moveTo(bot[f.a].sx, bot[f.a].sy);
      ctx.lineTo(bot[f.b].sx, bot[f.b].sy);
      ctx.lineTo(top[f.b].sx, top[f.b].sy);
      ctx.lineTo(top[f.a].sx, top[f.a].sy);
      ctx.closePath();
      ctx.fillStyle = f.color;
      ctx.fill();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
      ctx.lineWidth = 0.8;
      ctx.stroke();

      // Team-colored garage shutter accent on pit-facing side
      if (f.door) {
        ctx.beginPath();
        ctx.moveTo(bot[f.a].sx, bot[f.a].sy);
        ctx.lineTo(bot[f.b].sx, bot[f.b].sy);
        ctx.strokeStyle = f.door;
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }
    }

    // Roof
    ctx.beginPath();
    top.forEach((p, i) => (i === 0 ? ctx.moveTo(p.sx, p.sy) : ctx.lineTo(p.sx, p.sy)));
    ctx.closePath();
    ctx.fillStyle = "#334155";
    ctx.fill();
    ctx.strokeStyle = "rgba(226, 232, 240, 0.35)";
    ctx.lineWidth = 0.9;
    ctx.stroke();
  }

  function setTrackViewMode(mode) {
    tvMode = mode;
    document.querySelectorAll("#tvModeGroup .tv-mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tvmode === mode);
    });
    document.getElementById("trackView2DWrap")?.classList.toggle("hidden", mode !== "2d");
    document.getElementById("trackView3DWrap")?.classList.toggle("hidden", mode !== "3d");
    document.getElementById("tv3dDragGroup")?.classList.toggle("hidden", mode !== "3d");
    renderTrackView();
  }

  function resetTrackCamera() {
    if (tvMode === "2d") {
      zoom2d = 1.0;
      pan2dX = 0.0;
      pan2dY = 0.0;
      apply2dViewBox();
    } else {
      cam3d = { yaw: -0.35, pitch: 0.78, zoom: 1.12, panX: 0.0, panZ: 0.0 };
      renderTrackView3D();
    }
  }

  function zoomTrackView(factor) {
    if (tvMode === "2d") {
      zoom2d = Math.max(0.6, Math.min(8.0, zoom2d * factor));
      apply2dViewBox();
    } else {
      cam3d.zoom = Math.max(0.45, Math.min(6.0, cam3d.zoom * factor));
      renderTrackView3D();
    }
  }

  function wireTrackViewInteractions() {
    document.querySelectorAll("#tvModeGroup .tv-mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => setTrackViewMode(btn.dataset.tvmode));
    });
    document.getElementById("tvDragPanBtn")?.addEventListener("click", () => {
      dragMode3d = "pan";
      document.getElementById("tvDragPanBtn")?.classList.add("active");
      document.getElementById("tvDragOrbitBtn")?.classList.remove("active");
    });
    document.getElementById("tvDragOrbitBtn")?.addEventListener("click", () => {
      dragMode3d = "orbit";
      document.getElementById("tvDragOrbitBtn")?.classList.add("active");
      document.getElementById("tvDragPanBtn")?.classList.remove("active");
    });
    document.getElementById("tvZoomInBtn")?.addEventListener("click", () => zoomTrackView(1.22));
    document.getElementById("tvZoomOutBtn")?.addEventListener("click", () => zoomTrackView(0.82));
    document.getElementById("tvResetViewBtn")?.addEventListener("click", resetTrackCamera);

    // 2D Pan & Zoom
    const wrap2d = document.getElementById("trackView2DWrap");
    if (wrap2d) {
      wrap2d.addEventListener("wheel", (e) => {
        e.preventDefault();
        zoomTrackView(e.deltaY < 0 ? 1.14 : 0.88);
      }, { passive: false });
      wrap2d.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        isDragging = true;
        dragKind = "2dpan";
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        dragMovedDist = 0;
      });
    }

    // 3D Move (Pan), Orbit (Rotate/Tilt), Zoom, & Click Car
    const canvas3d = document.getElementById("trackView3DCanvas");
    if (canvas3d) {
      canvas3d.addEventListener("contextmenu", (e) => e.preventDefault());
      canvas3d.addEventListener("wheel", (e) => {
        e.preventDefault();
        zoomTrackView(e.deltaY < 0 ? 1.14 : 0.88);
      }, { passive: false });
      canvas3d.addEventListener("mousedown", (e) => {
        isDragging = true;
        dragKind = (e.button === 2 || e.shiftKey || dragMode3d === "orbit") ? "3dorbit" : "3dpan";
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        dragMovedDist = 0;
      });
      canvas3d.addEventListener("click", (e) => {
        if (dragMovedDist > 5) return;
        const rect = canvas3d.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        for (let i = hitCars3d.length - 1; i >= 0; i--) {
          const h = hitCars3d[i];
          if (Math.hypot(x - h.sx, y - h.sy) <= h.r) {
            if (typeof toggleDriverSelection === "function") toggleDriverSelection(h.num);
            break;
          }
        }
      });
    }

    window.addEventListener("mousemove", (e) => {
      if (!isDragging) return;
      const dx = e.clientX - lastMouseX;
      const dy = e.clientY - lastMouseY;
      dragMovedDist += Math.hypot(dx, dy);
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;

      if (dragKind === "2dpan" && baseBox2d) {
        const svgEl = document.getElementById("trackView2DSvg");
        const rect = svgEl?.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          const scaleX = (baseBox2d.w / zoom2d) / rect.width;
          const scaleY = (baseBox2d.h / zoom2d) / rect.height;
          pan2dX -= dx * scaleX;
          pan2dY -= dy * scaleY;
          apply2dViewBox();
        }
      } else if (dragKind === "3dorbit") {
        cam3d.yaw += dx * 0.008;
        cam3d.pitch = Math.max(0.28, Math.min(1.48, cam3d.pitch + dy * 0.007));
        renderTrackView3D();
      } else if (dragKind === "3dpan") {
        // Move camera ground target along rotated screen axes
        const speed = 1.05 / Math.max(0.4, cam3d.zoom);
        const cosY = Math.cos(cam3d.yaw), sinY = Math.sin(cam3d.yaw);
        const wx = -dx * speed;
        const wz = dy * speed / Math.max(0.35, Math.sin(cam3d.pitch));
        cam3d.panX += wx * cosY + wz * sinY;
        cam3d.panZ += -wx * sinY + wz * cosY;
        renderTrackView3D();
      }
    });

    window.addEventListener("mouseup", () => {
      isDragging = false;
    });

    window.addEventListener("resize", () => {
      if (tvMode === "3d" && !document.getElementById("view-track")?.classList.contains("hidden")) {
        renderTrackView3D();
      }
    });
  }

  window.renderTrackView = function renderTrackView() {
    if (!state) return;
    const cname = state.session?.circuit || "";
    const cEl = document.getElementById("tvCircuitName");
    if (cEl) cEl.textContent = cname ? `· ${cname}` : "";

    renderTrackViewTower();
    if (tvMode === "2d") renderTrackView2D();
    else renderTrackView3D();
  };

  wireTrackViewInteractions();
})();

(typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD = Object.assign((typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD || {}, { "sim-ui.js": "p3-17" });
// Refuse to start on a mixed set of files (a stale copy of one of them is the usual
// reason for "sim is not defined"): say exactly which one is wrong.
(function () {
  const need = { "sim-rng.js": "p3-17", "sim-model.js": "p3-17", "sim-render.js": "p3-17", "sim-ui.js": "p3-17" };
  const have = globalThis.MESHSIM_BUILD || {};
  const bad = Object.keys(need).filter(f => have[f] !== need[f]).map(f => f + (have[f] ? " is build " + have[f] : " is missing or out of date"));
  if (bad.length && window.__bootShow) window.__bootShow("meshsim: wrong or missing file(s): " + bad.join(", ") + " — expected build p3-17. Replace all .js files with the same delivery.");
  if (bad.length) throw new Error("meshsim: wrong or missing file(s): " + bad.join(", ") + " — expected build p3-17. Replace all .js files with the same delivery.");
})();
// ═══════════════════════════════════════
//   SIM UI
//   Everything that touches the page apart from the canvas: logs, stats
//   panel, relay list, info panel, sliders/buttons and the animation-frame
//   loop. Owns selection. Wires MeshModel (rules) to MeshRender (canvas).
//
//   Exposes the global `sim` used by the inline onclick handlers in the HTML.
//   Optional URL parameter: ?seed=12345 repeats a run exactly.
// ═══════════════════════════════════════

// ═══════════════════════════════════════
//   DOM CACHE  (one getElementById per ref, ever)
// ═══════════════════════════════════════
const $ = id => document.getElementById(id);
const dom = {};
for (const id of [
  "god-log","node-log","node-log-label","stats-body","relay-col",
  "info-top","hdr-stats","evolveBtn","pauseBtn","churnBtn","canvas-wrap","c",
  "val-relays","val-clients","val-contacts","val-speed","val-msg","val-online","val-offline",
  "val-move","val-outage","val-outlen","val-giveup","val-introduce","val-arrive","val-arrivecross","val-angry","val-angrytries","val-angrypause","val-seenpoll","val-reply","val-patience","val-patiencewait","val-selfhost","val-restorepending",
  "sl-relays","sl-clients","sl-contacts","sl-speed","sl-msg","sl-capacity","val-capacity","sl-online","sl-offline","online-hint",
  "sl-move","sl-outage","sl-outlen","sl-giveup","sl-introduce","sl-arrive","sl-arrivecross","sl-angry","sl-angrytries","sl-angrypause","sl-seenpoll","sl-reply","sl-patience","sl-patiencewait","sl-selfhost","sl-restorepending",
  "chk-reciprocate","chk-drains","chk-verbose","view-keyspace","view-cluster","view-grid",
]) dom[id] = $(id);

// ═══════════════════════════════════════
//   LOGGING  (append-only — no innerHTML rebuilds)
// ═══════════════════════════════════════
const LOG_MAX = 120;
const godLines = [];
const nodeLines = {};
let activeNodeLogId = null;

function godLog(text, cls = "god") {
  godLines.push({ text, cls });
  if (godLines.length > LOG_MAX) {
    godLines.shift();
    if (dom["god-log"].firstChild) dom["god-log"].removeChild(dom["god-log"].firstChild);
  }
  appendLogLine(dom["god-log"], text, cls);
}

function nodeLog(id, text, cls = "info") {
  let arr = nodeLines[id];
  if (!arr) { arr = []; nodeLines[id] = arr; }
  arr.push({ text, cls });
  if (arr.length > LOG_MAX) {
    arr.shift();
    if (activeNodeLogId === id && dom["node-log"].firstChild) dom["node-log"].removeChild(dom["node-log"].firstChild);
  }
  if (activeNodeLogId === id) appendLogLine(dom["node-log"], text, cls);
}

function appendLogLine(parent, text, cls) {
  const div = document.createElement("div");
  div.className = "log-line " + cls;
  div.textContent = text;
  parent.appendChild(div);
  parent.scrollTop = parent.scrollHeight;
}

function renderNodeLog(id) {
  activeNodeLogId = id;
  const el = dom["node-log"], label = dom["node-log-label"];
  el.textContent = "";
  if (!id) { label.textContent = "none selected"; return; }
  label.textContent = id.slice(0, 12) + "…";
  const frag = document.createDocumentFragment();
  for (const l of (nodeLines[id] || [])) {
    const div = document.createElement("div");
    div.className = "log-line " + l.cls;
    div.textContent = l.text;
    frag.appendChild(div);
  }
  el.appendChild(frag);
  el.scrollTop = el.scrollHeight;
}

// ═══════════════════════════════════════
//   SIM  (model + renderer + panels)
// ═══════════════════════════════════════
// ═══════════════════════════════════════
//   START-UP CONFIGURATION  — edit these
//   The sliders start at these values (and their range is widened if needed);
//   the sizes are used by the renderer. Nothing else in the files needs touching.
// ═══════════════════════════════════════
const CFG = {
  CLIENT_COUNT : 21,
  RELAY_COUNT  : 3,
  CONTACT_AVG  : 8,
  CLIENT_RADIUS: 4,
  RELAY_SIZE   : 10,
};

const sim = (() => { try { return (() => {
  let renderer = null;
  let selected = null;           // { type: "client"|"relay", obj }
  let simPaused = false;
  let simSpeed  = 400;           // sim-seconds per real second (slider is logarithmic)
  let simDebt   = 0;
  let verbose   = false;

  // ?seed=N applies to the first build only; RESET SIM draws a fresh seed.
  const urlSeed = (() => {
    const m = /[?&]seed=(\d+)/.exec(location.search);
    return m ? parseInt(m[1], 10) : undefined;
  })();

  const model = MeshModel.create({
    hooks: {
      // level 1 = important events; level 2 = per-packet chatter (only when VERBOSE is ticked)
      god:  (text, cls, t, level) => { if (level <= 1 || verbose) godLog(text, cls); },
      // per-node logs are skipped at extreme speed: they would only be a blur
      node: (id, text, cls) => { if (simSpeed <= 2000) nodeLog(id, text, cls); },
      transmit: e => renderer && renderer.onTransmit(e),
      buffer:   r => renderer && renderer.onBuffer(r),
      presence: (c, online) => renderer && renderer.notePresence(c, online),
      reset: () => {
        if (renderer) renderer.clearEffects();
        setSelected(null);
      },
    },
  });
  renderer = MeshRender.create(dom["c"], dom["canvas-wrap"], model);

  function setSelected(s) {
    selected = s;
    renderer.setSelected(s);
    updateInfo();
    renderRelayList();
    renderNodeLog(s ? s.obj.id : null);
  }

  // ── stats panel (DOM built once; per-frame update touches textContent only) ──
  const fd = x => Number.isFinite(x) ? model.fmtDur(x) : "—";
  const pct = (a, b) => b ? (a / b * 100).toFixed(1) + "%" : "—";
  const STAT_DEFS = [
    { label: "delivered", flag: s => s.msgSent > 50 && s.deliveryPct < 90,
      value: s => s.msgSent ? s.deliveryPct.toFixed(1) + "%" : "—" },
    { label: "msgs lost", flag: s => s.msgLost > 0,
      value: s => s.msgLost },
    { label: "  ↳ recipient away > TTL", hide: s => !s.lostRoot["away"], flag: () => false, value: s => s.lostRoot["away"] },
    { label: "  ↳ misrouted (stale hint)", hide: s => !s.lostRoot["misrouted"], flag: () => false, value: s => s.lostRoot["misrouted"] },
    { label: "  ↳ buffer full", hide: s => !s.lostRoot["buffer-full"], flag: () => false, value: s => s.lostRoot["buffer-full"] },
    { label: "  ↳ dropped on last hop", hide: s => !s.lostRoot["dropped-delivery"], flag: () => false, value: s => s.lostRoot["dropped-delivery"] },
    { label: "  ↳ relay died / was down", hide: s => !s.lostRoot["relay-died"], flag: () => false, value: s => s.lostRoot["relay-died"] },
    { label: "  ↳ sender had no connection", hide: s => !s.lostRoot["no-connection"], flag: () => false, value: s => s.lostRoot["no-connection"] },
    { label: "pending in buffers", flag: () => false,
      value: s => s.msgPending },
    { label: "latency p50 / p95", flag: () => false,
      value: s => s.latP50 === s.latP50 ? fd(s.latP50) + " / " + fd(s.latP95) : "—" },
    { label: "migrations", flag: () => false,
      value: s => s.migrations },
    { label: "converged", flag: s => s.convOpen > 0 && s.convDone + s.convOpen > 3 && s.convDone / (s.convDone + s.convOpen + s.convSuperseded) < 0.5,
      value: s => (s.convDone + s.convOpen + s.convSuperseded) ? `${s.convDone} / ${s.convDone + s.convOpen + s.convSuperseded}` : "—" },
    { label: "convergence p50 / p90", flag: () => false,
      value: s => s.convDone ? fd(s.convP50) + " / " + fd(s.convP90) : "—" },
    { label: "stale pairs", flag: s => s.stalePairs > 0,
      value: s => `${s.stalePairs} / ${s.pairs}` },
    { label: "stranded at old relay", flag: s => s.misplaced.old.lost > 0,
      value: s => `${s.misplaced.old.delivered} ok · ${s.misplaced.old.lost} lost` },
    { label: "replies / paused writing", flag: () => false,
      value: s => s.msgSent ? `${s.replies} / ${s.patienceStops}` : "—" },
    { label: "angry moves / gave up", flag: () => false,
      value: s => s.angryMoves ? `${s.angryMoves} / ${s.angryGaveUp}` : "—" },
    { label: "restore: healed / req · stuck", flag: s => s.restorePending > 0 && s.restore.healed === 0,
      value: s => s.restore.req ? `${s.restore.healed} / ${s.restore.req} · ${s.restorePending}` : "—" },
    { label: "relays up", flag: s => s.relaysUp < s.relays,
      value: s => `${s.relaysUp} / ${s.relays}` + (s.fallbackSent ? `  fb ${s.fallbackSent}` : "") },
  ];

  let statBlocks = null;
  function buildStatsDOM() {
    dom["stats-body"].innerHTML = STAT_DEFS.map((def, i) =>
      `<div class="stat-block" id="stat-blk-${i}">` +
        `<div class="stat-label">${def.label}</div>` +
        `<div class="stat-value" id="stat-val-${i}">—</div>` +
      `</div>`
    ).join("");
    statBlocks = STAT_DEFS.map((def, i) => ({ def, el: $(`stat-val-${i}`), blk: $(`stat-blk-${i}`), hidden: null, lastVal: null, lastFlag: null }));
  }
  function renderStats() {
    if (!statBlocks) buildStatsDOM();
    const stats = model.getStats();
    for (const b of statBlocks) {
      const hid = !!(b.def.hide && b.def.hide(stats));
      if (hid !== b.hidden) { b.blk.style.display = hid ? "none" : ""; b.hidden = hid; }
      if (hid) continue;
      const v = String(b.def.value(stats));
      const f = b.def.flag(stats);
      if (v !== b.lastVal) { b.el.textContent = v; b.lastVal = v; }
      if (f !== b.lastFlag) { b.el.className = "stat-value" + (f ? " flag" : ""); b.lastFlag = f; }
    }
  }

  // ── info panel ──
  const rname = r => r.id.split(".")[0];
  function updateInfo() {
    const el = dom["info-top"];
    if (!selected) {
      el.innerHTML = `<strong>SELECT A NODE</strong><div style="color:var(--muted);font-size:9px">click any client or relay to inspect</div>`;
      return;
    }
    if (selected.type === "client") {
      const c = selected.obj;
      const rc = renderer.colorOf(c.relay);
      const status = !c.online ? ["offline", "var(--muted)"]
        : c.linked ? ["online", "var(--online)"] : ["online, relay unreachable", "var(--danger)"];
      el.innerHTML = `
        <strong>CLIENT</strong>
        <div class="kv"><span>id</span><span>${c.id.slice(0,10)}…</span></div>
        <div class="kv"><span>status</span><span style="color:${status[1]}">${status[0]}</span></div>
        <div class="kv"><span>relay</span><span style="color:${rc.stroke}">${rname(c.relay)}</span></div>
        <div class="kv"><span>prev relay</span><span style="color:var(--muted)">${c.prevRelay ? rname(c.prevRelay) + " · moved " + model.fmtDur(model.time - c.migratedAt) + " ago" : "—"}</span></div>
        <div class="kv"><span>still unaware</span><span>${c.conv ? c.conv.remaining.size + " of " + c.conv.n : "—"}</span></div>
        <div class="kv"><span>contacts</span><span>${c.contacts.length}</span></div>
        <div class="kv"><span>msgs sent</span><span>${c.msgCount}</span></div>
        <div style="margin-top:8px;font-size:9px;color:var(--muted);letter-spacing:0.1em;border-bottom:1px solid var(--border);padding-bottom:3px;margin-bottom:4px">THINKS CONTACT IS ON</div>
        ${c.contacts.map(ct => {
          const rec = c.rec.get(ct.id);
          const right = rec.relay === ct.relay;
          const vo = renderer.visuallyOnline(ct);
          const cc = renderer.colorOf(ct.relay);
          return `<div class="kv" style="margin-bottom:2px">
            <span style="color:${vo ? cc.stroke : "var(--muted)"}">${ct.id.slice(0,8)}</span>
            <span style="font-size:8px;color:${right ? cc.stroke : "var(--danger)"}">${rname(rec.relay)}${right ? "" : " ✗ (now " + rname(ct.relay) + ")"}</span>
          </div>`;
        }).join("")}
      `;
    } else {
      const r = selected.obj;
      let online = 0;
      for (const c of model.clients) if (c.relay === r && c.online) online++;
      const stateCol = r.state === "up" ? "var(--online)" : "var(--danger)";
      el.innerHTML = `
        <strong>RELAY</strong>
        <div class="kv"><span>host</span><span style="color:${renderer.colorOf(r).stroke}">${r.id}</span></div>
        <div class="kv"><span>state</span><span style="color:${stateCol}">${r.state}</span></div>
        <div class="kv"><span>clients</span><span>${r.clients}</span></div>
        <div class="kv"><span>online</span><span style="color:var(--online)">${online}</span></div>
        <div class="kv"><span>load</span><span>${Math.round(r.load*100)}%</span></div>
        <div class="kv"><span>buffered</span><span>${r.bufSize} in ${r.buf.size} buckets</span></div>
        <div class="kv"><span>open drains</span><span>${r.drains.size}</span></div>
      `;
    }
  }

  // ── relay list sidebar ──
  let relayItems = [];
  function rebuildRelayListDOM() {
    const col = dom["relay-col"];
    col.innerHTML = model.relays.map((r, i) => {
      const c = renderer.colorOf(r).stroke;
      return `
      <div class="relay-item" data-i="${i}" style="border-left:3px solid ${c}">
        <div class="relay-name" style="color:${c}">${rname(r)}</div>
        <div class="relay-stat">—</div>
        <div class="relay-bar"><div class="relay-bar-fill"></div><div class="relay-bar-peak"></div></div>
      </div>`;
    }).join("");
    relayItems = [];
    const nodes = col.querySelectorAll(".relay-item");
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      relayItems.push({ el, stat: el.querySelector(".relay-stat"), fill: el.querySelector(".relay-bar-fill"), peakEl: el.querySelector(".relay-bar-peak"), peak: 0, peakAt: 0 });
      el.addEventListener("click", () => selectRelay(i));
    }
  }
  function renderRelayList() {
    const relays = model.relays;
    if (relayItems.length !== relays.length) rebuildRelayListDOM();
    const sel = selected ? selected.obj : null;
    for (let i = 0; i < relays.length; i++) {
      const r = relays[i], ri = relayItems[i];
      ri.stat.textContent = `${r.state === "up" ? "" : r.state.toUpperCase() + " · "}${r.clients} clients · ${r.bufSize} buf · ${Math.round(r.load*100)}% load`;
      // VU meter: lit segments follow the load; the peak tick holds ~1.5 s, then falls
      const load = r.load, now = performance.now();
      ri.fill.style.clipPath = `inset(0 ${(100 - load * 100).toFixed(1)}% 0 0)`;
      if (load >= ri.peak) { ri.peak = load; ri.peakAt = now; }
      else if (now - ri.peakAt > 1500) { ri.peak = Math.max(load, ri.peak - (now - ri.peakAt - 1500) * 0.00004); }
      ri.peakEl.style.left = `calc(${(Math.min(ri.peak, 1) * 100).toFixed(1)}% - 2px)`;
      ri.peakEl.style.opacity = ri.peak > 0.02 ? "0.9" : "0";
      const isSel = sel === r;
      if (ri._wasSel !== isSel) { ri.el.classList.toggle("selected", isSel); ri._wasSel = isSel; }
    }
  }
  function selectRelay(i) {
    const r = model.relays[i];
    if (!r) return;
    setSelected((selected && selected.obj === r) ? null : { type: "relay", obj: r });
  }

  // ── zoom (wheel) and pan (drag); a drag must not count as a click ──
  let dragging = false, dragMoved = false, dragX = 0, dragY = 0;
  const canvasEl = dom["c"];
  const syncCursor = () => { canvasEl.style.cursor = dragging ? "grabbing" : (renderer.zoom > 1 ? "grab" : "default"); };
  canvasEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;           // lines → pixels
    renderer.zoomAtClient(e.clientX, e.clientY, Math.exp(-dy * 0.001));
    syncCursor();
  }, { passive: false });
  canvasEl.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    dragging = true; dragMoved = false; dragX = e.clientX; dragY = e.clientY;
    syncCursor();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragX, dy = e.clientY - dragY;
    if (!dragMoved && Math.abs(dx) + Math.abs(dy) < 4) return;          // still a click
    dragMoved = true; dragX = e.clientX; dragY = e.clientY;
    renderer.panByClient(dx, dy);
  });
  window.addEventListener("mouseup", () => { dragging = false; syncCursor(); });
  canvasEl.addEventListener("dblclick", () => { renderer.resetView(); syncCursor(); });

  dom["c"].addEventListener("click", (e) => {
    if (dragMoved) { dragMoved = false; return; }                       // that was a pan, not a selection
    const hit = renderer.hitTest(e.clientX, e.clientY);
    setSelected((selected && hit && hit.obj === selected.obj) ? null : hit);
  });

  // ── buttons ──
  function refreshAll() { renderRelayList(); updateInfo(); renderStats(); }
  const selTarget = () => selected ? selected.obj : null;

  function setView(mode) {
    if (renderer) renderer.setLayout(mode);
    dom["view-keyspace"].classList.toggle("on", mode !== "cluster" && mode !== "grid");
    dom["view-cluster"].classList.toggle("on", mode === "cluster");
    dom["view-grid"].classList.toggle("on", mode === "grid");
  }
  function togglePause() {
    simPaused = !simPaused;
    dom["pauseBtn"].textContent = simPaused ? "▶ RESUME" : "⏸ PAUSE";
  }
  function toggleChurn() {
    model.params.churnPaused = !model.params.churnPaused;
    dom["churnBtn"].textContent = model.params.churnPaused ? "▶ RESUME CHURN" : "⏸ PAUSE CHURN";
  }
  function reset() { model.build(); refreshAll(); }

  function randomMessage()    { model.randomMessage(); }
  function sendFromSelected() { model.manualSend(selTarget()); }
  function migrateSelected()  { model.manualMigrate(selTarget()); refreshAll(); }
  function relayDownSelected(){ model.manualRelayDown(selTarget(), model.params.outageMean); refreshAll(); }
  function killSelected()     { model.manualRelayGone(selTarget()); refreshAll(); }
  function exodusSelected()   { model.manualExodus(selTarget()); refreshAll(); }

  function toggleEvolve() {
    const btn = dom["evolveBtn"];
    const topologyIds = ["sl-relays", "sl-clients", "sl-contacts"];
    if (!model.evolveActive) {
      btn.textContent = "■ STOP EVOLVE";
      btn.classList.add("active");
      topologyIds.forEach(id => { dom[id].disabled = true; });
      model.startEvolve();
    } else {
      btn.textContent = "▶ START EVOLVE";
      btn.classList.remove("active");
      topologyIds.forEach(id => { dom[id].disabled = false; });
      model.stopEvolve();
      dom["sl-clients"].value        = model.cfg.CLIENT_COUNT;
      dom["val-clients"].textContent = model.cfg.CLIENT_COUNT;
    }
    refreshAll();
  }

  // ── frame loop ──
  let lastTime = null;
  let lastRelayListRender = 0;
  function tick(now) {
    requestAnimationFrame(tick);
    if (!lastTime) { lastTime = now; return; }
    const rawDt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    if (!simPaused) {
      // Run the model in slices so a high speed cannot freeze the page; if it
      // cannot keep up the surplus is dropped rather than accumulated.
      simDebt += rawDt * simSpeed;
      const slice = Math.max(0.5, simSpeed * 0.02);
      const t0 = performance.now();
      while (simDebt > 0 && performance.now() - t0 < 10) {
        const d = Math.min(simDebt, slice);
        model.advance(d);
        simDebt -= d;
      }
      if (simDebt > simSpeed * 0.5) simDebt = 0;
    }

    renderer.tick(rawDt);
    renderer.resize();
    renderer.draw();
    if (selected) updateInfo();

    dom["hdr-stats"].textContent =
      `t: ${model.fmtT(model.time)}  online: ${model.onlineCount}/${model.clients.length}  ` +
      `relays: ${model.relays.length}  buffered: ${model.bufferedTotal}  ` +
      `msgs: ${model.totalMsgs}  migrates: ${model.totalMigrates}  seed: ${model.seed}` +
      (renderer.zoom > 1 ? `  zoom: ${renderer.zoom.toFixed(1)}x` : "");

    renderStats();
    if (now - lastRelayListRender > 250) { lastRelayListRender = now; renderRelayList(); }
  }

  function wireSlider(id, valId, fmt, callback) {
    const el = dom[id], vel = dom[valId];
    const apply = () => { const v = parseFloat(el.value); vel.textContent = fmt(v); callback(v); };
    el.addEventListener("input", apply);
    apply();                              // start from what the slider shows
  }
  const speedOf = v => Math.pow(10, v * 0.05);                     // 0..100 → 1× … 100000×
  const fmtSpeed = v => { const s = speedOf(v); return (s < 10 ? s.toFixed(1) : Math.round(s)) + "x  (" + model.fmtDur(s) + "/s)"; };
  const minutes = v => v === 0 ? "off" : model.fmtDur(v * 60);

  function init() {
    const p = model.params, cfg = model.cfg;
    // apply the CFG block at the top of this file to the sliders and the renderer
    for (const [id, key] of [["sl-relays", "RELAY_COUNT"], ["sl-clients", "CLIENT_COUNT"], ["sl-contacts", "CONTACT_AVG"]]) {
      const el = dom[id];
      if (CFG[key] > +el.max) el.max = CFG[key];
      if (CFG[key] < +el.min) el.min = CFG[key];
      el.value = CFG[key];
    }
    MeshRender.RCFG.CLIENT_RADIUS = CFG.CLIENT_RADIUS;
    MeshRender.RCFG.RELAY_SIZE    = CFG.RELAY_SIZE;
    const rebuild = () => { if (started) { model.build(); refreshAll(); } };
    wireSlider("sl-relays",   "val-relays",   v => v, v => { cfg.RELAY_COUNT  = v; rebuild(); });
    wireSlider("sl-clients",  "val-clients",  v => v, v => { cfg.CLIENT_COUNT = v; rebuild(); });
    wireSlider("sl-contacts", "val-contacts", v => v, v => { cfg.CONTACT_AVG  = v; rebuild(); });
    wireSlider("sl-speed",    "val-speed",    fmtSpeed, v => { simSpeed = speedOf(v); });
    wireSlider("sl-msg",      "val-msg",      v => v + "/h", v => { p.msgPerHour = v; });
    wireSlider("sl-capacity", "val-capacity", v => v + "/min", v => { p.relayCapacity = v; });
    // the offline gap is lognormal, so its mean is well above the slider's median: say what that adds up to
    const onlineHint = () => {
      dom["online-hint"].textContent = p.onlineMean > 0 ? `≈ ${Math.round(model.expectedOnline() * 100)}% of clients online long-run` : "no churn: nobody goes offline";
    };
    wireSlider("sl-online",   "val-online",   minutes, v => { p.onlineMean = v; onlineHint(); });
    wireSlider("sl-offline",  "val-offline",  minutes, v => { p.offlineMedian = Math.max(1, v); onlineHint(); });
    wireSlider("sl-move",     "val-move",     v => v.toFixed(1) + "/d", v => { p.moveRate = v; });
    wireSlider("sl-outage",   "val-outage",   v => v.toFixed(1) + "/d", v => { p.outageRate = v; });
    wireSlider("sl-outlen",   "val-outlen",   minutes, v => { p.outageMean = Math.max(1, v); });
    wireSlider("sl-giveup",   "val-giveup",   minutes, v => { p.giveUp = v; });
    wireSlider("sl-introduce","val-introduce",v => v.toFixed(2) + "/d", v => { p.introduce = v; });
    wireSlider("sl-arrive",   "val-arrive",   v => v + "%/d", v => { p.arrivePct = v; });
    wireSlider("sl-arrivecross", "val-arrivecross", v => v + "%", v => { p.arriveCross = v; });
    wireSlider("sl-angry",    "val-angry",    v => v === 0 ? "never" : minutes(v), v => { p.angryMins = v; });
    wireSlider("sl-angrytries", "val-angrytries", v => v === 0 ? "never" : v, v => { p.angryTries = v; });
    wireSlider("sl-angrypause", "val-angrypause", minutes, v => { p.angryPause = v; });
    wireSlider("sl-reply", "val-reply", v => v + "%", v => { p.replyChance = v; });
    wireSlider("sl-patience", "val-patience", v => v === 0 ? "never" : v, v => { p.patience = v; });
    wireSlider("sl-patiencewait", "val-patiencewait", minutes, v => { p.patienceWait = v; });
    wireSlider("sl-selfhost", "val-selfhost", v => v + "%", v => { p.selfHost = v; });
    wireSlider("sl-seenpoll", "val-seenpoll", v => v === 0 ? "off" : v + "s", v => { p.seenPoll = v; });
    wireSlider("sl-restorepending", "val-restorepending", v => v === 0 ? "never" : v + "m", v => { p.restorePending = v; });

    const syncChecks = () => {
      p.reciprocate = dom["chk-reciprocate"].checked;
      p.extraDrains = dom["chk-drains"].checked ? [600, 21600, 86400] : [];   // 10 min, 6 h, 1 d
      verbose = dom["chk-verbose"].checked;
    };
    for (const id of ["chk-reciprocate", "chk-drains", "chk-verbose"]) dom[id].addEventListener("change", syncChecks);
    syncChecks();

    started = true;
    model.build(urlSeed);
    refreshAll();
    requestAnimationFrame(tick);
  }
  let started = false;

  return {
    init, randomMessage, sendFromSelected, migrateSelected,
    relayDownSelected, killSelected, exodusSelected,
    togglePause, toggleChurn, toggleEvolve, reset, selectRelay, setView,
    model, renderer,
    get selected() { return selected; },
  };
})(); } catch (e) { if (window.__bootShow) window.__bootShow("meshsim failed to start: " + ((e && e.stack) || e)); throw e; } })();

sim.init();
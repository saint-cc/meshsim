(typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD = Object.assign((typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD || {}, { "sim-render.js": "p3-17" });
// ═══════════════════════════════════════
//   SIM RENDER
//   Draws a MeshModel on a canvas. Read-only with respect to the model.
//
//   What you see:
//     * relays on a ring, each with its clients clustered around it; a client
//       that migrates glides to its new cluster
//     * contact lines, coloured by what the two ends believe about each other's
//       relay: green = both right, orange = one side stale, red = both stale
//     * ordinary traffic does NOT get moving dots: the contact line it travels
//       on lights up briefly (white = normal route, red = sent to a stale relay,
//       violet = fallback via the sender's own relay)
//     * migrate notices (and evolve intro/arrive) DO get moving dots
//   Dot and glow timing is real time (a fixed ~1 s), independent of sim speed,
//   so they stay visible while the simulation runs at 1000×.
//
//   Browser only.
// ═══════════════════════════════════════
(function (root) {
  "use strict";

  const RCFG = { CLIENT_RADIUS: 4, RELAY_SIZE: 12 };
  const PULSE_SECONDS = 0.9;     // real seconds a moving dot takes
  const GLOW_SECONDS  = 1.4;     // real seconds a traffic glow fades over
  const MAX_PULSES    = 500;

  function createRenderer(canvas, wrap, model) {
    const ctx = canvas.getContext("2d");
    let W = 0, H = 0;

    // ── zoom / pan ──  screen = pan + zoom · world   (CSS pixels; 1× = the whole picture fits)
    const MAX_ZOOM = 3;
    let zoom = 1, panX = 0, panY = 0;
    function clampView() {
      zoom = Math.min(MAX_ZOOM, Math.max(1, zoom));
      panX = Math.min(0, Math.max(W * (1 - zoom), panX));      // never drag the picture off the canvas
      panY = Math.min(0, Math.max(H * (1 - zoom), panY));
    }
    // client (page) pixels → canvas CSS pixels
    function toCanvas(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return { x: (clientX - rect.left) * (W / rect.width), y: (clientY - rect.top) * (H / rect.height) };
    }
    function zoomAtClient(clientX, clientY, factor) {
      const p = toCanvas(clientX, clientY);
      const wx = (p.x - panX) / zoom, wy = (p.y - panY) / zoom;  // the world point under the cursor stays put
      zoom = Math.min(MAX_ZOOM, Math.max(1, zoom * factor));
      panX = p.x - wx * zoom; panY = p.y - wy * zoom;
      clampView();
    }
    function panByClient(dx, dy) {
      const rect = canvas.getBoundingClientRect();
      panX += dx * (W / rect.width); panY += dy * (H / rect.height);
      clampView();
    }
    function resetView() { zoom = 1; panX = 0; panY = 0; }

    const cs = getComputedStyle(document.documentElement);
    const css = name => cs.getPropertyValue(name).trim();
    const KIND_COLOR = { migrate: css("--migrate"), intro: css("--online"), arrive: css("--accent") };
    const TRAFFIC_COLOR = { msg: "#e8ffe8", stale: "#ff6a50", fallback: "#c070ff", restore: "#40c8d8" };

    // ── relay colours from index ──
    let colorCache = [];
    function colorOf(relay) {
      const total = model.relays.length;
      if (colorCache.length !== total) {
        colorCache = [];
        for (let i = 0; i < total; i++) {
          const hue = Math.round((i / total) * 360);
          colorCache.push({
            stroke: `hsl(${hue},70%,60%)`, fill: `hsl(${hue},50%,18%)`,
            // alpha variant; appending hex to an hsl() string is silently ignored by canvas
            a: al => `hsla(${hue},70%,60%,${al})`,
          });
        }
      }
      return colorCache[relay.index];
    }

    let selected = null;
    function setSelected(s) { selected = s; }

    // ── real-time clock for visual effects (advanced by the UI each frame) ──
    let clock = 0;
    let pulses = [];
    const glow = new Map();              // "clientId|relayId" -> { a, b, k, kind }: a client↔relay line carrying traffic
    const bufFlash = new Map();          // relay -> 0..1, a packet was just parked in its buffer
    function tick(dtReal) {
      clock += dtReal;
      // blend between the two layouts: linear progress, smoothstep for what is drawn
      if (mixT !== mixGoal) {
        const d = dtReal / MIX_SECONDS;
        mixT = mixGoal > mixT ? Math.min(mixGoal, mixT + d) : Math.max(mixGoal, mixT - d);
      }
      mix = mixT * mixT * (3 - 2 * mixT);
      // ease clients toward their cluster slot (so a migration glides there; also keeps
      // the cluster positions current while the key-space view is showing)
      const f = 1 - Math.exp(-dtReal * 5);
      for (let i = 0; i < slotTarget.length; i++) {          // relay slots glide between ring and grid
        const t = slotTarget[i], cur = ringPos[i];
        if (!cur) continue;
        cur.x += (t.x - cur.x) * f; cur.y += (t.y - cur.y) * f;
      }
      for (const c of model.clients) {
        const cur = curPos.get(c);
        if (!cur) continue;
        const t = targetOf(c);
        cur.x += (t.x - cur.x) * f;
        cur.y += (t.y - cur.y) * f;
      }
      for (const [key, g] of glow) { g.k -= dtReal / GLOW_SECONDS; if (g.k <= 0) glow.delete(key); }
      for (const [r, k] of bufFlash) { if (k - dtReal / 0.8 <= 0) bufFlash.delete(r); else bufFlash.set(r, k - dtReal / 0.8); }
    }

    // Every hop of every packet arrives here. It lights the line the packet really
    // travels (client ↔ relay); migrate/intro/arrive also get a moving dot on that line.
    function onTransmit(e) {
      const a = e.from, b = e.to;
      if (a.kind !== b.kind && glow.size < 4000) {          // client↔relay hop
        const key = a.kind === "client" ? a.id + "|" + b.id : b.id + "|" + a.id;
        const g = glow.get(key);
        // a "bad" kind (stale / fallback) is not hidden by a later normal one within the same glow
        if (g && g.k > 0.5 && e.kind === "msg" && g.kind !== "msg") g.k = 1;
        else glow.set(key, { a, b, k: 1, kind: e.kind });
      }
      if (!KIND_COLOR[e.kind]) return;
      if (pulses.length > MAX_PULSES) pulses.splice(0, 100);
      pulses.push({ from: a, to: b, color: KIND_COLOR[e.kind], width: e.width, t0: clock });
    }
    function onBuffer(r) { bufFlash.set(r, 1); }
    function clearEffects() { pulses = []; glow.clear(); bufFlash.clear(); curPos.clear(); }
    function pulseCount() { return pulses.length; }

    // ── visual-only offline grace ──
    const OFFLINE_VISUAL_DELAY = 500;
    const offlineAt = {};
    function notePresence(client, online) {
      if (online) delete offlineAt[client.id];
      else offlineAt[client.id] = performance.now();
    }
    function visuallyOnline(c) {
      if (c.online) return true;
      const t = offlineAt[c.id];
      return !!t && (performance.now() - t) < OFFLINE_VISUAL_DELAY;
    }

    // ── layout ──
    //   "keyspace" (default, as in the original): every client sits at its fixed hashed
    //   position inside a square; relays are a column on the right.
    //   "cluster": relays on a ring, clients clustered around their relay.
    //   "grid": same clusters, but the relays sit in an evenly divided grid that fills the canvas
    //           (a ring leaves most of the space unused once there are many relays).
    //   Switching animates: `mix` runs 0 → 1 (key space → cluster) over MIX_SECONDS and every
    //   position is a blend of the two layouts.
    let layoutMode = "keyspace";
    const MIX_SECONDS = 0.9;
    let mixT = 0, mixGoal = 0, mix = 0;
    function setLayout(mode) {
      layoutMode = mode === "cluster" || mode === "grid" ? mode : "keyspace";
      mixGoal = layoutMode === "keyspace" ? 0 : 1;
    }
    function sq() {
      const margin = 40;
      const size = Math.min(W, H) - margin * 2;
      return { ox: margin, oy: (H - size) / 2, size };
    }
    const _a = { x: 0, y: 0 }, _b = { x: 0, y: 0 }, _c = { x: 0, y: 0 }, _d = { x: 0, y: 0 };
    let relayPos = [];
    let clusterR = 0;
    const curPos = new Map();            // client -> { x, y } (eased, what is drawn)

    let ringPos = [];                    // cluster layouts: where each relay's slot is drawn now (eased)
    let slotTarget = [];                 // ... and where it is heading (ring or grid)
    function layout() {
      const n = model.relays.length;
      // key-space layout: relays in a column on the right
      const { oy, size: sqSize } = sq();
      const step = sqSize / (n - 1 || 1);
      const size = Math.min(W, H) - 60;
      const cx = W / 2, cy = H / 2;
      const R0 = n === 1 ? 0 : size * 0.34;
      ringPos.length = n; slotTarget.length = n; relayPos.length = n;
      let ringR;
      if (layoutMode === "grid") {
        // evenly divided: as many columns as fit the canvas shape, the last row centred
        const m = 50, gw = W - 2 * m, gh = H - 2 * m;
        const cols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * gw / gh))));
        const rows = Math.ceil(n / cols);
        const cw = gw / cols, ch = gh / rows;
        for (let i = 0; i < n; i++) {
          const row = Math.floor(i / cols), inRow = row === rows - 1 ? n - row * cols : cols;
          const col = i - row * cols;
          slotTarget[i] = { x: m + cw * (col + 0.5) + (cols - inRow) * cw / 2, y: m + ch * (row + 0.5) };
        }
        ringR = Math.min(cw, ch) * 0.4;
      } else {
        for (let i = 0; i < n; i++) {
          const a = -Math.PI / 2 + (2 * Math.PI * i) / (n || 1);
          slotTarget[i] = { x: cx + R0 * Math.cos(a), y: cy + R0 * Math.sin(a) };
        }
        ringR = n === 1 ? size * 0.4 : Math.min(size * 0.2, 2 * R0 * Math.sin(Math.PI / n) * 0.42);
      }
      for (let i = 0; i < n; i++) {
        if (!ringPos[i]) ringPos[i] = { x: slotTarget[i].x, y: slotTarget[i].y };
        const kx = W - 20, ky = n === 1 ? oy + sqSize / 2 : oy + i * step;
        relayPos[i] = { x: kx + (ringPos[i].x - kx) * mix, y: ky + (ringPos[i].y - ky) * mix };
      }
      clusterR += (ringR - clusterR) * (clusterR ? 0.15 : 1);
    }
    function targetOf(c) {
      const rp = ringPos[c.relay.index] || { x: W / 2, y: H / 2 };
      const ang = c.x * Math.PI * 2;
      const rad = clusterR * (0.3 + 0.7 * Math.sqrt(c.y));
      return { x: rp.x + rad * Math.cos(ang), y: rp.y + rad * Math.sin(ang) };
    }
    function clientXYInto(c, out) {
      let cur = curPos.get(c);
      if (!cur) { const t = targetOf(c); cur = { x: t.x, y: t.y }; curPos.set(c, cur); }
      if (mix <= 0) {
        const { ox, oy, size } = sq();
        out.x = ox + c.x * size; out.y = oy + c.y * size; return out;
      }
      if (mix >= 1) { out.x = cur.x; out.y = cur.y; return out; }
      const { ox, oy, size } = sq();
      const kx = ox + c.x * size, ky = oy + c.y * size;
      out.x = kx + (cur.x - kx) * mix; out.y = ky + (cur.y - ky) * mix;
      return out;
    }
    function relayXYInto(r, out) {
      const p = relayPos[r.index] || { x: W / 2, y: H / 2 };
      out.x = p.x; out.y = p.y; return out;
    }
    function posInto(obj, out) { return obj.kind === "client" ? clientXYInto(obj, out) : relayXYInto(obj, out); }

    function hitTest(clientX, clientY) {
      const p = toCanvas(clientX, clientY);
      const mx = (p.x - panX) / zoom, my = (p.y - panY) / zoom;      // into world coordinates
      for (const r of model.relays) {
        relayXYInto(r, _a);
        const dx = mx - _a.x, dy = my - _a.y;
        if (dx * dx + dy * dy < 144) return { type: "relay", obj: r };
      }
      for (const c of model.clients) {
        clientXYInto(c, _a);
        const dx = mx - _a.x, dy = my - _a.y;
        if (dx * dx + dy * dy < 100) return { type: "client", obj: c };
      }
      return null;
    }

    function resize() {
      const dpr = window.devicePixelRatio || 1;
      const cw = wrap.clientWidth, ch = wrap.clientHeight;
      if (canvas.width !== cw * dpr || canvas.height !== ch * dpr) {
        canvas.width = cw * dpr; canvas.height = ch * dpr;
        ctx.scale(dpr, dpr);
        W = cw; H = ch;
        clampView();
      }
    }

    // ── contact-line cache ──
    let edgeVersion = -1, edgeList = [];
    function ensureEdges() {
      if (edgeVersion === model.topologyVersion) return;
      edgeList = [];
      for (const c of model.clients) for (const ct of c.contacts) if (ct.id > c.id) edgeList.push([c, ct]);
      edgeVersion = model.topologyVersion;
    }

    // Does `a` currently believe the right relay for `b`?
    const believesRight = (a, b) => { const r = a.rec.get(b.id); return !!r && r.relay === b.relay; };

    // ═══════════════════════════════════════
    //   DRAW
    // ═══════════════════════════════════════
    function draw() {
      const clients = model.clients, relays = model.relays;
      layout();

      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.fillRect(0, 0, W, H);
      ctx.save();
      ctx.translate(panX, panY);
      ctx.scale(zoom, zoom);

      if (mix < 0.999) {
        const { ox, oy, size } = sq();
        ctx.globalAlpha = 1 - mix;
        ctx.fillStyle = "#010101";
        ctx.fillRect(ox, oy, size, size);
        ctx.strokeStyle = "#1a1a1a"; ctx.lineWidth = 1;
        ctx.strokeRect(ox, oy, size, size);
        ctx.fillStyle = "#222";
        ctx.font = "10px 'Courier New'";
        ctx.textAlign = "start";
        ctx.fillText("KEY SPACE", ox + 4, oy + 12);
        ctx.fillText("RELAYS", W - 58, oy + 12);
        ctx.globalAlpha = 1;
      }

      // ── highlight sets ──
      const hasSel = !!selected;
      const hlClients = new Set();
      let hlRelay = null;
      const hlPairs = new Set();
      const selType = selected ? selected.type : null;
      const selObj  = selected ? selected.obj  : null;
      if (selType === "client") {
        hlClients.add(selObj); hlRelay = selObj.relay;
        for (const ct of selObj.contacts) {
          hlClients.add(ct);
          hlPairs.add(selObj.id < ct.id ? selObj.id + "|" + ct.id : ct.id + "|" + selObj.id);
        }
      } else if (selType === "relay") {
        hlRelay = selObj;
        for (const c of clients) if (c.relay === selObj) hlClients.add(c);
      }

      ensureEdges();

      // ── contact lines, batched by belief state ──
      const EDGE_COLOR = { green: "#204020", orange: "#c07020", red: "#a02020" };
      const EDGE_WIDTH = { green: 0.3, orange: 0.7, red: 0.8 };
      for (let pass = 0; pass < 3; pass++) {
        const state = pass === 0 ? "green" : (pass === 1 ? "orange" : "red");
        ctx.strokeStyle = EDGE_COLOR[state];
        ctx.lineWidth = EDGE_WIDTH[state] / zoom;
        for (let i = 0; i < edgeList.length; i++) {
          const a = edgeList[i][0], b = edgeList[i][1];
          const ab = believesRight(a, b), ba = believesRight(b, a);
          const st = (!ab && !ba) ? "red" : (!ab || !ba) ? "orange" : "green";
          if (st !== state) continue;
          const relevant = !hasSel || hlPairs.has(a.id + "|" + b.id)
            || (selType === "relay" && (hlClients.has(a) || hlClients.has(b)));
          ctx.globalAlpha = relevant ? 1 : 0.15;
          clientXYInto(a, _a); clientXYInto(b, _b);
          ctx.beginPath(); ctx.moveTo(_a.x, _a.y); ctx.lineTo(_b.x, _b.y); ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // ── tether lines (connected client → its relay) ──
      ctx.lineWidth = 0.8 / zoom;
      for (const c of clients) {
        if (selType === "relay" && c.relay !== selObj) continue;
        if (!c.linked && !visuallyOnline(c)) continue;
        if (!c.linked) continue;
        ctx.strokeStyle = colorOf(c.relay).a(0.5);
        clientXYInto(c, _a); relayXYInto(c.relay, _b);
        ctx.beginPath(); ctx.moveTo(_a.x, _a.y); ctx.lineTo(_b.x, _b.y); ctx.stroke();
      }

      // ── traffic: the client↔relay line a packet is travelling on lights up ──
      // (dashed = a short-lived connection to a relay that is not the client's own)
      for (const g of glow.values()) {
        const cl = g.a.kind === "client" ? g.a : g.b, rl = g.a.kind === "relay" ? g.a : g.b;
        clientXYInto(cl, _a); relayXYInto(rl, _b);
        ctx.globalAlpha = Math.max(0, Math.min(1, g.k)) * (hasSel ? 0.9 : 0.8);
        ctx.strokeStyle = TRAFFIC_COLOR[g.kind] || KIND_COLOR[g.kind] || "#fff";
        ctx.lineWidth = (g.kind === "msg" ? 1.2 : 1.6) / zoom;
        if (cl.relay !== rl) ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(_a.x, _a.y); ctx.lineTo(_b.x, _b.y); ctx.stroke();
        if (cl.relay !== rl) ctx.setLineDash([]);
      }
      ctx.globalAlpha = 1;

      // ── per-relay counts ──
      const onlineBy = new Array(relays.length).fill(0);
      for (const c of clients) if (c.online) onlineBy[c.relay.index]++;

      // ── relays ──
      const s = RCFG.RELAY_SIZE;
      for (const r of relays) {
        relayXYInto(r, _a);
        const x = _a.x, y = _a.y;
        const col = colorOf(r);
        const isSel = selObj === r;
        const dim = hasSel && !isSel && r !== hlRelay;
        ctx.globalAlpha = dim ? 0.3 : 1;

        // cluster halo
        if (mix > 0.001) {
          ctx.globalAlpha = (dim ? 0.3 : 1) * mix;
          ctx.beginPath(); ctx.arc(x, y, clusterR * mix + 8, 0, Math.PI * 2);
          ctx.strokeStyle = col.a(0.18); ctx.lineWidth = 1; ctx.stroke();
          ctx.globalAlpha = dim ? 0.3 : 1;
        }

        if (r.state === "gone") {
          ctx.setLineDash([2, 2]);
          ctx.strokeStyle = "#666"; ctx.lineWidth = 1.2;
          ctx.strokeRect(x - s/2, y - s/2, s, s);
          ctx.setLineDash([]);
          ctx.beginPath(); ctx.moveTo(x - s/2, y - s/2); ctx.lineTo(x + s/2, y + s/2);
          ctx.moveTo(x + s/2, y - s/2); ctx.lineTo(x - s/2, y + s/2); ctx.stroke();
        } else {
          ctx.fillStyle = isSel ? col.stroke : col.fill;
          ctx.strokeStyle = r.state === "down" ? "#e03030" : col.stroke;
          ctx.lineWidth = isSel ? 2 : (r.state === "down" ? 2 : 1.2);
          ctx.fillRect(x - s/2, y - s/2, s, s);
          ctx.strokeRect(x - s/2, y - s/2, s, s);
          if (r.load > 0) {
            ctx.fillStyle = col.a(Math.min(0.8, r.load * 0.8));
            ctx.fillRect(x - s/2, y + s/2 - r.load * s, s, r.load * s);
          }
          if (r.state === "down") {
            ctx.strokeStyle = "#e03030"; ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(x - s/2 - 3, y - s/2 - 3); ctx.lineTo(x + s/2 + 3, y + s/2 + 3); ctx.stroke();
          }
        }

        // buffer gauge (left of the square): fills toward the 100-packet bucket size
        if (r.bufSize > 0) {
          const h = Math.min(1, r.bufSize / 100) * (s + 8);
          ctx.fillStyle = "#ff9a30";
          ctx.fillRect(x - s/2 - 7, y + s/2 + 4 - h, 3, h);
        }

        const bf = bufFlash.get(r);
        if (bf) {
          ctx.globalAlpha = bf;
          ctx.strokeStyle = "#ff9a30"; ctx.lineWidth = 2;
          ctx.strokeRect(x - s/2 - 4, y - s/2 - 4, s + 8, s + 8);
          ctx.globalAlpha = dim ? 0.3 : 1;
        }

        ctx.fillStyle = col.stroke;
        ctx.font = "9px 'Courier New'";
        const nameTxt = r.id.split(".")[0] + (r.state === "up" ? "" : r.state === "down" ? "  DOWN" : "  GONE");
        const statTxt = `${onlineBy[r.index]}/${r.clients}  buf ${r.bufSize}`;
        const baseA = dim ? 0.3 : 1;
        if (mix < 0.999) {                                  // key space: to the left of the relay
          ctx.globalAlpha = baseA * (1 - mix);
          ctx.fillStyle = col.stroke;
          ctx.textAlign = "right";
          ctx.fillText(nameTxt, x - s/2 - 14, y - 1);
          ctx.fillStyle = "#999";
          ctx.fillText(statTxt, x - s/2 - 14, y + 10);
        }
        if (mix > 0.001) {                                  // cluster: above and below
          ctx.globalAlpha = baseA * mix;
          ctx.fillStyle = col.stroke;
          ctx.textAlign = "center";
          ctx.fillText(nameTxt, x, y - s/2 - 8);
          ctx.fillStyle = "#999";
          ctx.fillText(statTxt, x, y + s/2 + 13);
        }
        ctx.textAlign = "start";
        ctx.globalAlpha = 1;
      }

      // ── clients ──
      const drawClient = (c, hl, isSel) => {
        clientXYInto(c, _a);
        const col = colorOf(c.relay);
        const online = visuallyOnline(c);
        const radius = RCFG.CLIENT_RADIUS + (isSel ? 2 : hl ? 1 : 0);
        ctx.beginPath();
        ctx.arc(_a.x, _a.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = col.fill;
        // online but not connected (its relay is down/gone) shows amber
        ctx.strokeStyle = !online ? (hl ? "#555" : "#2a2a2a")
          : (c.online && !c.linked ? "#e0a030" : col.stroke);
        ctx.lineWidth = isSel ? 2 : hl ? 1.2 : 0.8;
        if (hasSel && !hl) { ctx.globalAlpha = 0.35; }
        ctx.fill(); ctx.stroke();
        ctx.globalAlpha = 1;
        if (hl) {
          ctx.beginPath();
          ctx.arc(_a.x, _a.y, radius + (isSel ? 4 : 3), 0, Math.PI * 2);
          ctx.strokeStyle = isSel ? col.stroke : (c.online ? col.a(0.4) : "rgba(68,68,68,0.4)");
          ctx.lineWidth = isSel ? 1.5 : 0.8;
          ctx.stroke();
        }
      };
      const hlList = [];
      for (const c of clients) {
        if (hlClients.has(c)) { hlList.push(c); continue; }
        drawClient(c, false, false);
      }
      for (const c of hlList) drawClient(c, true, c === selObj);

      // ── moving dots (migrate / intro / arrive) ──
      let w = 0;
      for (let i = 0; i < pulses.length; i++) {
        const p = pulses[i];
        const progress = (clock - p.t0) / PULSE_SECONDS;
        if (progress >= 1) continue;
        pulses[w++] = p;
        const k = Math.max(0, progress);
        posInto(p.from, _c); posInto(p.to, _d);
        const x1 = _c.x, y1 = _c.y, x2 = _d.x, y2 = _d.y;
        const x = x1 + (x2 - x1) * k, y = y1 + (y2 - y1) * k;
        const alpha = 1 - k * k;
        const tailT = k - 0.15;
        if (tailT > 0) {
          ctx.beginPath();
          ctx.moveTo(x1 + (x2 - x1) * tailT, y1 + (y2 - y1) * tailT);
          ctx.lineTo(x, y);
          ctx.strokeStyle = p.color + (Math.floor(alpha * 80)).toString(16).padStart(2, "0");
          ctx.lineWidth = p.width * 0.5;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(x, y, p.width + 1, 0, Math.PI * 2);
        ctx.fillStyle = p.color + (Math.floor(alpha * 255)).toString(16).padStart(2, "0");
        ctx.shadowColor = p.color; ctx.shadowBlur = 6;
        ctx.fill();
        ctx.shadowBlur = 0;
      }
      pulses.length = w;
      ctx.restore();
    }

    return {
      draw, resize, tick, hitTest, setSelected, setLayout, layoutBlend: () => mix,
      zoomAtClient, panByClient, resetView, get zoom() { return zoom; },
      // where a node is on the page right now (client pixels); used by tests
      clientPosOf(obj) {
        const rect = canvas.getBoundingClientRect(); posInto(obj, _a);
        return { x: rect.left + (panX + _a.x * zoom) * (rect.width / W), y: rect.top + (panY + _a.y * zoom) * (rect.height / H) };
      },
      onTransmit, onBuffer, clearEffects, pulseCount, notePresence, visuallyOnline, colorOf,
    };
  }

  root.MeshRender = { create: createRenderer, RCFG };
})(typeof globalThis !== "undefined" ? globalThis : this);
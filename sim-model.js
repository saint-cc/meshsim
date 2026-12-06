(typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD = Object.assign((typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD || {}, { "sim-model.js": "p3-17" });
// ═══════════════════════════════════════
//   SIM MODEL — MeshChat relay migration
//   Pure simulation state + rules. No DOM, no canvas, no wall clock, no
//   Math.random: runs identically in the browser and in Node.
//
//   WHAT IS MODELLED (protocol.md, "Relay Migration", "Sending", "Offline
//   Delivery", "Relay Discovery"):
//     * every client keeps, per contact, a relay hint {relay, seen}; a hint is
//       adopted only if its timestamp is newer than `seen` (updateRelay), with
//       the timestamp clamped to the receiver's clock
//     * hints are learned from four paths: a signed message (the
//       sender's relay rides in it), the RECEIVED auto-ack (which is a message),
//       an app:migrate notice, and the SEEN→restore handshake (see that section). Only the owner is a source — no gossip
//     * a send goes to the contact's believed relay, never based on presence;
//       if that relay is unreachable it falls back to the sender's own relay,
//       which buffers for someone who will never connect there (lossy path)
//     * relay buffers: 100 packets per recipient bucket, 10 reserved for
//       migrate notices, fair-share eviction (heaviest sender's oldest),
//       7 d TTL for messages and for migrate notices, migrate notices are
//       always buffered (even when delivered live) and overwrite per sender
//     * on commit the migrating client stamps its own relay, notifies every
//       contact via that contact's believed relay (fallback: its signal
//       socket), reconnects, and after 10 s drains the old relay for 3 s
//
//   NOT MODELLED (on purpose, per scope): devices, X4DH sessions/held outbox,
//   backup contents/merge (only the SEEN→restore handshake is modelled), relay probation for
//   never-seen recipients, the self-breadcrumb copy (needs a second device),
//   byte-size limits, clock skew between clients.
//
//   ASSUMPTIONS that are mine, not the protocol's (reasoned, not observed):
//     * a client whose relay is down gives up and migrates after a lognormal
//       delay (params.giveUp); a client that migrates away from a dead relay
//       first connects to the new one, so its notices fall back there
//     * if a client goes offline before the 10 s drain fires, no drain happens
//     * availability: exponential online sessions, lognormal (heavy tailed)
//       offline gaps, so some clients stay away longer than a TTL
//
//   Time is simulated seconds (real protocol constants, e.g. 86400 = 24 h).
//   All delays are events on one queue ordered by (time, insertion order).
//
//   Hooks (all optional):
//     hooks.god(text, cls, t, level)   global log; level 1 = important, 2 = chatty
//     hooks.node(id, text, cls, t)     per-node log ("" = spacer)
//     hooks.transmit({from,to,kind,width,t0,dur})   one hop of any packet (client↔relay, or the
//                                                    intro/arrive hop between clients); kind is
//                                                    msg | stale | fallback | migrate | intro | arrive | restore
//     hooks.buffer(relay)                           a packet was parked in a relay's buffer (recipient not connected)
//     hooks.presence(client, online)
//     hooks.reset()
//   Traffic kinds: msg | stale | fallback.  Hop kinds: migrate | intro | arrive
// ═══════════════════════════════════════
(function (root) {
  "use strict";

  const RNG = (typeof require === "function" && typeof module !== "undefined" && module.exports)
    ? require("./sim-rng.js") : root.SimRNG;

  // ── protocol constants (protocol.md "Constants" / "Server Configuration") ──
  const P = {
    BUF_MAX_MSGS:    200,        // packets per recipient bucket
    BUF_RESERVED:    10,         // of those, only migrate/burn may use
    TTL_MSG:         604800,     // 7 d
    TTL_MIGRATE:     604800,     // 7 d
    DRAIN_DELAY:     10,         // s after commit
    DRAIN_OPEN:      3,          // s the old relay is held open
    RECONNECT_MIN:   3,          // s, signal reconnect delay
    RECONNECT_JIT:   7,
    SWEEP_EVERY:     3600,       // relay buffer expiry sweep
  };

  // ── small helper: log-spaced histogram, cheap enough to query every frame ──
  function makeHist() {
    const LO = 0.1, RATIO = 1.25, N = 60;
    const counts = new Float64Array(N + 2);
    let count = 0, sum = 0;
    const LR = Math.log(RATIO);
    const edge = i => LO * Math.pow(RATIO, i);          // upper edge of bin i (bin 0 = [0, LO])
    return {
      add(x) {
        const b = x <= LO ? 0 : Math.min(N + 1, 1 + Math.floor(Math.log(x / LO) / LR));
        counts[b]++; count++; sum += x;
      },
      get count() { return count; },
      get mean() { return count ? sum / count : NaN; },
      quantile(q) {
        if (!count) return NaN;
        const target = q * count;
        let cum = 0;
        for (let b = 0; b < counts.length; b++) {
          if (cum + counts[b] >= target) {
            const lo = b === 0 ? 0 : edge(b - 1), hi = edge(b);
            const f = counts[b] ? (target - cum) / counts[b] : 0;
            return lo + (hi - lo) * Math.min(1, Math.max(0, f));
          }
          cum += counts[b];
        }
        return edge(N + 1);
      },
    };
  }

  function createModel(opts) {
    opts = opts || {};
    const hooks = opts.hooks || {};
    const G = !!hooks.god, NL = !!hooks.node;

    const cfg = Object.assign({ CLIENT_COUNT: 10, RELAY_COUNT: 3, CONTACT_AVG: 4 }, opts.cfg);

    // Live-tunable. Durations named *Min are minutes; rates say their unit.
    const params = Object.assign({
      msgPerHour:    6,        // messages per online client per hour (new conversations; replies come on top)
      replyChance:   60,       // % of received messages the recipient answers (if online when it arrives, after a few minutes)
      patience:      3,        // unanswered messages to one contact before the sender stops writing to them (0 = never)
      patienceWait:  180,      // min, median pause after that (lognormal); a message from the contact ends it at once
      onlineMean:    120,      // min, mean online session (0 = no churn)
      offlineMedian: 60,       // min, median offline gap
      offlineSigma:  1.5,      // lognormal sigma of offline gaps (heavy tail)
      churnPaused:   false,
      hopDelay:      1,        // s one packet hop takes
      moveRate:      0,        // voluntary relay moves per client per day
      outageRate:    0,        // relay outages per relay per day
      outageMean:    30,       // min, median outage length
      goneRate:      0,        // permanent relay deaths per relay per day
      giveUp:        20,       // min, median wait before abandoning a dead relay (0 = never)
      introduce:     0.2,      // evolve: new connections per client per day
      arrivePct:     10,       // evolve: new nodes per day, as % of the target population (CLIENT_COUNT)
      arriveCross:   60,       // % of newcomers that pick a relay other than their inviter's
      angryMins:     60,       // evolve: a client on an overloaded relay gets fed up after this long on average (0 = never)
      selfHost:      0,        // % of moves that go to a brand-new relay the client was not told about (0 = only relays known from contacts)
      angryTries:    3,        // evolve: angry moves a client makes before it gives up (0 = never gives up)
      angryPause:    360,      // min, how long it then stays put however loaded its relay is
      seenPoll:      30,       // s between a client's sig:announce polls (0 = SEEN/restore path and backups off)
      restorePending: 0,       // min after which a stuck restore_req may be re-sent (0 = never, as the client is today)
      relayCapacity: 6,        // packets/min a relay handles at 100 % load (a "packet" = one hop touching the relay)
      // protocol variants (default = the protocol as specified)
      extraDrains:   [],       // extra drains of the old relay, seconds after commit
      reciprocate:   false,    // on learning a contact migrated, re-announce my own recent migration to them
    }, opts.params);

    const ANGRY_LOAD_THRESHOLD = 0.6;
    const PIONEER_CHANCE       = 0.08;
    const FLUSH_SPACING        = 0.08;   // s between packets of one flush
    const LOAD_TAU             = 300;    // s, window of the load average
    const RECIPROCATE_WINDOW   = 7 * 86400;
    const REPLY_MEDIAN         = 180;    // s, median time a human takes to answer
    const OFFLINE_LINK_CHANCE  = 0.1;    // evolve: share of new connections that may involve an offline node

    // ── world state ──
    let rng = RNG.create(opts.seed !== undefined ? opts.seed : RNG.freshSeed());
    let clients = [], relays = [];
    const clientById = new Map();
    let time = 0;
    let evolveActive = false;
    let onlineCount = 0, bufferedTotal = 0, pendingMsg = 0;
    let totalMsgs = 0, totalMigrates = 0, topologyVersion = 0, pktSeq = 0;
    let openConvs = new Set();
    let stats, latHist, convHist;

    function newStats() {
      latHist = makeHist(); convHist = makeHist();
      openConvs = new Set();
      return {
        msgSent: 0, msgDelivered: 0, ackSent: 0, ackDelivered: 0,
        lost: { msg: {}, ack: {} },
        lostRoot: { away: 0, misrouted: 0, "buffer-full": 0, "dropped-delivery": 0, "relay-died": 0, "no-connection": 0 },
        fallbackSent: 0,
        misplaced: { old: { buffered: 0, delivered: 0, lost: 0 }, other: { buffered: 0, delivered: 0, lost: 0 } },
        migrations: 0, convDone: 0, convSuperseded: 0,
        learnedVia: { migrate: 0, msg: 0, ack: 0, restore: 0 },
        restore: { req: 0, dropped: { req: 0, ack: 0, push: 0 }, cooldown: 0, noToken: 0, healed: 0, refreshed: 0,
                   ack: 0, noBackup: 0, push: 0, pushRefused: 0, fulfilled: 0, backups: 0, seen: 0 },
        drains: 0, drainFailed: 0, drainSkipped: 0,
        churnEvents: 0, outages: 0, relaysGone: 0, newConnections: 0,
        reciprocated: 0, angryMoves: 0, angryGaveUp: 0, replies: 0, patienceStops: 0,
      };
    }

    // ═══════════════════════════════════════
    //   EVENT QUEUE  (binary min-heap on (t, seq))
    // ═══════════════════════════════════════
    const heap = [];
    let seq = 0;
    const less = (a, b) => a.t < b.t || (a.t === b.t && a.seq < b.seq);
    function heapPush(e) {
      let i = heap.push(e) - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(heap[i], heap[p])) break;
        const tmp = heap[i]; heap[i] = heap[p]; heap[p] = tmp; i = p;
      }
    }
    function heapPop() {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && less(heap[l], heap[m])) m = l;
          if (r < heap.length && less(heap[r], heap[m])) m = r;
          if (m === i) break;
          const tmp = heap[i]; heap[i] = heap[m]; heap[m] = tmp; i = m;
        }
      }
      return top;
    }
    const schedule = (delay, fn) => heapPush({ t: time + delay, seq: seq++, fn });
    const at = (t, fn) => heapPush({ t: Math.max(t, time), seq: seq++, fn });

    // Relay load: an exponentially weighted packet rate (window LOAD_TAU), read as a
    // fraction of params.relayCapacity. Every hop that touches a relay counts once.
    // It is computed when read, so it decays on its own when traffic stops.
    function loadOf(r) {
      if (r.state === "gone") return 0;
      const rate = r.rate * Math.exp(-(time - r.rateT) / LOAD_TAU);        // packets / s
      return Math.min(1, rate * 60 / Math.max(0.1, params.relayCapacity));
    }
    function touch(r) {
      r.rate = r.rate * Math.exp(-(time - r.rateT) / LOAD_TAU) + 1 / LOAD_TAU;
      r.rateT = time;
    }

    function advance(dt) {
      const target = time + dt;
      while (heap.length && heap[0].t <= target) {
        const e = heapPop();
        time = e.t;
        e.fn();
      }
      time = target;
    }

    // ═══════════════════════════════════════
    //   HELPERS
    // ═══════════════════════════════════════
    function fmtT(t) {
      const d = Math.floor(t / 86400);
      const h = Math.floor((t % 86400) / 3600);
      const m = Math.floor((t % 3600) / 60);
      const s = t % 60;
      const p2 = n => String(n).padStart(2, "0");
      return (d ? d + "d " : "") + p2(h) + ":" + p2(m) + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
    }
    function fmtDur(s) {
      if (!(s >= 0)) return "—";
      if (s < 90) return s.toFixed(0) + "s";
      if (s < 5400) return (s / 60).toFixed(0) + "m";
      if (s < 172800) return (s / 3600).toFixed(1) + "h";
      return (s / 86400).toFixed(1) + "d";
    }
    const rn = r => r.id.split(".")[0];
    const s6 = c => c.id.slice(0, 6);

    function god(text, cls = "god", level = 2) {
      if (G) hooks.god(`${fmtT(time)} ${text}`, cls, time, level);
    }
    function nlog(id, text, cls = "info") {
      if (NL) hooks.node(id, text ? `${fmtT(time)} ${text}` : "", cls, time);
    }

    const expRand = mean => -Math.log(1 - rng.next()) * mean;
    function normal() {
      let u = 0; while (u === 0) u = rng.next();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng.next());
    }
    const lognormal = (median, sigma) => median * Math.exp(sigma * normal());

    // Every hop goes through here: sender → relay, relay → recipient, flush, drain.
    // The renderer decides what to draw (a glow on the client↔relay line for all of
    // them, a moving dot only for migrate/intro/arrive).
    function transmit(from, to, kind, width, onArrive) {
      const dur = params.hopDelay;
      if (from.kind === "relay") touch(from); else if (to.kind === "relay") touch(to);
      if (hooks.transmit) hooks.transmit({ from, to, kind, width, t0: time, dur });
      if (onArrive) schedule(dur, onArrive);
    }

    // ═══════════════════════════════════════
    //   WORLD CONSTRUCTION
    // ═══════════════════════════════════════
    function keyToPos(id) {
      let h = 0;
      for (let i = 0; i < id.length; i++) h = Math.imul(31, h) + id.charCodeAt(i) | 0;
      return { x: ((h >>> 0) & 0xFFFF) / 0xFFFF, y: ((h >>> 16) & 0xFFFF) / 0xFFFF };
    }
    const randId = prefix => prefix + rng.next().toString(36).slice(2, 10);

    function randomDegreeTarget() {
      const half = Math.max(1, Math.round(cfg.CONTACT_AVG * 0.5));
      return Math.max(1, cfg.CONTACT_AVG - half + rng.int(half * 2 + 1));
    }

    function makeRelay(i) {
      const r = {
        kind: "relay", index: i, id: `relay${String(i + 1).padStart(2, "0")}.mesh`,
        state: "up",                 // up | down | gone
        clients: 0,                  // clients configured for this relay
        rate: 0, rateT: 0,           // load average state (see loadOf); r.load is a getter
        bufSize: 0,
        buf: new Map(),              // recipient id -> [packet]
        drains: new Map(),           // client id -> expiry of an open drain connection
      };
      Object.defineProperty(r, "load", { get: () => loadOf(r), enumerable: true });
      return r;
    }

    // Long-run share of time a client is online under the churn settings: mean online session
    // over (mean online + mean offline); the mean of a lognormal is median·e^(σ²/2).
    function expectedOnline() {
      if (params.onlineMean <= 0) return 1;
      const on = params.onlineMean * 60;
      const off = params.offlineMedian * 60 * Math.exp(params.offlineSigma * params.offlineSigma / 2);
      return on / (on + off);
    }

    // `steady`: a client of the starting population, caught mid-way through its availability
    // cycle (online with the long-run probability; an offline gap is partly over already, drawn from
    // the equilibrium residual: U × a length-biased lognormal). Without it the client has just
    // arrived and `online` says whether it is using the app right now.
    function makeClient(relay, online = rng.next() > 0.2, steady = false) {
      const id = randId("c");
      const pos = keyToPos(id);
      relay.clients++;
      const c = {
        kind: "client", id, x: pos.x, y: pos.y, relay,
        prevRelay: null, migratedAt: -1, migEpoch: 0,
        online: false, linked: false,
        contacts: [], rec: new Map(),     // contactId -> { relay, seen }
        msgCount: 0, contactTarget: randomDegreeTarget(),
        conv: null, giveUpPending: false, reciprocated: null,
        angryCount: 0, angryLast: -1, angryUntil: 0,   // angry-move budget (see noteAngry)
        sess: 0, recvCount: 0, holds: new Set(),                      // restore: session counter; ids whose backup (and token) I hold
        pend: new Map(), reqOkAt: new Map(), servedAt: new Map(), acceptedAt: new Map(),
      };
      clientById.set(id, c);
      if (online) { c.online = true; onlineCount++; if (relay.state === "up") c.linked = true; sessionStart(c); }
      if (steady && !online && params.onlineMean > 0) {
        const residual = rng.next() * lognormal(params.offlineMedian * 60 * Math.exp(params.offlineSigma * params.offlineSigma), params.offlineSigma);
        schedule(Math.max(1, residual), () => toggle(c));
      } else scheduleToggle(c);
      return c;
    }

    // The contact record starts from the address exchange: right relay, and a
    // timestamp older than anything real (the protocol uses 0 against epoch
    // milliseconds; the sim clock itself starts at 0, so -1 keeps "any dated
    // information outranks the address" true at t = 0 too).
    function wireMutual(a, b) {
      if (!a.rec.has(b.id)) { a.contacts.push(b); a.rec.set(b.id, { relay: b.relay, seen: -1, unanswered: 0, waitUntil: 0 }); }
      if (!b.rec.has(a.id)) { b.contacts.push(a); b.rec.set(a.id, { relay: a.relay, seen: -1, unanswered: 0, waitUntil: 0 }); }
      topologyVersion++;
    }

    function clearWorld() {
      clients = []; relays = [];
      clientById.clear();
      heap.length = 0;
      time = 0;
      onlineCount = 0; bufferedTotal = 0; pendingMsg = 0;
      totalMsgs = 0; totalMigrates = 0;
      stats = newStats();
      topologyVersion++;
      for (let i = 0; i < cfg.RELAY_COUNT; i++) relays.push(makeRelay(i));
      schedule(30, msgTick);
      schedule(30, seenTick);
      schedule(1, evolveTick);
      schedule(60, moveTick);
      schedule(60, relayTick);
      schedule(P.SWEEP_EVERY, sweepTick);
      if (hooks.reset) hooks.reset();
    }

    function build(seed) {
      rng = RNG.create(seed !== undefined ? seed : RNG.freshSeed());
      evolveActive = false;
      clearWorld();
      god(`SEED   ${rng.seed}  (${cfg.CLIENT_COUNT} clients, ${cfg.RELAY_COUNT} relays, ~${cfg.CONTACT_AVG} contacts)`, "info", 1);
      // with churn the starting population is drawn from the long-run online share;
      // without churn nobody ever changes state, so keep the old 80 / 20 split
      const pOn = params.onlineMean > 0 ? expectedOnline() : 0.8;
      for (let i = 0; i < cfg.CLIENT_COUNT; i++) clients.push(makeClient(relays[rng.int(relays.length)], rng.next() < pOn, true));
      for (const c of clients) {
        const pool = clients.filter(o => o !== c && !c.rec.has(o.id));
        rng.shuffle(pool);
        for (let i = 0; i < Math.min(c.contactTarget, pool.length); i++) wireMutual(c, pool[i]);
      }
    }

    // ═══════════════════════════════════════
    //   PACKET FATES  (every message ends delivered, lost, or still pending)
    // ═══════════════════════════════════════
    function newPkt(kind, from, to, extra) {
      const p = { id: ++pktSeq, kind, from, to, ts: time, createdAt: time, state: "flight",
                  buffered: false, at: null, mis: null, hint: null, newRelay: null, expiresAt: 0 };
      return extra ? Object.assign(p, extra) : p;
    }

    // Why a message really died, in one word. A packet that had gone to a relay that was not the
    // recipient's (stale hint) is "misrouted" whatever finally killed it; otherwise the final reason decides.
    function lossRoot(pkt, reason) {
      if (reason === "send-failed") return "no-connection";
      if (pkt.mis) return "misrouted";
      if (reason === "relay-gone" || reason === "relay-down-in-flight") return "relay-died";
      if (reason === "evicted" || reason === "refused") return "buffer-full";
      if (reason === "recipient-left") return "dropped-delivery";
      return "away";                                         // expired at the recipient's own relay: they never came back in time
    }
    const REASON_TEXT = {
      expired: "expired in the buffer", evicted: "pushed out of a full buffer", refused: "buffer full of notices, refused",
      "recipient-left": "recipient went offline during the last hop", "relay-gone": "relay is permanently gone",
      "relay-down-in-flight": "relay was down when it arrived", "send-failed": "sender had no connection",
    };

    function lose(pkt, reason) {
      if (pkt.state === "done") return;
      const wasBuffered = pkt.buffered;
      if (wasBuffered) unbuffer(pkt);
      pkt.state = "done";
      if (pkt.kind === "migrate") return;                   // notices are not tracked as fates
      const bucket = stats.lost[pkt.kind];
      bucket[reason] = (bucket[reason] || 0) + 1;
      if (pkt.mis) stats.misplaced[pkt.mis].lost++;
      if (pkt.kind !== "msg") return;
      const root = lossRoot(pkt, reason);
      stats.lostRoot[root]++;
      const where = pkt.at ? ` at ${rn(pkt.at)}${pkt.mis ? " (not their relay" + (pkt.mis === "old" ? ", their old one)" : ")") : ""}` : "";
      const why = `${REASON_TEXT[reason] || reason}${where}, ${fmtDur(time - pkt.createdAt)} after sending${pkt.stale ? "; sender's relay hint was stale" : ""}`;
      if (G) god(`LOST  ${s6(pkt.from)}→${s6(pkt.to)}  ${why}`, "warn", 2);
      nlog(pkt.from.id, `✗ msg to ${s6(pkt.to)} lost: ${why}`, "warn");
      nlog(pkt.to.id,   `✗ msg from ${s6(pkt.from)} lost: ${why}`, "warn");
    }

    function deliver(pkt) {
      if (pkt.state === "done") return;
      pkt.state = "done";
      if (pkt.kind === "msg") {
        stats.msgDelivered++;
        latHist.add(time - pkt.createdAt);
      } else if (pkt.kind === "ack") {
        stats.ackDelivered++;
      }
      if (pkt.mis) stats.misplaced[pkt.mis].delivered++;
    }

    // ═══════════════════════════════════════
    //   RELAY BUFFER  (per recipient bucket)
    // ═══════════════════════════════════════
    function unbuffer(pkt) {
      if (!pkt.buffered) return;
      pkt.buffered = false;
      const R = pkt.at;
      R.bufSize--; bufferedTotal--;
      if (pkt.kind === "msg") pendingMsg--;
    }

    // Evict the oldest regular packet of the sender currently holding the most.
    function evictFairShare(bucket) {
      const counts = new Map(), oldest = new Map();
      for (const q of bucket) {
        if (q.kind === "migrate") continue;
        counts.set(q.from, (counts.get(q.from) || 0) + 1);
        if (!oldest.has(q.from) || q.createdAt < oldest.get(q.from).createdAt) oldest.set(q.from, q);
      }
      let best = null, bestN = -1;
      for (const [s, n] of counts) {
        if (n > bestN || (n === bestN && oldest.get(s).createdAt < oldest.get(best).createdAt)) { best = s; bestN = n; }
      }
      if (!best) return false;
      const victim = oldest.get(best);
      bucket.splice(bucket.indexOf(victim), 1);
      lose(victim, "evicted");
      return true;
    }

    function bufferPush(R, pkt) {
      const rid = pkt.to.id;
      let bucket = R.buf.get(rid);
      if (!bucket) { bucket = []; R.buf.set(rid, bucket); }

      if (pkt.kind === "migrate") {
        // overwrite per sender
        const i = bucket.findIndex(q => q.kind === "migrate" && q.from === pkt.from);
        if (i >= 0) { const old = bucket[i]; bucket.splice(i, 1); unbuffer(old); old.state = "done"; }
        if (bucket.length >= P.BUF_MAX_MSGS && !evictFairShare(bucket)) return;   // all notices: refused
      } else {
        let regular = 0;
        for (const q of bucket) if (q.kind !== "migrate") regular++;
        if (regular >= P.BUF_MAX_MSGS - P.BUF_RESERVED || bucket.length >= P.BUF_MAX_MSGS) {
          if (!evictFairShare(bucket)) { lose(pkt, "refused"); return; }
        }
      }

      pkt.expiresAt = time + (pkt.kind === "migrate" ? P.TTL_MIGRATE : P.TTL_MSG);
      pkt.buffered = true; pkt.at = R; pkt.state = "buffered";
      if (pkt.kind !== "migrate") {
        const recipient = pkt.to;
        if (R !== recipient.relay) {
          pkt.mis = R === recipient.prevRelay ? "old" : "other";
          stats.misplaced[pkt.mis].buffered++;
        }
      }
      bucket.push(pkt);
      R.bufSize++; bufferedTotal++;
      if (pkt.kind === "msg") pendingMsg++;
      if (G && pkt.kind === "msg") god(`BUF   ${rn(R)} ← ${s6(pkt.to)}${pkt.mis ? "  (not their relay)" : ""}`, "warn", 2);
      nlog(R.id, `buffered ${pkt.kind} for ${s6(pkt.to)}`, "warn");
    }

    // Drop whatever has outlived its TTL.
    function expireBucket(R, rid, bucket) {
      for (let i = bucket.length - 1; i >= 0; i--) {
        const q = bucket[i];
        if (q.expiresAt <= time) { bucket.splice(i, 1); if (q.kind === "migrate") { unbuffer(q); q.state = "done"; } else lose(q, "expired"); }
      }
      if (!bucket.length) R.buf.delete(rid);
    }
    function sweep() {
      for (const R of relays) for (const [rid, bucket] of R.buf) expireBucket(R, rid, bucket);
    }
    function sweepTick() { schedule(P.SWEEP_EVERY, sweepTick); sweep(); }

    // A client authenticates (or drains): the relay hands over its bucket, oldest first,
    // one packet every FLUSH_SPACING. A packet leaves the buffer only at the moment it is
    // sent; if the connection closes mid-flush (client goes offline, moves on again, or
    // the relay dies) whatever has not been sent yet simply stays in the buffer.
    function flush(R, client) {
      let bucket = R.buf.get(client.id);
      if (!bucket) return;
      expireBucket(R, client.id, bucket);
      bucket = R.buf.get(client.id);
      if (!bucket || !bucket.length) return;
      const batch = bucket.slice();
      const ep = client.migEpoch;
      const open = () => client.online && client.migEpoch === ep && R.state === "up" && (client.relay !== R || client.linked);
      if (G) god(`FLUSH ${rn(R)} → ${s6(client)}  (${batch.length} pkts)`, "info", 2);
      nlog(client.id, `flushed ${batch.length} buffered packet(s) from ${rn(R)}`, "info");
      batch.forEach((pkt, i) => {
        schedule(i * FLUSH_SPACING, () => {
          if (!pkt.buffered || pkt.at !== R) return;        // evicted, expired, replaced, or already sent
          if (!open()) return;                              // connection closed: the rest stays buffered
          const b = R.buf.get(client.id);
          b.splice(b.indexOf(pkt), 1);
          if (!b.length) R.buf.delete(client.id);
          unbuffer(pkt);
          transmit(R, client, pkt.kind === "migrate" ? "migrate" : "msg", 1.5, () => receive(client, pkt));
        });
      });
    }

    // The last hop reached the client's device. If it went offline during that hop the
    // packet is gone (the relay already handed it over); a migrate notice's durable copy
    // is a different packet object still sitting in the relay's buffer only if it was
    // buffered while live, so nothing is retried here.
    function receive(client, pkt) {
      if (!client.online) { lose(pkt, "recipient-left"); return; }
      process(client, pkt);
    }

    // ═══════════════════════════════════════
    //   CONNECTIONS, AVAILABILITY
    // ═══════════════════════════════════════
    function connect(c) {
      if (!c.online || c.relay.state !== "up") return;
      c.linked = true;
      flush(c.relay, c);
    }

    function setOnline(c, on) {
      if (c.online === on) return;
      c.online = on;
      if (on) {
        onlineCount++;
        sessionStart(c);
        nlog(c.id, "", "info");
        nlog(c.id, `registered at ${rn(c.relay)}`, "online");
        if (c.relay.state === "up") connect(c); else armGiveUp(c);
      } else {
        onlineCount--;
        c.linked = false;
        for (const R of relays) R.drains.delete(c.id);
        nlog(c.id, "", "info");
        nlog(c.id, `logged off at ${rn(c.relay)}`, "online");
      }
      if (hooks.presence) hooks.presence(c, on);
    }

    function scheduleToggle(c) {
      const d = c.online ? expRand(params.onlineMean * 60) : lognormal(params.offlineMedian * 60, params.offlineSigma);
      schedule(Math.max(1, d), () => toggle(c));
    }
    function toggle(c) {
      if (params.churnPaused || params.onlineMean <= 0) { schedule(300, () => toggle(c)); return; }
      setOnline(c, !c.online);
      stats.churnEvents++;
      scheduleToggle(c);
    }

    // ═══════════════════════════════════════
    //   RELAY FAILURE
    // ═══════════════════════════════════════
    function membersOf(R) { return clients.filter(c => c.relay === R); }

    function relayDown(R, durationS) {
      if (R.state !== "up") return;
      R.state = "down"; R.drains.clear();
      stats.outages++;
      god(`OUTAGE ${rn(R)} down for ${fmtDur(durationS)}`, "warn", 1);
      for (const c of membersOf(R)) { c.linked = false; if (c.online) armGiveUp(c); }
      schedule(durationS, () => relayUp(R));
    }
    function relayUp(R) {
      if (R.state !== "down") return;
      R.state = "up";
      god(`RECOVER ${rn(R)} back up`, "info", 1);
      for (const c of membersOf(R)) {
        if (c.online) schedule(P.RECONNECT_MIN + rng.next() * P.RECONNECT_JIT, () => { if (c.relay === R && c.online && R.state === "up" && !c.linked) connect(c); });
      }
    }
    function relayGone(R) {
      if (R.state === "gone") return;
      R.state = "gone"; R.drains.clear();
      stats.relaysGone++;
      let lostN = 0;
      for (const [, bucket] of R.buf) for (const q of bucket.slice()) { if (q.kind === "msg") lostN++; lose(q, "relay-gone"); if (q.kind === "migrate") { unbuffer(q); q.state = "done"; } }
      R.buf.clear();
      god(`GONE   ${rn(R)} is permanently gone  (${lostN} buffered msgs lost)`, "warn", 1);
      for (const c of membersOf(R)) { c.linked = false; if (c.online) armGiveUp(c); }
    }

    // A client whose relay stays dead eventually gives up and moves.
    function armGiveUp(c) {
      if (params.giveUp <= 0 || c.giveUpPending) return;
      c.giveUpPending = true;
      schedule(Math.max(1, lognormal(params.giveUp * 60, 0.8)), () => {
        c.giveUpPending = false;
        if (c.relay.state === "up" || !c.online) return;   // recovered, or re-armed when it comes online
        autoMigrate(c, "relay-down");
      });
    }

    function relayTick() {
      schedule(60, relayTick);
      const pOut = params.outageRate / 86400 * 60, pGone = params.goneRate / 86400 * 60;
      if (pOut <= 0 && pGone <= 0) return;
      for (const R of relays) {
        if (R.state !== "up") continue;
        if (pGone > 0 && rng.next() < pGone) relayGone(R);
        else if (pOut > 0 && rng.next() < pOut) relayDown(R, Math.max(30, lognormal(params.outageMean * 60, 0.8)));
      }
    }

    // ═══════════════════════════════════════
    //   RELAY HINTS  (updateRelay — the timestamp guard)
    // ═══════════════════════════════════════
    function updateRelay(obs, subj, relay, ts, path) {
      const rec = obs.rec.get(subj.id);
      if (!rec) return false;
      ts = Math.min(ts, time);                       // clamp to the receiver's clock
      if (!(ts > rec.seen)) return false;
      rec.relay = relay; rec.seen = ts;
      const cv = subj.conv;
      if (cv && relay === subj.relay && cv.remaining.delete(obs.id)) {
        stats.learnedVia[path]++;
        if (!cv.remaining.size) completeConv(cv);
      }
      return true;
    }

    function completeConv(cv) {
      openConvs.delete(cv);
      cv.subject.conv = null;
      stats.convDone++;
      const dt = time - cv.t0;
      convHist.add(dt);
      god(`CONVERGED ${s6(cv.subject)}  all ${cv.n} contacts know ${rn(cv.subject.relay)}  after ${fmtDur(dt)}`, "migrate", 1);
    }

    // ═══════════════════════════════════════
    //   SENDING
    // ═══════════════════════════════════════
    // Route one packet the way the client does. `S` is the relay of the sender's
    // signal socket and `sigOk` says whether that socket is actually up.
    function dispatch(sender, pkt, S, sigOk) {
      const rec = sender.rec.get(pkt.to.id);
      const R = rec.relay;                           // where the sender BELIEVES the contact is
      let target, fallback = false;
      if (R === S) {
        if (!sigOk) return lose(pkt, "send-failed");
        target = S;
      } else if (R.state === "up") {
        target = R;                                  // outbound relay connection
      } else if (sigOk) {
        target = S; fallback = true;                 // contact's relay unreachable: own signal socket
        stats.fallbackSent++;
      } else {
        return lose(pkt, "send-failed");
      }
      const believedRight = R === pkt.to.relay;
      if (!believedRight) pkt.stale = true;
      const vis = pkt.kind === "migrate" ? "migrate" : fallback ? "fallback" : (believedRight ? "msg" : "stale");
      const width = pkt.kind === "ack" ? 1 : 1.5;
      if (NL && pkt.kind === "msg")
        nlog(sender.id, `→ msg to   ${s6(pkt.to)} via ${rn(target)}${fallback ? " (fallback)" : believedRight ? "" : " ✗ stale"}`, believedRight && !fallback ? "msg" : "warn");
      transmit(sender, target, vis, width, () => relayReceive(target, pkt, fallback));
    }

    function isLive(to, R) {
      if (to.linked && to.relay === R) return true;
      const until = R.drains.get(to.id);
      return until !== undefined && until > time;
    }

    function relayReceive(R, pkt) {
      if (R.state !== "up") { lose(pkt, "relay-down-in-flight"); return; }
      const to = pkt.to;
      const live = isLive(to, R);
      if (live) transmit(R, to, pkt.kind === "migrate" ? "migrate" : "msg", pkt.kind === "ack" ? 1 : 1.5, () => receive(to, pkt));
      // migrate notices are durably buffered even when delivered live
      if (!live || pkt.kind === "migrate") bufferPush(R, pkt);
      if (!live && hooks.buffer) hooks.buffer(R);
    }

    // A packet reaches its recipient (live or from a flush).
    function process(to, pkt) {
      const from = pkt.from;
      if (pkt.kind === "migrate") {
        updateRelay(to, from, pkt.newRelay, pkt.ts, "migrate");
        if (params.reciprocate) reciprocate(to, from);
        return;
      }
      updateRelay(to, from, pkt.hint, pkt.ts, pkt.kind);
      deliver(pkt);
      if (NL) nlog(to.id, `← ${pkt.kind} from ${s6(from)}`, "msg");
      if (pkt.kind === "msg" && params.seenPoll > 0 && ++to.recvCount % 2 === 0) backupRound(to);   // BACKUP_THRESHOLD = 2
      if (pkt.kind === "msg") {
        const rec = to.rec.get(from.id);
        if (rec) { rec.unanswered = 0; rec.waitUntil = 0; }          // they wrote: no longer waiting
        if (to.online && params.replyChance > 0 && rng.next() * 100 < params.replyChance)
          schedule(Math.max(2, lognormal(REPLY_MEDIAN, 1)), () => { if (to.online && sendMessage(to, from)) stats.replies++; });
      }
      if (pkt.kind === "msg" && to.online) sendAck(to, from);
    }

    function sendAck(from, to) {
      const ack = newPkt("ack", from, to, { hint: from.relay });
      stats.ackSent++;
      dispatch(from, ack, from.relay, from.linked);
    }

    function sendMessage(sender, recipient) {
      if (!sender.online) return false;
      const pkt = newPkt("msg", sender, recipient, { hint: sender.relay });
      stats.msgSent++; totalMsgs++; sender.msgCount++;
      const rec = sender.rec.get(recipient.id);
      if (rec && params.patience > 0 && ++rec.unanswered >= params.patience) {     // no answer yet: stop writing for a while
        rec.unanswered = 0;
        rec.waitUntil = time + Math.max(60, lognormal(params.patienceWait * 60, 0.8));
        stats.patienceStops++;
      }
      dispatch(sender, pkt, sender.relay, sender.linked);
      return true;
    }

    // a contact the sender is not currently waiting on (no streak pause running)
    function writable(c) { return c.contacts.filter(x => c.rec.get(x.id).waitUntil <= time); }
    function randomMessage() {
      const n = clients.length;
      if (!n) return false;
      for (let tries = 0; tries < 8; tries++) {
        const c = clients[rng.int(n)];
        if (!c.online || !c.contacts.length) continue;
        const w = writable(c);
        if (w.length) return sendMessage(c, rng.pick(w));
      }
      const online = clients.filter(c => c.online && c.contacts.length && writable(c).length);
      if (!online.length) return false;
      const s = rng.pick(online);
      return sendMessage(s, rng.pick(writable(s)));
    }

    function msgTick() {
      const rate = onlineCount * params.msgPerHour / 3600;
      if (rate <= 0) { schedule(30, msgTick); return; }
      randomMessage();
      schedule(Math.max(0.01, expRand(1 / rate)), msgTick);
    }

    // ═══════════════════════════════════════
    //   MIGRATION
    // ═══════════════════════════════════════
    function migrate(client, newRelay, reason = "manual") {
      if (!client.online || !newRelay || newRelay === client.relay || newRelay.state !== "up") return false;
      const old = client.relay;

      if (client.conv) {                              // superseded before it converged
        stats.convSuperseded++;
        openConvs.delete(client.conv); client.conv = null;
      }
      old.clients = Math.max(0, old.clients - 1);
      newRelay.clients++;

      // 1. stamp own state: a deliberate migration is the new ground truth
      client.prevRelay = old; client.relay = newRelay;
      client.migratedAt = time; client.migEpoch++;
      const epoch = client.migEpoch;
      const t = time;

      const cv = { subject: client, t0: t, n: client.contacts.length, remaining: new Set(client.contacts.map(c => c.id)) };
      if (cv.n) { client.conv = cv; openConvs.add(cv); }

      // signal socket during commit: the old relay if it is alive, else (forced
      // move off a dead relay) the new one the user has just connected to
      const oldAlive = old.state === "up" && client.linked;
      const S = oldAlive ? old : newRelay;

      const tag = reason === "manual" ? "" : `  [${reason}]`;
      god(`MIGRATE ${s6(client)} → ${rn(newRelay)} (was ${rn(old)}, ${cv.n} contacts)${tag}`, "migrate", 1);
      nlog(client.id, `migrated to ${rn(newRelay)}${tag}`, "migrate");
      transmit(client, newRelay, "migrate", 2);

      // 2. notify every contact via the contact's believed relay (fallback: signal socket)
      for (const contact of client.contacts) {
        const pkt = newPkt("migrate", client, contact, { newRelay, ts: t });
        dispatch(client, pkt, S, true);
      }

      // 5. reconnect to the new relay (flushes anything waiting there) …
      client.linked = false;
      connect(client);
      // … and 10 s later open the old relay for 3 s to collect stragglers
      schedule(P.DRAIN_DELAY, () => drain(client, old, epoch));
      for (const off of params.extraDrains) if (off > P.DRAIN_DELAY) schedule(off, () => drain(client, old, epoch));

      totalMigrates++; stats.migrations++;
      return true;
    }

    function drain(client, old, epoch) {
      if (client.migEpoch !== epoch || client.relay === old) return;
      if (!client.online) { stats.drainSkipped++; return; }
      if (old.state !== "up") { stats.drainFailed++; if (G) god(`DRAIN ${s6(client)} ✗ ${rn(old)} unreachable`, "warn", 2); return; }
      stats.drains++;
      const until = time + P.DRAIN_OPEN;
      old.drains.set(client.id, until);
      const n = (old.buf.get(client.id) || []).length;
      if (G) god(`DRAIN ${s6(client)} ⇄ ${rn(old)}  (${n} waiting)`, "migrate", 2);
      nlog(client.id, `draining previous relay ${rn(old)} (${n} waiting)`, "migrate");
      transmit(client, old, "migrate", 1.2);
      flush(old, client);
      schedule(P.DRAIN_OPEN, () => { if (old.drains.get(client.id) === until) old.drains.delete(client.id); });
    }

    // Variant (off by default): having just learned that `from` moved, re-send my
    // own migrate notice if I moved recently — `from` may be holding a stale hint
    // for me. The original timestamp is kept, so no freshness is manufactured.
    function reciprocate(me, from) {
      if (me.migratedAt < 0 || time - me.migratedAt > RECIPROCATE_WINDOW || !me.online) return;
      const key = from.id + ":" + me.migEpoch;
      if (!me.reciprocated) me.reciprocated = new Set();
      if (me.reciprocated.has(key)) return;
      me.reciprocated.add(key);
      stats.reciprocated++;
      const pkt = newPkt("migrate", me, from, { newRelay: me.relay, ts: me.migratedAt });
      dispatch(me, pkt, me.relay, me.linked);
    }


    // ═══════════════════════════════════════
    //   SEEN → RESTORE  (the fourth way a relay hint gets repaired)
    //   Real client: sig:announce poll → relay answers the polled contact with
    //   sig:seen → that contact sends sync:restore_req (+ the token the poller
    //   issued it, if it holds the poller's backup) → poller adopts the sender's
    //   relay (token-gated, signed ts) and acks → ack receiver pushes the acker's
    //   backup → push receiver clears its own pending request to the pusher.
    //   Every restore packet is LIVE-ONLY (never buffered). A request goes to the
    //   contact's believed relay: the home relay → our signal socket; another relay
    //   that is up → dropped there unless the contact is connected there; a relay
    //   that is down → after a connect timeout it falls back to the home socket.
    //   pending is in-memory per session and cleared ONLY by a processed push;
    //   cooldowns (5 min) likewise. Every 10 min: backups to same-relay online
    //   contacts, then a restore_req to ALL contacts, online or not.
    //   Simplifications: announce/seen are not counted as relay load (keepalive);
    //   believed-online = actually online; a push is a no-op merge (nobody loses state).
    // ═══════════════════════════════════════
    const RESTORE_COOLDOWN = 300, RESTORE_CONNECT_TIMEOUT = 5, BACKUP_EVERY = 600;

    function sessionStart(c) {
      const s = ++c.sess;
      c.pend = new Map(); c.reqOkAt = new Map(); c.servedAt = new Map(); c.acceptedAt = new Map();
      if (params.seenPoll > 0) schedule(BACKUP_EVERY * (0.9 + 0.2 * rng.next()), () => restorePeriodic(c, s));
    }

    function restorePeriodic(c, s) {
      if (c.sess !== s || !c.online) return;
      schedule(BACKUP_EVERY * (0.9 + 0.2 * rng.next()), () => restorePeriodic(c, s));
      if (params.seenPoll <= 0) return;
      backupRound(c);
      for (const x of c.contacts) sendRestoreReq(c, x);     // the sweep: everyone
    }

    // pushBackupToContacts: to contacts believed online on my relay (here: actually there and believed right)
    function backupRound(c) {
      for (const x of c.contacts) {
        if (c.linked && x.linked && x.relay === c.relay && c.rec.get(x.id).relay === c.relay && !x.holds.has(c.id)) {
          x.holds.add(c.id); stats.restore.backups++;
        }
      }
    }

    function seenTick() {
      if (params.seenPoll <= 0 || onlineCount <= 0) { schedule(30, seenTick); return; }
      schedule(Math.max(0.01, expRand(params.seenPoll / onlineCount)), seenTick);
      let p = null;
      for (let t = 0; t < 8 && !p; t++) { const c = clients[rng.int(clients.length)]; if (c.online && c.linked && c.contacts.length) p = c; }
      if (!p) return;
      const n = p.contacts.length, batch = Math.min(10, Math.max(3, Math.round(0.1 * n)));
      const R = p.relay;
      for (let i = 0; i < Math.min(batch, n); i++) {
        const m = p.contacts[rng.int(n)];
        if (!m.linked || m.relay !== R || R.state !== "up") continue;      // matched only if connected to THIS relay
        stats.restore.seen++;
        schedule(2 * params.hopDelay, () => { if (m.online) sendRestoreReq(m, p); });
      }
    }

    // one live-only hop pair: from → via (relay) → to, delivered only if `to` is connected at `via`
    function restoreHop(kind, from, via, to, fn) {
      transmit(from, via, "restore", 1, () => {
        if (via.state === "up" && to.linked && to.relay === via) transmit(via, to, "restore", 1, fn);
        else stats.restore.dropped[kind]++;
      });
    }

    function sendRestoreReq(m, p) {
      if (!m.online) return false;
      const at = m.pend.get(p.id);
      if (at !== undefined && !(params.restorePending > 0 && time - at > params.restorePending * 60)) return false;
      if (time - (m.reqOkAt.get(p.id) ?? -Infinity) <= RESTORE_COOLDOWN) return false;
      m.pend.set(p.id, time); stats.restore.req++;
      const R = m.rec.get(p.id).relay, S = m.relay, ts = time;
      if (!m.linked) { stats.restore.dropped.req++; return true; }
      if (R === S) restoreHop("req", m, S, p, () => onRestoreReq(p, m, ts));
      else if (R.state === "up") restoreHop("req", m, R, p, () => onRestoreReq(p, m, ts));
      else schedule(RESTORE_CONNECT_TIMEOUT, () => {                    // dead hint: queue flushes via the home socket
        if (m.linked && m.relay === S) restoreHop("req", m, S, p, () => onRestoreReq(p, m, ts));
        else stats.restore.dropped.req++;
      });
      return true;
    }

    function onRestoreReq(p, m, ts) {
      if (!p.online) return;
      if (time - (p.servedAt.get(m.id) ?? -Infinity) <= RESTORE_COOLDOWN) { stats.restore.cooldown++; return; }
      if (m.holds.has(p.id)) {                                          // token valid: adopt the sender's relay
        const wasWrong = p.rec.get(m.id).relay !== m.relay;
        if (updateRelay(p, m, m.relay, Math.min(ts, time), "restore")) {
          if (wasWrong) { stats.restore.healed++; nlog(p.id, `restore_req from ${s6(m)} → relay corrected to ${rn(m.relay)}`, "migrate"); }
          else stats.restore.refreshed++;
        }
      } else stats.restore.noToken++;
      p.servedAt.set(m.id, time);
      stats.restore.ack++;
      if (m.relay !== p.relay || p.linked) {
        if (m.relay.state === "up") restoreHop("ack", p, m.relay, m, () => onRestoreAck(m, p));
        else stats.restore.dropped.ack++;
      } else stats.restore.dropped.ack++;
    }

    function onRestoreAck(m, p) {
      if (!m.online) return;
      if (!m.holds.has(p.id)) { stats.restore.noBackup++; return; }     // nothing to push: m's pending stays
      if (!m.linked) { stats.restore.dropped.push++; return; }
      stats.restore.push++;
      restoreHop("push", m, m.relay, p, () => onRestorePush(p, m));     // via the home socket: p must be on m's relay
    }

    function onRestorePush(p, m) {
      if (!p.online) return;
      if (time - (p.acceptedAt.get(m.id) ?? -Infinity) <= RESTORE_COOLDOWN) { stats.restore.pushRefused++; return; }
      p.acceptedAt.set(m.id, time);
      p.pend.delete(m.id); p.reqOkAt.set(m.id, time);
      stats.restore.fulfilled++;
    }

    // Where would this client move? Known = relays it believes its contacts are on.
    // A client can only move to a relay it has heard of: the relays it believes its contacts
    // are on (its record of each contact). No contacts' relays up and different from the
    // current one -> nowhere to go. params.selfHost (% of moves) is the one exception: the
    // user sets up their own relay, learnt out of band; it only picks a relay nobody uses yet.
    function chooseTarget(client, reason) {
      const known = [];
      for (const ct of client.contacts) {
        const r = client.rec.get(ct.id).relay;
        if (r.state === "up" && r !== client.relay && !known.includes(r)) known.push(r);
      }
      if (params.selfHost > 0 && rng.next() * 100 < params.selfHost) {
        const unused = relays.find(r => r.state === "up" && r !== client.relay && r.clients === 0);
        if (unused) return { relay: unused, tag: "self-host" };
      }
      if (!known.length) return null;
      const relay = reason === "angry" ? known.slice().sort((a, b) => a.load - b.load)[0] : rng.pick(known);
      return { relay, tag: reason };
    }
    function autoMigrate(client, reason) {
      const t = chooseTarget(client, reason);
      if (!t) {
        if (G) god(`STUCK  ${s6(client)}  wants to leave ${rn(client.relay)} but knows no other relay`, "warn", 2);
        return false;
      }
      return migrate(client, t.relay, t.tag);
    }

    function moveTick() {
      schedule(60, moveTick);
      const p = params.moveRate / 86400 * 60;
      if (p <= 0) return;
      for (const c of clients) if (c.online && rng.next() < p) autoMigrate(c, "voluntary");
    }

    // Everyone on a relay leaves, spread over `spreadS` seconds.
    function exodus(R, spreadS = 300) {
      let n = 0;
      for (const c of membersOf(R)) {
        if (!c.online) continue;
        n++;
        schedule(rng.next() * spreadS, () => { if (c.relay === R && c.online) autoMigrate(c, "exodus"); });
      }
      god(`EXODUS ${rn(R)}  ${n} online clients leaving over ${fmtDur(spreadS)}`, "migrate", 1);
    }

    // ═══════════════════════════════════════
    //   EVOLVE
    // ═══════════════════════════════════════
    function startEvolve() {
      evolveActive = true;
      clearWorld();
      const a = makeClient(relays[0], true);
      const b = makeClient(relays[1] || relays[0], true);
      wireMutual(a, b);
      clients.push(a, b);
      god(`EVOLVE  started — seeded 2:2, growing toward ${cfg.CLIENT_COUNT} clients / ${cfg.RELAY_COUNT} relays`, "info", 1);
    }
    function stopEvolve() {
      evolveActive = false;
      cfg.CLIENT_COUNT = clients.length;
      god(`EVOLVE  stopped at ${clients.length} clients`, "info", 1);
    }

    // events expected in one sim-second -> a whole number of them (the fraction is a coin flip)
    function events(expected) { let k = Math.floor(expected); if (rng.next() < expected - k) k++; return k; }

    function evolveTick() {
      schedule(1, evolveTick);
      if (!evolveActive) return;
      const n = clients.length;
      for (let k = events(n * params.introduce / 86400); k > 0; k--) tryIntroduce();
      for (let k = events(cfg.CLIENT_COUNT * params.arrivePct / 100 / 86400); k > 0; k--) tryArrive();
      if (params.angryMins > 0) {
        const p = 1 / (params.angryMins * 60);                 // hazard per second while on an overloaded relay
        for (const r of relays) {
          if (r.load < ANGRY_LOAD_THRESHOLD || r.state !== "up") continue;
          for (const c of clients) {
            if (c.online && c.relay === r && c.angryUntil <= time && rng.next() < p) {
              if (autoMigrate(c, "angry")) noteAngry(c);
            }
          }
        }
      }
    }

    // A client that keeps getting pushed off overloaded relays tries `angryTries` times and
    // then gives up for `angryPause` minutes: it stays where it is, however loaded. Moves
    // further apart than the pause do not add up (the count starts over).
    function noteAngry(c) {
      stats.angryMoves++;
      if (params.angryTries <= 0) return;
      const pause = params.angryPause * 60;
      if (time - c.angryLast > pause) c.angryCount = 0;
      c.angryLast = time;
      if (++c.angryCount >= params.angryTries) {
        c.angryCount = 0;
        c.angryUntil = time + pause;
        stats.angryGaveUp++;
        if (G) god(`GIVEUP ${s6(c)} stops moving after ${params.angryTries} angry moves, stays ${fmtDur(pause)}`, "warn", 2);
        nlog(c.id, `gave up moving after ${params.angryTries} angry moves (for ${fmtDur(pause)})`, "warn");
      }
    }

    // Who can take part in a new connection (introduction, invitation): people who are online
    // right now. Rarely (OFFLINE_LINK_CHANCE) it may be someone who is offline: the link still
    // forms, but nothing travels, so nothing is drawn and no packet is counted.
    function linkPool(list) {
      return rng.chance(OFFLINE_LINK_CHANCE) ? list : list.filter(c => c.online);
    }

    function tryIntroduce() {
      const eligibleA = linkPool(clients.filter(c => c.contacts.length > 0 && c.contacts.length < c.contactTarget));
      if (!eligibleA.length) return false;
      const a = rng.pick(eligibleA);
      const introducers = a.contacts.filter(c => c.online);        // the introducer has to be there
      if (!introducers.length) return false;
      const b = rng.pick(introducers);
      const candidates = linkPool(b.contacts.filter(c => c !== a && !a.rec.has(c.id) && c.contacts.length < c.contactTarget));
      if (!candidates.length) return false;
      const cNode = rng.pick(candidates);
      wireMutual(a, cNode);
      stats.newConnections++;
      if (a.online && cNode.online) transmit(a, cNode, "intro", 1.3);
      god(`INTRO  ${s6(a)} ↔ ${s6(cNode)}  (via ${s6(b)})`, "info", 2);
      nlog(a.id,     `introduced to ${s6(cNode)} by ${s6(b)}`, "info");
      nlog(cNode.id, `introduced to ${s6(a)} by ${s6(b)}`, "info");
      return true;
    }

    function tryArrive() {
      if (clients.length >= cfg.CLIENT_COUNT) return false;
      const unusedRelay = relays.find(r => r.clients === 0 && r.state === "up");
      if (unusedRelay && rng.chance(PIONEER_CHANCE) && clients.length + 1 < cfg.CLIENT_COUNT) {
        const a = makeClient(unusedRelay, true), b = makeClient(unusedRelay, true);
        wireMutual(a, b);
        // The pair is not an island: one of them was invited by somebody already on the
        // network (their address came with the invitation), so the new relay is connected.
        const inviterPool = linkPool(clients.filter(c => c.contacts.length < c.contactTarget));
        const inviter = inviterPool.length ? rng.pick(inviterPool) : null;
        if (inviter) wireMutual(a, inviter);
        clients.push(a, b);
        stats.newConnections++;
        god(`ARRIVE pioneer pair ${s6(a)}+${s6(b)} on fresh relay ${rn(unusedRelay)}` + (inviter ? `  (${s6(a)} invited by ${s6(inviter)} on ${rn(inviter.relay)})` : ""), "info", 2);
        nlog(a.id, `joined fresh — pioneering ${rn(unusedRelay)} with ${s6(b)}` + (inviter ? `, invited by ${s6(inviter)}` : ""), "info");
        nlog(b.id, `joined fresh — pioneering ${rn(unusedRelay)} with ${s6(a)}`, "info");
        if (inviter) nlog(inviter.id, `invited ${s6(a)} (pioneering ${rn(unusedRelay)})`, "info");
        return true;
      }
      const anchorPool = linkPool(clients.filter(c => c.contacts.length < c.contactTarget));
      if (!anchorPool.length) return false;
      const anchor = rng.pick(anchorPool);
      // A newcomer is invited by the anchor (address exchange) but chooses its own relay:
      // usually somebody else's, which is what makes contacts span relays.
      let home = anchor.relay;
      if (rng.next() * 100 < params.arriveCross) {
        const others = relays.filter(r => r !== anchor.relay && r.state === "up" && r.clients > 0);
        if (others.length) home = rng.pick(others);
      }
      const fresh = makeClient(home, true);
      wireMutual(fresh, anchor);
      clients.push(fresh);
      stats.newConnections++;
      if (anchor.online) transmit(anchor, fresh, "arrive", 1.3);
      god(`ARRIVE ${s6(fresh)} joins on ${rn(home)}, invited by ${s6(anchor)} on ${rn(anchor.relay)}`, "info", 2);
      nlog(fresh.id, `joined on ${rn(home)}, invited by ${s6(anchor)} (${rn(anchor.relay)})`, "info");
      return true;
    }

    // ═══════════════════════════════════════
    //   MANUAL ACTIONS  (target = a client or relay object, as the UI selected)
    // ═══════════════════════════════════════
    function pickClientFor(target, label, need) {
      if (!target) { god(`${label} — no node selected`, "warn", 1); return null; }
      if (target.kind === "client") return target;
      const pool = clients.filter(c => c.relay === target && c.online && need(c));
      if (!pool.length) { god(`${label} — no eligible client on relay`, "warn", 1); return null; }
      return rng.pick(pool);
    }
    function manualMigrate(target) {
      const client = pickClientFor(target, "MIGRATE SELECTED", () => true);
      if (!client) return false;
      if (!client.online) { god(`MIGRATE SELECTED — client offline`, "warn", 1); return false; }
      const ups = relays.filter(r => r !== client.relay && r.state === "up");
      if (!ups.length) { god(`MIGRATE SELECTED — no other relay is up`, "warn", 1); return false; }
      return migrate(client, rng.pick(ups), "manual");
    }
    function manualSend(target) {
      const sender = pickClientFor(target, "SEND FROM SEL", c => c.contacts.length > 0);
      if (!sender) return false;
      if (!sender.online) { god(`SEND FROM SEL — sender offline`, "warn", 1); return false; }
      if (!sender.contacts.length) { god(`SEND FROM SEL — no contacts`, "warn", 1); return false; }
      return sendMessage(sender, rng.pick(sender.contacts));
    }
    function manualRelayDown(target, minutes = 30) {
      const R = target && target.kind === "relay" ? target : (target && target.relay);
      if (!R) { god(`RELAY DOWN — no node selected`, "warn", 1); return false; }
      relayDown(R, minutes * 60); return true;
    }
    function manualRelayGone(target) {
      const R = target && target.kind === "relay" ? target : (target && target.relay);
      if (!R) { god(`KILL RELAY — no node selected`, "warn", 1); return false; }
      relayGone(R); return true;
    }
    function manualExodus(target) {
      const R = target && target.kind === "relay" ? target : (target && target.relay);
      if (!R) { god(`EXODUS — no node selected`, "warn", 1); return false; }
      exodus(R); return true;
    }

    // ═══════════════════════════════════════
    //   STATS SNAPSHOT  (numbers only; presentation is the caller's job)
    // ═══════════════════════════════════════
    function getStats() {
      const s = {};
      let degreeSum = 0, stalePairs = 0, stale7d = 0;
      for (const c of clients) {
        degreeSum += c.contacts.length;
        for (const ct of c.contacts) {
          if (c.rec.get(ct.id).relay !== ct.relay) {
            stalePairs++;
            if (ct.migratedAt >= 0 && time - ct.migratedAt > 7 * 86400) stale7d++;
          }
        }
      }
      let lostMsg = 0;
      for (const k in stats.lost.msg) lostMsg += stats.lost.msg[k];
      let openRemaining = 0;
      for (const cv of openConvs) openRemaining += cv.remaining.size;

      s.clients = clients.length; s.relays = relays.length;
      s.relaysUp = relays.reduce((n, r) => n + (r.state === "up" ? 1 : 0), 0);
      s.online = onlineCount;
      s.linked = clients.reduce((n, c) => n + (c.linked ? 1 : 0), 0);
      s.time = time;

      s.msgSent = stats.msgSent; s.msgDelivered = stats.msgDelivered;
      s.msgLost = lostMsg; s.lostBy = Object.assign({}, stats.lost.msg); s.lostRoot = Object.assign({}, stats.lostRoot);
      s.msgPending = pendingMsg;
      s.msgInflight = stats.msgSent - stats.msgDelivered - lostMsg - pendingMsg;
      s.deliveryPct = stats.msgSent ? 100 * stats.msgDelivered / stats.msgSent : NaN;
      s.latP50 = latHist.quantile(0.5); s.latP95 = latHist.quantile(0.95); s.latMean = latHist.mean;
      s.ackSent = stats.ackSent; s.ackDelivered = stats.ackDelivered;
      s.ackLost = Object.values(stats.lost.ack).reduce((a, b) => a + b, 0);
      s.fallbackSent = stats.fallbackSent;
      s.misplaced = JSON.parse(JSON.stringify(stats.misplaced));

      s.migrations = stats.migrations;
      s.convDone = stats.convDone; s.convSuperseded = stats.convSuperseded;
      s.convOpen = openConvs.size; s.convOpenObservers = openRemaining;
      s.convP50 = convHist.quantile(0.5); s.convP90 = convHist.quantile(0.9); s.convMax = convHist.quantile(1);
      s.learnedVia = Object.assign({}, stats.learnedVia);
      s.drains = stats.drains; s.drainFailed = stats.drainFailed; s.drainSkipped = stats.drainSkipped;
      s.reciprocated = stats.reciprocated; s.replies = stats.replies; s.patienceStops = stats.patienceStops;
      s.restore = JSON.parse(JSON.stringify(stats.restore));
      { let w = 0; for (const c of clients) if (c.online) w += c.pend.size; s.restorePending = w; }
      s.angryMoves = stats.angryMoves; s.angryGaveUp = stats.angryGaveUp;

      s.stalePairs = stalePairs; s.stale7d = stale7d; s.pairs = degreeSum;
      s.bufferDepth = bufferedTotal;
      s.activeLinks = degreeSum / 2;
      s.avgDegree = clients.length ? degreeSum / clients.length : 0;
      let imb = 0;
      if (relays.length) {
        let sum = 0; for (const r of relays) sum += r.load;
        const mean = sum / relays.length; let v = 0;
        for (const r of relays) v += (r.load - mean) * (r.load - mean);
        imb = Math.sqrt(v / relays.length);
      }
      s.onlineExpected = expectedOnline();
      s.relayImbalance = imb;
      { let mx = 0, sm = 0; for (const r of relays) { const l = r.load; sm += l; if (l > mx) mx = l; } s.loadMean = relays.length ? sm / relays.length : 0; s.loadMax = mx; }
      s.churnEvents = stats.churnEvents; s.outages = stats.outages; s.relaysGone = stats.relaysGone;
      s.newConnections = stats.newConnections;
      s.totalMsgs = totalMsgs; s.totalMigrates = totalMigrates;
      return s;
    }

    return {
      cfg, params, hooks, P,
      build, advance, at, sweep, expectedOnline,
      startEvolve, stopEvolve,
      randomMessage, migrate, exodus, relayDown, relayGone,
      manualMigrate, manualSend, manualRelayDown, manualRelayGone, manualExodus,
      getStats, fmtDur, fmtT,
      get clients() { return clients; },
      get relays()  { return relays; },
      get time()    { return time; },
      get seed()    { return rng.seed; },
      get evolveActive()    { return evolveActive; },
      get topologyVersion() { return topologyVersion; },
      get onlineCount()     { return onlineCount; },
      get bufferedTotal()   { return bufferedTotal; },
      get totalMsgs()       { return totalMsgs; },
      get totalMigrates()   { return totalMigrates; },
      clientById: id => clientById.get(id),
      // internals exposed for test.js only — not part of the UI/runner API
      _internals: { sendMessage, autoMigrate, sendRestoreReq, seenTick, updateRelay, bufferPush, newPkt, relayReceive, setOnline, process, dispatch, flush },
    };
  }

  const MeshModel = { create: createModel };
  root.MeshModel = MeshModel;
  if (typeof module !== "undefined" && module.exports) module.exports = MeshModel;
})(typeof globalThis !== "undefined" ? globalThis : this);
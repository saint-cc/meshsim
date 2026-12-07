#!/usr/bin/env node
// ═══════════════════════════════════════
//   HEADLESS RUNNER — MeshChat relay-migration simulation
//   Runs the model without a browser: a span of sim-time, one or many seeds,
//   optional log file, summary to stdout.
//
//   node run.js --time 7d --seed 1 --runs 20 --clients 200 --relays 5 --move-rate 0.2
//   node run.js --time 3d --event 1d:down:2:90          (relay 2 down for 90 min on day 1)
//   node run.js --time 3d --event 1d:kill:2 --give-up 30 (relay 2 dies; clients give up after ~30 min)
//   node run.js --time 2d --event 1d:exodus:1           (everyone on relay 1 leaves within 5 min)
//   node run.js --time 7d --extra-drains 10m,6h,1d      (variant: drain the old relay again later)
//   node run.js --time 1d --log run.log --log-level 2   (full log)
//   node run.js --time 1d --check                       (same seed twice => identical log?)
//
//   Times take a unit: 90s, 15m, 6h, 7d (bare number = seconds).
//
//   Topology   --relays N [3]  --clients N [50]  --contacts N [4]
//   Traffic    --msg-per-hour R [6]   messages per online client per hour
//   Churn      --online-mean T [2h]   --offline-median T [1h]   --offline-sigma S [1.5]
//              (--online-mean 0 = nobody ever goes offline)
//   Load       --capacity N [6]       packets/min a relay handles at 100 % load
//   Migration  --move-rate R [0]      voluntary moves per client per day
//   Failures   --outage-rate R [0]    outages per relay per day    --outage-mean T [30m]
//              --gone-rate R [0]      permanent deaths per relay per day
//              --give-up T [20m]      median wait before leaving a dead relay (0 = never)
//   Scripted   --event T:ACTION:RELAY[:ARG]   (repeatable; RELAY is 1-based)
//              down (ARG minutes [30]) | kill | exodus (ARG spread seconds [300])
//              move (RELAY ignored, ARG = how many random clients migrate [5])
//   Variants   --extra-drains T,T,..   extra drains of the old relay after commit
//              --reciprocate           re-announce own recent migration on learning a contact's
//   Evolve     --evolve  --introduce N [0.2]  new connections per client per day
//              --arrive P [10]  new nodes per day, % of the target client count   --arrive-cross P [60]
//              --angry M [60]  minutes until a client on an overloaded relay moves (0 = never)
//              --angry-tries N [3]  angry moves before a client gives up (0 = never)
//              --angry-pause T [6h]  how long it then stays put
//   Chat       --reply P [60]  % of received messages answered   --patience N [3]  unanswered messages before the sender pauses (0 = never)
//              --patience-wait T [3h]  median pause
//   Moves      --self-host P [0]  % of moves to a brand-new relay (default: only relays known from contacts)
//   SEEN/restore  --seen-poll S [30]  announce interval, 0 = off   --restore-pending T [never]  re-send a stuck restore_req after T
//   Other      --hop T [1s]  --seed N [1]  --runs K [1]  --time T [1d]
//              --log FILE  --log-level 1|2 [1]  --check  --json  --detail
// ═══════════════════════════════════════
"use strict";
const fs = require("fs");
const crypto = require("crypto");
const MeshModel = require("./sim-model.js");

// ── args ──
const argv = process.argv.slice(2);
const flags = new Set(["evolve", "check", "json", "help", "reciprocate", "detail"]);
const repeatable = new Set(["event"]);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) { console.error(`unexpected argument: ${a}`); process.exit(2); }
  const k = a.slice(2);
  if (flags.has(k)) opt[k] = true;
  else if (i + 1 < argv.length) { const v = argv[++i]; if (repeatable.has(k)) (opt[k] = opt[k] || []).push(v); else opt[k] = v; }
  else { console.error(`missing value for --${k}`); process.exit(2); }
}
if (opt.help) {
  console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(2, 40).map(l => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}

const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };
function dur(str, what) {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(String(str).trim());
  if (!m) { console.error(`bad time for ${what}: ${str}`); process.exit(2); }
  return parseFloat(m[1]) * UNIT[m[2] || "s"];
}
const num = (k, d) => (opt[k] !== undefined ? parseFloat(opt[k]) : d);
const durOr = (k, d) => (opt[k] !== undefined ? dur(opt[k], "--" + k) : d);

const T     = durOr("time", 86400);
const seed0 = num("seed", 1);
const runs  = num("runs", 1);

// scripted events
const events = (opt.event || []).map(s => {
  const [t, action, relay, arg] = s.split(":");
  if (!t || !action) { console.error(`bad --event: ${s}`); process.exit(2); }
  if (!["down", "kill", "exodus", "move"].includes(action)) { console.error(`unknown event action: ${action}`); process.exit(2); }
  return { t: dur(t, "--event"), action, relay: relay && relay !== "*" ? parseInt(relay, 10) - 1 : null, arg: arg !== undefined ? parseFloat(arg) : undefined };
});

const cfg = { RELAY_COUNT: num("relays", 3), CLIENT_COUNT: num("clients", 50), CONTACT_AVG: num("contacts", 4) };
const params = {
  msgPerHour:    num("msg-per-hour", 6),
  replyChance:   num("reply", 60),
  patience:      num("patience", 3),
  patienceWait:  durOr("patience-wait", 10800) / 60,
  relayCapacity: num("capacity", 6),
  onlineMean:    durOr("online-mean", 7200) / 60,
  offlineMedian: durOr("offline-median", 3600) / 60,
  offlineSigma:  num("offline-sigma", 1.5),
  hopDelay:      durOr("hop", 1),
  moveRate:      num("move-rate", 0),
  outageRate:    num("outage-rate", 0),
  outageMean:    durOr("outage-mean", 1800) / 60,
  goneRate:      num("gone-rate", 0),
  giveUp:        durOr("give-up", 1200) / 60,
  introduce:     num("introduce", 0.2),
  arrivePct:     num("arrive", 10),
  arriveCross:   num("arrive-cross", 60),
  angryMins:     num("angry", 60),
  selfHost:      num("self-host", 0),
  angryTries:    num("angry-tries", 3),
  angryPause:    durOr("angry-pause", 21600) / 60,
  seenPoll:      num("seen-poll", 30),
  restorePending: durOr("restore-pending", 0) / 60,
  extraDrains:   opt["extra-drains"] ? String(opt["extra-drains"]).split(",").map(x => dur(x, "--extra-drains")) : [],
  reciprocate:   !!opt.reciprocate,
};
const logLevel = num("log-level", 1);

// ── one run ──
function runOnce(seed, logSink) {
  const hash = crypto.createHash("sha1");
  const wantLog = !!logSink || opt.check;
  const model = MeshModel.create({
    seed, cfg: Object.assign({}, cfg), params: Object.assign({}, params),
    hooks: wantLog ? {
      god: (text, cls, t, level) => { if (level <= logLevel) { hash.update(text + "\n"); if (logSink) logSink(text); } },
    } : {},
  });
  model.build(seed);
  if (opt.evolve) model.startEvolve();
  for (const e of events) {
    model.at(e.t, () => {
      const R = e.relay !== null ? model.relays[e.relay] : null;
      if (e.action !== "move" && !R) return;
      if (e.action === "down") model.relayDown(R, (e.arg !== undefined ? e.arg : 30) * 60);
      else if (e.action === "kill") model.relayGone(R);
      else if (e.action === "exodus") model.exodus(R, e.arg !== undefined ? e.arg : 300);
      else if (e.action === "move") {
        // evenly spaced pick over the online clients: deterministic, no extra RNG draws
        const online = model.clients.filter(c => c.online);
        const n = Math.min(e.arg !== undefined ? e.arg : 5, online.length);
        for (let i = 0; i < n; i++) model.manualMigrate(online[Math.floor(i * online.length / n)]);
      }
    });
  }
  model.advance(T);
  model.sweep();                     // expire anything past its TTL before counting
  const s = model.getStats();
  s.seed = seed;
  s.logHash = hash.digest("hex").slice(0, 12);
  return s;
}

// ── drive ──
const logStream = opt.log ? fs.createWriteStream(opt.log) : null;
const results = [];
let nondeterministic = 0;
for (let k = 0; k < runs; k++) {
  const seed = seed0 + k;
  const sink = logStream ? (t) => logStream.write((runs > 1 ? `[${seed}] ` : "") + t + "\n") : null;
  const s = runOnce(seed, sink);
  if (opt.check) {
    const again = runOnce(seed, null);
    s.deterministic = again.logHash === s.logHash;
    if (!s.deterministic) nondeterministic++;
  }
  results.push(s);
}
if (logStream) logStream.end();

// ── report ──
const f = (x, d = 1) => Number.isFinite(x) ? x.toFixed(d) : "—";
const D = x => Number.isFinite(x) ? fmtDur(x) : "—";
function fmtDur(s) {
  if (s < 90) return s.toFixed(0) + "s";
  if (s < 5400) return (s / 60).toFixed(0) + "m";
  if (s < 172800) return (s / 3600).toFixed(1) + "h";
  return (s / 86400).toFixed(1) + "d";
}

if (opt.json) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log(`MeshChat migration sim — ${fmtDur(T)} sim-time, ${runs} run(s), ${opt.evolve ? "evolve" : "static"}, ` +
    `relays=${cfg.RELAY_COUNT} clients=${cfg.CLIENT_COUNT} contacts=${cfg.CONTACT_AVG}`);
  console.log(`traffic ${params.msgPerHour}/client·h  online~${fmtDur(params.onlineMean * 60)}  offline median ${fmtDur(params.offlineMedian * 60)} σ${params.offlineSigma}  ` +
    `move ${params.moveRate}/client·d  outage ${params.outageRate}/relay·d  gone ${params.goneRate}/relay·d  give-up ${fmtDur(params.giveUp * 60)}` +
    (params.extraDrains.length ? `  extra-drains ${params.extraDrains.map(fmtDur).join(",")}` : "") + (params.reciprocate ? "  reciprocate" : "") +
    (events.length ? `  events ${events.length}` : ""));
  const cols = [
    ["seed", r => r.seed], ["clients", r => r.clients], ["sent", r => r.msgSent], ["deliv%", r => f(r.deliveryPct, 2)],
    ["lost", r => r.msgLost], ["pend", r => r.msgPending], ["p50", r => D(r.latP50)], ["p95", r => D(r.latP95)],
    ["migr", r => r.migrations], ["conv", r => r.convDone], ["open", r => r.convOpen], ["convP50", r => D(r.convP50)],
    ["convP90", r => D(r.convP90)], ["stale", r => r.stalePairs], ["stale7d", r => r.stale7d],
  ];
  if (opt.check) cols.push(["determ", r => r.deterministic ? "yes" : "NO"]);
  const rows = results.map(r => cols.map(([, fn]) => String(fn(r))));
  const widths = cols.map(([h], i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = cells => cells.map((c, i) => c.padStart(widths[i])).join("  ");
  console.log(line(cols.map(([h]) => h)));
  const show = rows.length > 25 ? rows.slice(0, 10).concat([["…"]]).concat(rows.slice(-5)) : rows;
  for (const r of show) console.log(r.length === 1 ? "  …" : line(r));
  if (results.length > 1) {
    const mean = fn => results.reduce((a, r) => a + fn(r), 0) / results.length;
    console.log(`mean: deliv ${f(mean(r => r.deliveryPct), 2)}%  lost ${f(mean(r => r.msgLost))}  migrations ${f(mean(r => r.migrations))}  ` +
      `converged ${f(mean(r => r.convDone))}/${f(mean(r => r.convDone + r.convOpen + r.convSuperseded))}  stale at end ${f(mean(r => r.stalePairs))} (>7d: ${f(mean(r => r.stale7d))})`);
  }
  if (opt.detail || results.length === 1) {
    const r = results[0];
    console.log(`\ndetail (seed ${r.seed}):`);
    console.log(`  messages   sent ${r.msgSent}  delivered ${r.msgDelivered}  lost ${r.msgLost}  pending ${r.msgPending}  in flight ${r.msgInflight}`);
    console.log(`  lost by    ${Object.entries(r.lostBy).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}`);
    console.log(`  lost cause ${Object.entries(r.lostRoot).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}`);
    console.log(`  chat       ${r.replies} replies, ${r.patienceStops} times a sender paused after ${params.patience} unanswered (reply ${params.replyChance}%, wait ~${fmtDur(params.patienceWait * 60)})`);
    console.log(`  latency    mean ${D(r.latMean)}  p50 ${D(r.latP50)}  p95 ${D(r.latP95)}`);
    console.log(`  relay load mean ${(r.loadMean * 100).toFixed(0)}%  max ${(r.loadMax * 100).toFixed(0)}% at end  (capacity ${params.relayCapacity} pkts/min)`);
    console.log(`  fallback   ${r.fallbackSent} sends took the sender's own relay (contact's relay unreachable)`);
    const m = r.misplaced;
    console.log(`  misplaced  at old relay: ${m.old.buffered} buffered, ${m.old.delivered} collected, ${m.old.lost} lost   |   elsewhere: ${m.other.buffered} buffered, ${m.other.delivered} delivered, ${m.other.lost} lost`);
    if (opt.evolve) console.log(`  angry      ${r.angryMoves} angry moves, ${r.angryGaveUp} clients gave up (tries ${params.angryTries}, pause ${fmtDur(params.angryPause * 60)})`);
    { const q = r.restore, d = q.dropped; console.log(`  restore    seen ${q.seen}  req ${q.req}  healed ${q.healed}  refreshed ${q.refreshed}  | no token ${q.noToken}  no backup ${q.noBackup}  cooldown ${q.cooldown}  dropped(req/ack/push) ${d.req}/${d.ack}/${d.push}  pushes ${q.push}→${q.fulfilled} ok  stuck pending ${r.restorePending}  backups ${q.backups}`); }
    console.log(`  migrations ${r.migrations}  converged ${r.convDone}  superseded ${r.convSuperseded}  still open ${r.convOpen} (${r.convOpenObservers} observers)`);
    console.log(`  learned via (stale belief corrected)  migrate ${r.learnedVia.migrate}  msg ${r.learnedVia.msg}  ack ${r.learnedVia.ack}  restore ${r.learnedVia.restore}`);
    console.log(`  drains     ${r.drains} done, ${r.drainFailed} failed (old relay down), ${r.drainSkipped} skipped (client offline)${r.reciprocated ? `  reciprocated ${r.reciprocated}` : ""}`);
    console.log(`  stale pairs at end ${r.stalePairs}/${r.pairs}  (older than 7 d: ${r.stale7d})   relays up ${r.relaysUp}/${r.relays}  outages ${r.outages}  gone ${r.relaysGone}`);
  }
  if (opt.check) console.log(nondeterministic ? `DETERMINISM FAILED in ${nondeterministic} run(s)` : "determinism: all runs reproduced exactly");
  if (opt.log) console.log(`log written to ${opt.log}`);
}
// exitCode (not process.exit) so large piped output is flushed before we leave
process.exitCode = nondeterministic ? 1 : 0;
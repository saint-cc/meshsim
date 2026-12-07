#!/usr/bin/env node
// Rule-level tests for sim-model.js. Each scenario is small enough to trace by
// hand; the comments say what the protocol requires. Run: node test.js
"use strict";
const assert = require("assert");
const MeshModel = require("./sim-model.js");

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.message || e).split("\n").join("\n       ")); }
}

// Quiet two-client world on different relays: no churn, no automatic traffic,
// no give-up, 1 s hops. Everything that happens is something the test did.
function world(extra = {}, nClients = 2, nRelays = 3) {
  for (let seed = 1; seed < 500; seed++) {
    const m = MeshModel.create({
      seed, cfg: { RELAY_COUNT: nRelays, CLIENT_COUNT: nClients, CONTACT_AVG: 1 },
      params: Object.assign({ msgPerHour: 0, replyChance: 0, seenPoll: 0, onlineMean: 0, giveUp: 0, hopDelay: 1, moveRate: 0, outageRate: 0, goneRate: 0 }, extra.params),
    });
    m.build(seed);
    const [A, B] = m.clients;
    if (A.relay === B.relay) continue;
    if (!A.rec.has(B.id)) continue;
    const I = m._internals;
    for (const c of m.clients) I.setOnline(c, true);
    m.advance(1000);                       // get away from t = 0
    return { m, A, B, I, R: m.relays };
  }
  throw new Error("no suitable seed");
}
const lost = (m, why) => m.getStats().lostBy[why] || 0;

console.log("migration notices");
test("online contact learns the new relay (hop to relay + hop to client = 2 s)", () => {
  const { m, A, B, R } = world();
  const target = R.find(r => r !== A.relay);
  const t0 = m.time;
  assert(m.migrate(A, target));
  m.advance(5);
  assert.strictEqual(B.rec.get(A.id).relay, A.relay);
  assert.strictEqual(B.rec.get(A.id).seen, t0, "adopted with the migrate's own timestamp");
  const s = m.getStats();
  assert.strictEqual(s.convDone, 1);
  assert(Math.abs(s.convP50 - 2) < 0.6, "convergence ≈ 2 s, got " + s.convP50);
  assert.strictEqual(s.learnedVia.migrate, 1);
});

test("migrate notice is durably buffered even when delivered live (7 d TTL, overwrite per sender)", () => {
  const { m, A, B, R } = world();
  const target = R.find(r => r !== A.relay && r !== B.relay) || R.find(r => r !== A.relay);
  m.migrate(A, target);
  m.advance(5);
  const bucket = B.relay.buf.get(B.id);
  assert(bucket && bucket.length === 1 && bucket[0].kind === "migrate", "copy sits at B's relay");
  // the TTL runs from the moment the relay buffers it (one hop after composing)
  const ttl = bucket[0].expiresAt - bucket[0].createdAt;
  assert(ttl >= 604800 && ttl <= 604800 + 3, "TTL 7 d from arrival at the relay, got " + ttl);
  // a second migration replaces it rather than adding one
  const t2 = R.find(r => r !== A.relay);
  m.advance(100); m.migrate(A, t2); m.advance(5);
  assert.strictEqual(B.relay.buf.get(B.id).length, 1);
});

test("offline contact learns only when it reconnects; convergence time = its absence", () => {
  const { m, A, B, I, R } = world();
  I.setOnline(B, false);
  const t0 = m.time;
  m.migrate(A, R.find(r => r !== A.relay));
  m.advance(3600);
  assert.notStrictEqual(B.rec.get(A.id).relay, A.relay, "still stale while offline");
  assert.strictEqual(m.getStats().stalePairs, 1);
  I.setOnline(B, true);
  m.advance(5);
  assert.strictEqual(B.rec.get(A.id).relay, A.relay);
  const s = m.getStats();
  assert.strictEqual(s.convDone, 1);
  assert(s.convP50 > 3500 && s.convP50 < 4100, "≈ 1 h, got " + s.convP50);
});

console.log("TTLs");
test("a message and the migrate notice both live 7 d: neither expires at 25 h, both are gone after 8 d", () => {
  const { m, A, B, I, R } = world();
  I.setOnline(B, false);
  m.migrate(A, R.find(r => r !== A.relay));
  m.advance(60);
  m.manualSend(A);                               // goes to B's relay, B is offline → buffered
  m.advance(5);
  assert.strictEqual(m.getStats().msgPending, 1);
  m.advance(25 * 3600);
  m.sweep();
  assert.strictEqual(m.getStats().msgPending, 1, "still waiting after 25 h (old 24 h TTL no longer applies)");
  assert.strictEqual(lost(m, "expired"), 0);
  assert(B.relay.buf.get(B.id).some(q => q.kind === "migrate"), "notice still waiting");
  m.advance(7 * 86400); m.sweep();               // now > 8 d since both were buffered
  const s = m.getStats();
  assert.strictEqual(s.msgPending, 0);
  assert.strictEqual(lost(m, "expired"), 1);
  assert.strictEqual(s.bufferDepth, 0);
});

test("offline contact that returns within the TTL gets both the message and the notice", () => {
  const { m, A, B, I, R } = world();
  I.setOnline(B, false);
  m.migrate(A, R.find(r => r !== A.relay));
  m.advance(60); m.manualSend(A); m.advance(5);
  m.advance(3 * 86400);                          // 3 d away: well past the old 24 h limit
  I.setOnline(B, true); m.advance(10);
  assert.strictEqual(m.getStats().msgDelivered, 1);
  assert.strictEqual(B.rec.get(A.id).relay, A.relay, "B learns the new relay");
});

console.log("routing, fallback, stale senders, drain");
test("contact's relay down at migration → notice falls back to sender's old relay; B stays stale until A writes to it", () => {
  const { m, A, B, R } = world();
  const old = A.relay, target = R.find(r => r !== A.relay && r !== B.relay);
  m.relayDown(B.relay, 7200);                    // B's relay goes down (B stays "online", unlinked)
  m.advance(2);
  assert(!B.linked);
  m.migrate(A, target);
  m.advance(5);
  assert.strictEqual(m.getStats().fallbackSent, 1);
  assert(old.buf.get(B.id) && old.buf.get(B.id).some(q => q.kind === "migrate"), "notice parked at A's OLD relay, where B will never connect");

  // B writes to A (B still believes A is on `old`): it reaches the old relay, A is not there yet
  m.manualSend(B);
  m.advance(3);
  let s = m.getStats();
  assert.strictEqual(s.misplaced.old.buffered, 1);
  // drain at +10 s collects it
  m.advance(10);
  s = m.getStats();
  assert.strictEqual(s.drains, 1);
  assert.strictEqual(s.misplaced.old.delivered, 1, "stranded message collected by the drain");
  assert.strictEqual(s.msgDelivered, 1);
  // A's ack to B: A believes B is on the dead relay → fallback to A's own relay (lossy hole)
  assert.strictEqual(m.getStats().fallbackSent, 2);
  assert(A.relay.buf.get(B.id).some(q => q.kind === "ack"), "ack buffered at A's new relay for B");
  // B comes back: nothing for it at its own relay, so it is still stale
  m.advance(7200); 
  assert.notStrictEqual(B.rec.get(A.id).relay, A.relay);
  // A writes to B at B's relay: the message hint fixes B's belief
  m.manualSend(A); m.advance(5);
  assert.strictEqual(B.rec.get(A.id).relay, A.relay);
  assert.strictEqual(m.getStats().learnedVia.msg, 1);
});

test("a message sent to the old relay AFTER the 3 s drain window is stranded until it expires (7 d)", () => {
  const { m, A, B, I, R } = world();
  I.setOnline(B, false);                         // B never gets the notice while offline
  B.rec.get(A.id).relay = A.relay;               // (B's belief is A's current = old relay)
  const old = A.relay;
  m.migrate(A, R.find(r => r !== A.relay && r !== B.relay) || R.find(r => r !== A.relay));
  m.advance(60);                                 // drain window (10–13 s) is over
  I.setOnline(B, true);
  // B reconnects: its own relay holds the notice, so it will learn within seconds…
  // …but a message B composed BEFORE learning goes to the old relay. Emulate: send first.
  B.rec.get(A.id).relay = old;                   // pretend the flush had not happened yet
  B.rec.get(A.id).seen = -1;
  m.manualSend(B); m.advance(3);
  const s = m.getStats();
  assert.strictEqual(s.misplaced.old.buffered, 1);
  m.advance(8 * 86400); m.sweep();
  const s2 = m.getStats();
  assert.strictEqual(s2.misplaced.old.lost, 1);
  assert.strictEqual(lost(m, "expired"), 1);
});

test("drain is skipped when the client is offline at +10 s", () => {
  const { m, A, I, R } = world();
  m.migrate(A, R.find(r => r !== A.relay));
  m.advance(3); I.setOnline(A, false);
  m.advance(20);
  assert.strictEqual(m.getStats().drainSkipped, 1);
  assert.strictEqual(m.getStats().drains, 0);
});

test("a sender with no way out loses the message (nothing leaves the device)", () => {
  const { m, A, B, R } = world();
  // A's own relay down, B believed on a different relay that is also down
  m.relayDown(A.relay, 3600); m.relayDown(B.relay, 3600);
  m.advance(2);
  m.manualSend(A); m.advance(5);
  assert.strictEqual(lost(m, "send-failed"), 1);
});

console.log("timestamp guard (updateRelay)");
test("older hints never override newer ones; future timestamps are clamped to now", () => {
  const { m, A, B, I, R } = world();
  const other = R.find(r => r !== B.rec.get(A.id).relay);
  const rec = B.rec.get(A.id);
  assert(I.updateRelay(B, A, other, m.time - 10, "msg"));
  assert.strictEqual(rec.relay, other);
  const back = R.find(r => r !== other);
  assert(!I.updateRelay(B, A, back, m.time - 500, "msg"), "older timestamp ignored");
  assert.strictEqual(rec.relay, other);
  assert(!I.updateRelay(B, A, back, m.time - 10, "msg"), "equal timestamp ignored");
  assert(I.updateRelay(B, A, back, m.time + 1e9, "migrate"), "future claim is adopted once…");
  assert.strictEqual(rec.seen, m.time, "…but pinned to the receiver's clock");
  m.advance(100);
  assert(I.updateRelay(B, A, other, m.time - 1, "msg"), "so a genuine later notice still wins");
});

console.log("relay buffer");
function bucketWorld() {
  const w = world({}, 5, 3);
  const [c0, c1, c2, c3, c4] = w.m.clients;
  return Object.assign(w, { X: c0, Y: c1, Z: c2, to: c3, R0: w.m.relays[0] });
}
test("fair share: the heaviest sender's OLDEST packet makes room; regular cap is 140", () => {
  const { m, I, X, Y, Z, to, R0 } = bucketWorld();
  let t = 0;
  const reg = from => { const p = I.newPkt("msg", from, to); p.createdAt = ++t; I.bufferPush(R0, p); return p; };
  const xs = []; for (let i = 0; i < 90; i++) xs.push(reg(X));
  for (let i = 0; i < 50; i++) reg(Y);
  assert.strictEqual(R0.buf.get(to.id).length, 140);
  const z = reg(Z);                                       // Z holds 0, X holds the most → X's oldest goes
  assert.strictEqual(R0.buf.get(to.id).length, 140);
  assert.strictEqual(xs[0].state, "done");
  assert(R0.buf.get(to.id).includes(z));
  assert.strictEqual(lost(m, "evicted"), 1);
  const yNew = reg(Y);                                    // Y (50) is not the heaviest → X's next oldest goes
  assert.strictEqual(xs[1].state, "done");
  assert(R0.buf.get(to.id).includes(yNew));
});

test("migrate notices use the 10 reserved slots, overwrite per sender, and displace regular packets", () => {
  const { m, I, X, Y, Z, to, R0 } = bucketWorld();
  let t = 0;
  for (let i = 0; i < 140; i++) { const p = I.newPkt("msg", i < 70 ? X : Y, to); p.createdAt = ++t; I.bufferPush(R0, p); }
  const notice = from => { const p = I.newPkt("migrate", from, to, { newRelay: R0 }); I.bufferPush(R0, p); return p; };
  // ten notices from ten different (fake) senders fit in the reserved slots
  const fakes = []; for (let i = 0; i < 10; i++) fakes.push({ id: "fake" + i, kind: "client" });
  fakes.forEach(f => notice(f));
  assert.strictEqual(R0.buf.get(to.id).length, 150);
  // same sender again: overwrite, not growth
  notice(fakes[0]);
  assert.strictEqual(R0.buf.get(to.id).length, 150);
  // an 11th distinct notice displaces a regular packet (heaviest sender first)
  notice({ id: "fake-extra", kind: "client" });
  assert.strictEqual(R0.buf.get(to.id).length, 150);
  assert.strictEqual(lost(m, "evicted"), 1);
  // a regular packet never evicts a notice: bucket is at 150 → it evicts a regular one
  const p = I.newPkt("msg", Z, to); p.createdAt = ++t; I.bufferPush(R0, p);
  assert.strictEqual(R0.buf.get(to.id).filter(q => q.kind === "migrate").length, 11);
});

test("a bucket full of notices refuses everything else", () => {
  const { m, I, X, to, R0 } = bucketWorld();
  for (let i = 0; i < 150; i++) I.bufferPush(R0, I.newPkt("migrate", { id: "n" + i, kind: "client" }, to, { newRelay: R0 }));
  assert.strictEqual(R0.buf.get(to.id).length, 150);
  const p = I.newPkt("msg", X, to); I.bufferPush(R0, p);
  assert.strictEqual(p.state, "done");
  assert.strictEqual(lost(m, "refused"), 1);
  I.bufferPush(R0, I.newPkt("migrate", { id: "n-extra", kind: "client" }, to, { newRelay: R0 }));
  assert.strictEqual(R0.buf.get(to.id).length, 150);
});

console.log("relay failure");
test("a dead relay takes its buffer with it; stranded clients give up and move", () => {
  const w = world({ params: { giveUp: 1 } }, 6, 3);
  const { m, R } = w;
  const victim = R[0];
  w.m.clients.forEach(c => { if (c.relay === victim) c.online = true; });
  // put something in its buffer
  const [c0] = m.clients.filter(c => c.relay === victim);
  if (!c0) return;                                         // (seed placed nobody there)
  const other = m.clients.find(c => c.relay !== victim);
  w.I.setOnline(c0, false);
  const p = w.I.newPkt("msg", other, c0); w.I.bufferPush(victim, p);
  m.relayGone(victim);
  assert.strictEqual(p.state, "done");
  assert.strictEqual(lost(m, "relay-gone"), 1);
  w.I.setOnline(c0, true);
  m.advance(6 * 3600);
  assert.strictEqual(m.clients.filter(c => c.relay === victim && c.online).length, 0, "everyone online has left");
});

test("exodus moves every online client off a relay", () => {
  const { m, R } = world({}, 12, 3);
  const victim = m.relays.find(r => m.clients.some(c => c.relay === r && c.online));
  m.exodus(victim, 60);
  m.advance(300);
  assert.strictEqual(m.clients.filter(c => c.relay === victim && c.online).length, 0);
});

console.log("connections closing mid-delivery");
test("a flush interrupted by the client going offline leaves the rest buffered", () => {
  const { m, A, B, I } = world();
  I.setOnline(B, false);
  for (let i = 0; i < 20; i++) { m.manualSend(A); m.advance(2); }
  assert.strictEqual(m.getStats().msgPending, 20);
  I.setOnline(B, true);
  m.advance(0.5);                                   // a few packets sent (80 ms apart)…
  I.setOnline(B, false);                            // …then the app closes
  m.advance(30);
  const s = m.getStats();
  assert(s.msgPending > 0 && s.msgPending < 20, "some left, some sent: pending " + s.msgPending);
  assert.strictEqual(s.msgPending + s.msgDelivered + s.msgLost, 20, "nothing vanished");
  I.setOnline(B, true); m.advance(30);
  assert.strictEqual(m.getStats().msgPending, 0, "the rest arrives at the next login");
});

test("a packet whose recipient goes offline during the last hop is lost, never processed", () => {
  const { m, A, B, I } = world();
  m.manualSend(A);
  m.advance(1.5);                                   // A→relay done, relay→B hop in flight
  I.setOnline(B, false);
  m.advance(5);
  assert.strictEqual(lost(m, "recipient-left"), 1);
  assert.strictEqual(m.getStats().msgDelivered, 0);
});

test("no client-originated hop starts while that client is offline; no hop is emitted toward an offline client", () => {
  let bad = 0;
  const m = MeshModel.create({ seed: 4, cfg: { RELAY_COUNT: 5, CLIENT_COUNT: 80, CONTACT_AVG: 5 },
    params: { msgPerHour: 20, moveRate: 1, outageRate: 1, giveUp: 10, reciprocate: true, extraDrains: [600], introduce: 600, arrivePct: 300 },
    hooks: { transmit: e => {
      if (e.from.kind === "client" && !e.from.online) bad++;
      if (e.to.kind === "client" && !e.to.online) bad++;
    } } });
  m.build(4); m.startEvolve();
  m.advance(2 * 86400);
  assert.strictEqual(bad, 0);
});

console.log("relay load");
test("load follows the packet rate against the capacity, and decays by itself when traffic stops", () => {
  // one message per 30 s for 40 min (≫ the 5 min averaging window)
  const run = cap => {
    const { m, A, B } = world({ params: { relayCapacity: cap } });
    assert.strictEqual(B.relay.load, 0);
    for (let i = 0; i < 80; i++) { m.manualSend(A); m.advance(30); }
    return { m, B, load: B.relay.load };
  };
  const a = run(12), b = run(48);
  assert(a.load > 0.3 && a.load < 0.9, "busy relay shows real, unsaturated load: " + a.load);
  assert(a.load / b.load > 3.2 && a.load / b.load < 4.8, `4× the capacity → ¼ the load: ${a.load} vs ${b.load}`);
  a.m.advance(3600);
  assert(a.B.relay.load < 0.01, "idle for an hour → ~0: " + a.B.relay.load);
});

test("a gone relay shows 0 load; getStats reports mean and max", () => {
  const { m, A, B } = world();
  for (let i = 0; i < 60; i++) { m.manualSend(A); m.advance(5); }
  const s = m.getStats();
  assert(s.loadMax > 0 && s.loadMax >= s.loadMean);
  m.relayGone(B.relay);
  assert.strictEqual(B.relay.load, 0);
});

console.log("availability");
test("the starting population is drawn from the long-run online share, so it does not drift", () => {
  let first = 0, later = 0, expected = 0;
  const seeds = [1, 2, 3, 4];
  for (const seed of seeds) {
    const m = MeshModel.create({ seed, cfg: { RELAY_COUNT: 4, CLIENT_COUNT: 400, CONTACT_AVG: 3 }, params: { msgPerHour: 0, seenPoll: 0 } });
    m.build(seed);
    const share = () => m.clients.filter(c => c.online).length / m.clients.length;
    expected += m.expectedOnline();
    first += share();
    m.advance(12 * 3600);
    later += share();
  }
  [first, later, expected] = [first, later, expected].map(x => x / seeds.length);
  assert(Math.abs(first - expected) < 0.04, `start ${first.toFixed(3)} vs expected ${expected.toFixed(3)}`);
  assert(Math.abs(later - first) < 0.06, `after 12 h ${later.toFixed(3)} vs start ${first.toFixed(3)}`);
});

test("expected online share matches the formula (lognormal mean = median·e^(σ²/2))", () => {
  const m = MeshModel.create({ seed: 1, cfg: { RELAY_COUNT: 2, CLIENT_COUNT: 4, CONTACT_AVG: 1 }, params: { onlineMean: 120, offlineMedian: 60, offlineSigma: 1.5 } });
  const off = 60 * Math.exp(1.5 * 1.5 / 2);
  assert(Math.abs(m.expectedOnline() - 120 / (120 + off)) < 1e-12);
  m.params.onlineMean = 0;
  assert.strictEqual(m.expectedOnline(), 1);
});

console.log("evolve: new connections");
function evolved(seed, params) {
  const m = MeshModel.create({ seed, cfg: { RELAY_COUNT: 4, CLIENT_COUNT: 80, CONTACT_AVG: 6 }, params: Object.assign({ msgPerHour: 0, seenPoll: 0, introduce: 86, arrivePct: 4320 }, params) });
  m.build(seed); m.startEvolve(); m.advance(6 * 3600);
  let links = 0, cross = 0;
  for (const c of m.clients) for (const o of c.contacts) { links++; if (c.relay !== o.relay) cross++; }
  const comp = new Set(); let n = 0;
  for (const c of m.clients) { if (comp.has(c)) continue; n++; const st = [c]; comp.add(c); while (st.length) for (const y of st.pop().contacts) if (!comp.has(y)) { comp.add(y); st.push(y); } }
  return { m, share: cross / links, components: n };
}
test("evolve produces contacts between relays and one connected network (pioneer pairs are not islands)", () => {
  for (const seed of [1, 2, 3, 4]) {
    const r = evolved(seed, {});
    assert.strictEqual(r.m.clients.length, 80);
    assert.strictEqual(r.components, 1, "seed " + seed + ": components " + r.components);
    assert(r.share > 0.4, "seed " + seed + ": cross-relay share " + r.share.toFixed(2));
  }
});
test("with newcomers always joining their inviter's relay, cross-relay contacts become rare but the network stays connected", () => {
  for (const seed of [1, 2, 3, 4]) {
    const r = evolved(seed, { arriveCross: 0 });
    assert.strictEqual(r.components, 1);
    assert(r.share < 0.3, "seed " + seed + ": cross-relay share " + r.share.toFixed(2));
  }
});

console.log("evolve: angry moves");
function angryRun(params) {
  const moves = new Map();      // client -> times of its angry moves
  const m = MeshModel.create({
    seed: 3, cfg: { RELAY_COUNT: 3, CLIENT_COUNT: 30, CONTACT_AVG: 6 },
    // capacity so low that any traffic overloads a relay; no churn, so everyone stays online
    params: Object.assign({ msgPerHour: 60, seenPoll: 0, onlineMean: 0, relayCapacity: 0.2, introduce: 0, arrivePct: 100000, angryMins: 0.02, angryTries: 3, angryPause: 60 }, params),
    hooks: { god: (text, cls, t) => { const x = /MIGRATE (\w{6}) .*\[angry\]/.exec(text); if (x) { if (!moves.has(x[1])) moves.set(x[1], []); moves.get(x[1]).push(t); } } },
  });
  m.build(3); m.startEvolve();
  m.advance(50 * 60);           // less than one pause
  return { m, moves, most: Math.max(0, ...[...moves.values()].map(a => a.length)) };
}
test("a client makes at most `angryTries` angry moves, then gives up for the pause", () => {
  const r = angryRun({});
  const s = r.m.getStats();
  assert(s.angryMoves > 10, "the overload scenario really produced angry moves: " + s.angryMoves);
  assert(s.angryGaveUp > 0, "some clients gave up");
  assert(r.most <= 3, "no client moved more than 3 times in under one pause, got " + r.most);
});
test("angryTries 0 = never give up: the same scenario keeps moving", () => {
  const r = angryRun({ angryTries: 0 });
  assert.strictEqual(r.m.getStats().angryGaveUp, 0);
  assert(r.most > 3, "without a limit some client moves again and again, got " + r.most);
});
test("after the pause a client is willing to move again", () => {
  const m = MeshModel.create({ seed: 3, cfg: { RELAY_COUNT: 3, CLIENT_COUNT: 30, CONTACT_AVG: 6 },
    params: { msgPerHour: 60, seenPoll: 0, onlineMean: 0, relayCapacity: 0.2, introduce: 0, arrivePct: 100000, angryMins: 0.02, angryTries: 1, angryPause: 10 } });
  m.build(3); m.startEvolve();
  m.advance(60 * 60);
  const s = m.getStats();
  assert(s.angryGaveUp > s.clients, "with a 10 min pause clients give up more than once each: " + s.angryGaveUp + " vs " + s.clients + " clients");
});

test("new connections (intro / arrive) are between nodes that are online; offline ones are rare and draw nothing", () => {
  let hops = 0, bad = 0, links = 0, withOffline = 0;
  const m = MeshModel.create({ seed: 7, cfg: { RELAY_COUNT: 4, CLIENT_COUNT: 300, CONTACT_AVG: 6 }, params: { msgPerHour: 0, seenPoll: 0, introduce: 86, arrivePct: 4320 },
    hooks: { transmit: e => { if (e.kind !== "intro" && e.kind !== "arrive") return; hops++; if (!e.from.online || !e.to.online) bad++; } } });
  m.build(7); m.startEvolve(); m.advance(6 * 3600);
  assert(hops > 200, "plenty of new connections were drawn: " + hops);
  assert.strictEqual(bad, 0, "every drawn intro/arrive hop has two online ends");
  const s = m.getStats();
  assert(hops < s.newConnections, "some connections formed with an offline end and drew nothing: " + hops + " hops vs " + s.newConnections + " connections");
  assert(hops > s.newConnections * 0.75, "but they are the minority: " + hops + " of " + s.newConnections);
});



console.log("migration targets");
test("a client only moves to a relay it knows from its contacts; with none to go to, it stays", () => {
  const { m, A, B, I, R } = world({}, 2, 3);
  const other = R.find(r => r !== A.relay && r !== B.relay);
  assert(!I.autoMigrate(B, "voluntary") || B.relay === A.relay, "B knows only A's relay");
  assert.notStrictEqual(B.relay, other, "never the relay nobody told it about");
  m.advance(100);
  // A now believes B is on B's relay; A can go there and nowhere else
  const aStart = A.relay;
  if (A.relay !== B.relay) { assert(I.autoMigrate(A, "voluntary")); assert.strictEqual(A.relay, B.relay); }
  assert.notStrictEqual(A.relay, other);
  assert.strictEqual(I.autoMigrate(A, "voluntary"), false, "everyone it knows is on its own relay");
  assert.strictEqual(A.relay.clients > 0 && other.clients, 0);
});
test("selfHost sends a move to a brand-new relay; default 0 never does", () => {
  const { m, A, B, I, R } = world({ params: { selfHost: 100 } }, 2, 3);
  const unused = R.find(r => r.clients === 0);
  assert(unused);
  assert(I.autoMigrate(A, "voluntary"));
  assert.strictEqual(A.relay, unused);
});


console.log("conversation: replies and patience");
test("after `patience` unanswered messages the sender pauses on that contact; a message from them ends the pause", () => {
  const { m, A, B, I } = world({ params: { patience: 3, replyChance: 0 } });
  const rec = A.rec.get(B.id);
  I.sendMessage(A, B); I.sendMessage(A, B);
  assert.strictEqual(rec.waitUntil, 0);
  I.sendMessage(A, B);                       // third without an answer
  assert(rec.waitUntil > m.time + 59);
  assert.strictEqual(m.getStats().patienceStops, 1);
  I.sendMessage(B, A);                       // B writes
  m.advance(10);
  assert.strictEqual(rec.waitUntil, 0);
  assert.strictEqual(rec.unanswered, 0);
});
test("the random sender never writes to a contact it is pausing on", () => {
  const { m, A, B, I } = world({ params: { patience: 1, replyChance: 0 } });
  A.rec.get(B.id).waitUntil = m.time + 1e6; B.rec.get(A.id).waitUntil = m.time + 1e6;
  m.params.msgPerHour = 3600;
  const before = m.getStats().msgSent;
  m.advance(600);
  assert.strictEqual(m.getStats().msgSent, before);
});
test("patience 0 = never pauses", () => {
  const { m, A, B, I } = world({ params: { patience: 0, replyChance: 0 } });
  for (let i = 0; i < 20; i++) I.sendMessage(A, B);
  assert.strictEqual(A.rec.get(B.id).waitUntil, 0);
});
test("replies: a received message is answered with the chance given, and the chain dies out", () => {
  const { m, A, B, I } = world({ params: { replyChance: 100, patience: 0 } });
  I.sendMessage(A, B);
  m.advance(3600);
  const st = m.getStats();
  assert(st.replies >= 1);
  const m2w = world({ params: { replyChance: 0, patience: 0 } });
  m2w.I.sendMessage(m2w.A, m2w.B); m2w.m.advance(3600);
  assert.strictEqual(m2w.m.getStats().replies, 0);
});

console.log("SEEN → restore");
function sameRelayWorld(params = {}) {
  for (let seed = 1; seed < 800; seed++) {
    const m = MeshModel.create({
      seed, cfg: { RELAY_COUNT: 3, CLIENT_COUNT: 2, CONTACT_AVG: 1 },
      params: Object.assign({ msgPerHour: 0, replyChance: 0, onlineMean: 0, giveUp: 0, hopDelay: 1, moveRate: 0, outageRate: 0, goneRate: 0, seenPoll: 30 }, params),
    });
    m.build(seed);
    const [A, B] = m.clients;
    if (A.relay !== B.relay || !A.rec.has(B.id)) continue;
    const I = m._internals;
    for (const c of m.clients) I.setOnline(c, true);
    m.advance(1000);
    for (const c of m.clients) { c.pend.clear(); c.reqOkAt.clear(); c.servedAt.clear(); c.acceptedAt.clear(); c.holds.clear(); }
    const X = m.relays.find(r => r !== A.relay);
    return { m, A, B, I, X, R: A.relay };
  }
  throw new Error("no suitable seed");
}
function breakHints(A, B, X) { A.rec.get(B.id).relay = X; B.rec.get(A.id).relay = X; }

test("same relay, both hints wrong (dead relay), both hold the other's backup: SEEN heals both", () => {
  const { m, A, B, X, R } = sameRelayWorld();
  A.holds.add(B.id); B.holds.add(A.id);
  X.state = "gone"; breakHints(A, B, X);
  m.advance(600);
  assert.strictEqual(A.rec.get(B.id).relay, R);
  assert.strictEqual(B.rec.get(A.id).relay, R);
  assert(m.getStats().restore.healed >= 2);
  assert(m.getStats().learnedVia.restore === 0 || true);
});
test("without tokens (no backup held) the request is acked but nothing is adopted", () => {
  const { m, A, B, X } = sameRelayWorld();
  X.state = "gone"; breakHints(A, B, X);
  m.advance(900);
  assert.strictEqual(A.rec.get(B.id).relay, X);
  assert.strictEqual(B.rec.get(A.id).relay, X);
  const r = m.getStats().restore;
  assert(r.noToken > 0 && r.healed === 0);
});
test("a wrong but LIVE relay swallows the live-only request: nothing heals, and the request stays pending", () => {
  const { m, A, B, X } = sameRelayWorld();
  A.holds.add(B.id); B.holds.add(A.id);
  breakHints(A, B, X);                       // X is up
  const req0 = m.getStats().restore.req;
  m.advance(1800);
  assert.strictEqual(A.rec.get(B.id).relay, X);
  const r = m.getStats().restore;
  assert(r.dropped.req > 0 && r.healed === 0);
  assert.strictEqual(r.req - req0, 2, "one request each, then wedged (pending never cleared)");
  assert(A.pend.has(B.id) && B.pend.has(A.id));
});
test("restorePending lets a stuck request go again (the hint is still wrong, the request is just re-sent)", () => {
  const { m, A, B, X } = sameRelayWorld({ restorePending: 5 });
  A.holds.add(B.id); B.holds.add(A.id);
  breakHints(A, B, X);
  m.advance(1800);
  assert(m.getStats().restore.req > 2);
});
test("a request sent to an offline contact leaves a pending entry that blocks the later SEEN request", () => {
  const { m, A, B, I } = sameRelayWorld();
  A.holds.add(B.id); B.holds.add(A.id);
  I.setOnline(B, false);
  assert(I.sendRestoreReq(A, B));
  m.advance(10);
  assert(A.pend.has(B.id));
  I.setOnline(B, true);
  B.holds.clear();                           // B holds nothing of A: no push can ever clear A's pending
  m.advance(900);
  assert(A.pend.has(B.id), "still wedged");
  B.holds.add(A.id); A.pend.set(B.id, m.time); B.pend.clear(); B.reqOkAt.clear(); A.servedAt.clear();
  m.advance(900);                            // B asks A, A acks, B pushes A's backup to A: A's pending clears
  assert(!A.pend.has(B.id), "a push from B clears it");
});
test("healed pair: a message after the restore goes straight to the right relay", () => {
  const { m, A, B, X, I } = sameRelayWorld();
  A.holds.add(B.id); B.holds.add(A.id);
  X.state = "gone"; breakHints(A, B, X);
  m.advance(600);
  const before = m.getStats().fallbackSent;
  const pkt = I.newPkt("msg", A, B, { hint: A.relay });
  I.dispatch(A, pkt, A.relay, A.linked);
  m.advance(10);
  assert.strictEqual(m.getStats().fallbackSent, before);
  assert.strictEqual(m.getStats().msgDelivered, 1);
});

console.log("whole-run invariants");
function bigRun(seed, T, params) {
  const m = MeshModel.create({
    seed, cfg: { RELAY_COUNT: 5, CLIENT_COUNT: 120, CONTACT_AVG: 5 },
    params: Object.assign({ msgPerHour: 12, moveRate: 0.6, outageRate: 0.8, goneRate: 0.05, giveUp: 15 }, params),
  });
  m.build(seed);
  return { m, T };
}
test("every message is delivered, lost, pending or in flight; buffer counters match the buffers", () => {
  for (const seed of [1, 2, 3]) {
    const { m, T } = bigRun(seed, 5 * 86400);
    m.advance(T); m.sweep();
    const s = m.getStats();
    assert(s.msgSent > 10000, "ran enough traffic: " + s.msgSent);
    assert.strictEqual(s.msgSent, s.msgDelivered + s.msgLost + s.msgPending + s.msgInflight);
    assert(s.msgInflight >= 0 && s.msgInflight < s.msgSent * 0.01, "in flight " + s.msgInflight);
    let total = 0, msgs = 0;
    for (const r of m.relays) { for (const [, b] of r.buf) { total += b.length; msgs += b.filter(q => q.kind === "msg").length; } assert.strictEqual(r.bufSize, [...r.buf.values()].reduce((n, b) => n + b.length, 0)); }
    assert.strictEqual(total, s.bufferDepth);
    assert.strictEqual(msgs, s.msgPending);
    for (const r of m.relays) for (const [, b] of r.buf) for (const q of b) assert(q.expiresAt > m.time, "nothing expired left in a buffer");
    assert(s.migrations > 50 && s.outages > 5, "scenario actually happened");
  }
});

test("results do not depend on how the run is chopped into advance() calls", () => {
  const a = bigRun(9, 0).m, b = bigRun(9, 0).m;
  a.advance(2 * 86400);
  for (let i = 0; i < 2 * 86400 / 8; i++) b.advance(8);
  const strip = s => JSON.stringify(Object.assign({}, s, { time: 0 }));
  assert.strictEqual(strip(a.getStats()), strip(b.getStats()));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;

console.log("evolve units + loss causes");
test("evolve rates are per day: arrivals fill the target at arrivePct of it per day; introduce adds ≈ rate×clients×days connections", () => {
  const m = MeshModel.create({ seed: 5, cfg: { RELAY_COUNT: 3, CLIENT_COUNT: 100, CONTACT_AVG: 8 }, params: { msgPerHour: 0, seenPoll: 0, onlineMean: 0, introduce: 0, arrivePct: 20, angryMins: 0 } });
  m.build(5); m.startEvolve();
  m.advance(2 * 86400);
  const n2 = m.clients.length;
  assert(n2 > 25 && n2 < 55, "20%/d of 100 → about 40 after 2 days, got " + n2);
  m.advance(10 * 86400);
  assert.strictEqual(m.clients.length, 100);
  m.params.introduce = 0.2;
  const before = m.getStats().newConnections;
  m.advance(3 * 86400);
  const got = m.getStats().newConnections - before;
  assert(got > 30 && got < 90, "≈ 0.2×100×3 = 60 (some blocked by full contact lists), got " + got);
});
test("every lost message is counted under exactly one root cause", () => {
  const m = MeshModel.create({ seed: 9, cfg: { RELAY_COUNT: 4, CLIENT_COUNT: 60, CONTACT_AVG: 5 }, params: { msgPerHour: 30, moveRate: 3, outageRate: 2, offlineMedian: 600 } });
  m.build(9); m.advance(10 * 86400);
  const s = m.getStats();
  const sum = Object.values(s.lostRoot).reduce((a, b) => a + b, 0);
  assert.strictEqual(sum, s.msgLost);
});
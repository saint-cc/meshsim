(typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD = Object.assign((typeof globalThis !== "undefined" ? globalThis : this).MESHSIM_BUILD || {}, { "sim-rng.js": "p3-17" });
// ═══════════════════════════════════════
//   SEEDED RNG  (mulberry32)
//   The model never touches Math.random: same seed + same parameters + same
//   sequence of calls => identical run, in the browser or in Node.
//   Loads as a classic <script> (global SimRNG) or via require() in Node.
// ═══════════════════════════════════════
(function (root) {
  "use strict";

  function create(seed) {
    let a = (seed >>> 0) || 1;
    const rng = {
      seed: seed >>> 0,
      // float in [0, 1)
      next() {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      // integer in [0, n)
      int(n) { return Math.floor(rng.next() * n); },
      // true with probability p (0..1)
      chance(p) { return rng.next() < p; },
      pick(arr) { return arr[Math.floor(rng.next() * arr.length)]; },
      // in-place Fisher–Yates
      shuffle(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
          const j = Math.floor(rng.next() * (i + 1));
          const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
        }
        return arr;
      },
    };
    return rng;
  }

  // A fresh seed from the environment. Only used when the caller gave none;
  // the chosen seed is always logged so the run can be repeated.
  function freshSeed() {
    return ((Date.now() ^ Math.floor(Math.random() * 4294967296)) >>> 0) || 1;
  }

  const SimRNG = { create, freshSeed };
  root.SimRNG = SimRNG;
  if (typeof module !== "undefined" && module.exports) module.exports = SimRNG;
})(typeof globalThis !== "undefined" ? globalThis : this);
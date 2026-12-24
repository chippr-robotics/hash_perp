// Review of v0.4.0. What it costs a miner to move the day's mean with HASHRATE, counted the way
// the miner counts it. A first draft of docs/mechanism.md priced a pause at the block rewards not mined,
// while it lasts (123 for 30% of hashrate stopped for 300 blocks) and concluded that it pays only
// above a notional of about 6,000 block rewards. Two things are missing from that sum:
//   - after the pause difficulty is lower and comes back over ~1,400 blocks: the network makes up
//     the blocks it fell behind, and the miner gets its share p of them;
//   - a machine that is off burns no power: what is lost is the margin on the revenue, not the
//     revenue. m = profit as a share of revenue (1 = power is free, 0.2 = power is 80% of revenue).
// Expected path of the rule (test/etc-difficulty.js), no noise.
//
//   node scripts/research/pause.js
"use strict";
const { equilibriumBlockTime, expectedStep } = require("../../test/etc-difficulty");

const DAY = 6400;
const t0 = equilibriumBlockTime();
const pct = (v, d = 2) => `${(v * 100).toFixed(d)}%`;

/** Hashrate is `factor` for the first T blocks and 1 afterwards. Returns per-block d and dt. */
function excursion(factor, T, tail = 4 * DAY) {
  const d = [1];
  const dt = [0];
  let cur = 1;
  for (let i = 1; i <= T + tail; i++) {
    const h = i <= T ? factor : 1;
    const interval = (t0 * cur) / h;
    cur *= 1 + expectedStep(interval);
    d.push(cur);
    dt.push(interval);
  }
  return { d, dt };
}

/** The most the mean of the last day of 1/d moves away from 1, with one reading per 200 blocks. */
function meanMove(d) {
  let best = 0;
  for (let end = 200; end < d.length; end += 200) {
    let sum = 0;
    for (let b = end - DAY + 200; b <= end; b += 200) sum += 1 / d[Math.max(0, b)];
    const move = sum / 32 - 1;
    if (Math.abs(move) > Math.abs(best)) best = move;
  }
  return best;
}

function pause(p, T) {
  const { d, dt } = excursion(1 - p, T);
  let tau = 0;
  for (let i = 1; i <= T; i++) tau += dt[i];
  const lost = (p * tau) / t0; // rewards it would have mined in that time
  let extra = 0; // its share of the blocks the network makes up afterwards
  for (let i = T + 1; i < d.length; i++) extra += p * (1 - dt[i] / t0);
  return { lost, extra, move: meanMove(d) };
}

console.log("1. A miner with share p of hashrate stops for T blocks and comes back. In block rewards:");
console.log(
  "    p     T     not mined  made up after   index (mean) moves   threshold notional at margin m = 1.0 / 0.5 / 0.3 / 0.2 / 0.1",
);
const CAP = 414;
for (const p of [0.05, 0.1, 0.3]) {
  for (const T of [300, 1600, 6400]) {
    const r = pause(p, T);
    const thresholds = [1, 0.5, 0.3, 0.2, 0.1].map((m) => {
      const cost = m * r.lost - r.extra;
      return cost <= 0 ? "pays at any size" : `${(cost / r.move).toFixed(0)}`;
    });
    console.log(
      `   ${pct(p, 0).padStart(4)} ${String(T).padStart(5)}   ${r.lost.toFixed(1).padStart(8)}   ${r.extra.toFixed(1).padStart(8)}        ${pct(r.move).padStart(7)}            ${thresholds.join(" / ")}`,
    );
  }
}
console.log(
  `   counted in block rewards not mined alone the threshold would be near the window's 6,400. The draft limit is ${CAP}.`,
);
console.log("   closed form for a short pause: threshold = 6,400 x (m - p), and nothing at all once m <= p.");
for (const p of [0.02, 0.05, 0.1, 0.3]) {
  console.log(
    `      p = ${pct(p, 0)}: the pause pays at the draft limit of ${CAP} block rewards when the miner's margin is below ${pct(p + CAP / DAY, 1)} of revenue`,
  );
}

// 2. The other direction: hashrate ADDED (rented) for T blocks, by a short. The renter pays the
// going price of a hash plus a premium and keeps what the hashrate mines; what it loses is the
// premium and the difficulty it raises against itself.
console.log(
  "\n2. A short rents hashrate q (as a share of the network) for T blocks at a premium over what a hash earned before:",
);
console.log("    q      T    rent paid   mined   index (mean) moves   threshold notional at premium 0% / 5% / 20%");
for (const q of [0.05, 0.1, 0.3]) {
  for (const T of [1600, 6400]) {
    const { d, dt } = excursion(1 + q, T);
    let tau = 0;
    for (let i = 1; i <= T; i++) tau += dt[i];
    const mined = (T * q) / (1 + q);
    const move = meanMove(d);
    const th = [0, 0.05, 0.2].map((pi) => (((1 + pi) * q * tau) / t0 - mined) / -move).map((v) => v.toFixed(0));
    console.log(
      `   ${pct(q, 0).padStart(4)} ${String(T).padStart(5)}   ${((q * tau) / t0).toFixed(0).padStart(7)}  ${mined.toFixed(0).padStart(6)}        ${pct(move).padStart(7)}            ${th.join(" / ")}`,
    );
  }
}

// 3. Does knowing which blocks are read make it cheaper? Readings are taken in the first block of
// each bucket of 200 when a keeper is awake. A miner with share p either stops for one stretch,
// or stops only for the K blocks before each reading, for a day. Same expected path.
function schedule(p, paused, blocks) {
  const d = [1];
  let cur = 1;
  let lost = 0;
  let extra = 0;
  for (let i = 1; i <= blocks; i++) {
    const off = paused(i);
    const interval = (t0 * cur) / (off ? 1 - p : 1);
    if (off) lost += (p * interval) / t0;
    else extra += p * (1 - interval / t0);
    cur *= 1 + expectedStep(interval);
    d.push(cur);
  }
  return { d, lost, extra };
}
console.log(
  "\n3. Stopping only before the blocks that are read (30% of hashrate), against one stretch of the same length:",
);
console.log(
  "   schedule                                         not mined  made up   index (mean) moves   move per reward not mined",
);
const rows = [
  ["one stretch of 1,600 blocks ending at a reading", (i) => i > 4800 && i <= 6400],
  ["50 blocks before each of 32 readings", (i) => i <= 6400 && (i - 1) % 200 >= 150],
  ["50 blocks after each of 32 readings (worst phase)", (i) => i <= 6400 && (i - 1) % 200 < 50],
  ["100 blocks before each of 32 readings", (i) => i <= 6400 && (i - 1) % 200 >= 100],
  ["one stretch of 3,200 blocks", (i) => i > 3200 && i <= 6400],
];
for (const [name, paused] of rows) {
  const r = schedule(0.3, paused, 6400 + 4 * DAY);
  const move = meanMove(r.d);
  console.log(
    `   ${name.padEnd(50)} ${r.lost.toFixed(0).padStart(6)}   ${r.extra.toFixed(0).padStart(6)}        ${pct(move).padStart(7)}             ${pct(move / r.lost, 4)}`,
  );
}

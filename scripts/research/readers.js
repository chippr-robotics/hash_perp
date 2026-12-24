// Review of v0.4.0. Who takes the readings: what a market's only reader can do with them, what
// stopping the index is worth without any change of hashrate, and what honest reading costs.
// Model: test/etc-difficulty.js at constant hashrate (noise only), with the measured daily cycle
// of test/HashPerp.review.test.js (BY_HOUR) added to ln(difficulty) where stated.
//
//   node scripts/research/readers.js
"use strict";
const { mulberry32, equilibriumBlockTime, randomStep } = require("../../test/etc-difficulty");

const DAY = 6400;
const B = 200;
const W = 32;
const BY_HOUR = [
  0.01817, 0.02226, 0.01916, 0.01733, 0.01145, 0.0099, 0.00965, 0.01148, 0.01078, 0.00735, 0.00525, 0.00293, 0.00114,
  -0.0015, -0.00166, -0.00424, -0.01447, -0.02404, -0.03369, -0.02924, -0.01634, -0.00238, 0.00679, 0.01342,
];
function profile(offset) {
  const hours = ((offset % DAY) * 24) / DAY;
  const [a, b] = [BY_HOUR[Math.floor(hours) % 24], BY_HOUR[(Math.floor(hours) + 1) % 24]];
  return a + (b - a) * (hours - Math.floor(hours));
}
const pct = (v, d = 2) => `${(v * 100).toFixed(d)}%`;

function lnDifficulty(blocks, seed, cycle) {
  const rand = mulberry32(seed);
  const t0 = equilibriumBlockTime();
  const x = new Float64Array(blocks);
  let d = 1;
  for (let i = 1; i < blocks; i++) {
    d *= 1 + randomStep(t0 * d, rand).change;
    x[i] = Math.log(d);
  }
  if (cycle) for (let i = 0; i < blocks; i++) x[i] += profile(i);
  return x;
}

// ---------------------------------------------------------------------------------------------
// 1. The lean of a sole reader that decides block by block, without hindsight.
// `sign` = -1 wants low difficulty read (a high index), +1 the opposite.
// In a bucket it may skip (fewer than 8 unread among the 31 before): read at the first block whose
// ln D is beyond the trailing day's mean by `a`, else skip. In a bucket it must read: at the first
// block beyond the bucket's first by `c`, else at the last block.
function lean(x, sign, a, c, from, to) {
  const buckets = Math.floor(x.length / B);
  const read = new Float64Array(buckets).fill(NaN); // 1/D read, NaN when skipped
  const honest = new Float64Array(buckets);
  let trail = 0;
  for (let i = 0; i < DAY; i++) trail += x[i];
  let total = 0;
  let n = 0;
  for (let b = W; b < buckets; b++) {
    const s = b * B;
    honest[b] = Math.exp(-x[s]);
    // trailing mean of ln D over the day before this bucket
    if (b > W) for (let i = s - B; i < s; i++) trail += x[i] - x[i - DAY];
    const m = trail / DAY;
    let unread = 0;
    for (let k = b - 31; k < b; k++) if (Number.isNaN(read[k]) && k >= W) unread++;
    const may = unread < 8;
    let taken = NaN;
    for (let j = 0; j < B; j++) {
      const v = x[s + j];
      if (may ? sign * (v - m) >= a : sign * (v - x[s]) >= c || j === B - 1) {
        taken = Math.exp(-v);
        break;
      }
    }
    read[b] = taken;
    if (b >= from && b < to) {
      let [sum, cnt, hs] = [0, 0, 0];
      for (let k = b - 31; k <= b; k++) {
        hs += honest[k] || Math.exp(-x[k * B]);
        if (!Number.isNaN(read[k]) && k >= W) {
          sum += read[k];
          cnt++;
        }
      }
      if (cnt >= 24) {
        total += Math.log(sum / cnt / (hs / 32));
        n++;
      }
    }
  }
  return total / n;
}

function leans() {
  console.log("1. A sole reader's lean of the index, deciding block by block (no hindsight), 600 simulated days");
  const N = 600 * DAY;
  for (const cycle of [false, true]) {
    const x = lnDifficulty(N, 21, cycle);
    const buckets = Math.floor(N / B);
    const half = Math.floor(buckets / 2);
    for (const sign of [-1, 1]) {
      let best = null;
      for (const a of [0, 0.005, 0.01, 0.015, 0.02, 0.03]) {
        for (const c of [0, 0.002, 0.004, 0.008]) {
          const fit = sign * -1 * lean(x, sign, a, c, 2 * W, half);
          if (!best || fit > best.fit) best = { fit, a, c };
        }
      }
      const scored = lean(x, sign, best.a, best.c, half, buckets);
      console.log(
        `   ${cycle ? "noise + the measured daily cycle" : "noise only                     "}  wants the index ${sign < 0 ? "high" : "low "}: ${pct(scored, 2).padStart(7)}  (thresholds fitted on the first half: a=${pct(best.a, 1)}, c=${pct(best.c, 1)})`,
      );
    }
  }
  console.log(
    "   the replay's reader, who only leaves out six hours, leans it 0.5%; picking each bucket's best block with hindsight would add about as much again.",
  );
}

// ---------------------------------------------------------------------------------------------
// 2. What stopping the index is worth with no change of hashrate at all. A reader with a close
// due in bucket X decides three buckets earlier, on what is public then: it stops reading when
// one block's index stands above the mean by more than theta (for a long), and the close is then
// executed 23 buckets late at the mean of the 24 readings a keeper took from X on.
function freeze() {
  console.log(
    "\n2. The option to put a due close off by 23 buckets, decided 3 buckets ahead (long: freeze when spot > mean + theta)",
  );
  const N = 600 * DAY;
  for (const [label, cycle, scale] of [
    ["model noise", false, 1],
    ["model noise x2 (headers: twice the model beyond 1,000 blocks)", false, 2],
    ["model noise + daily cycle, due hour chosen (best of 24)", true, 1],
  ]) {
    const x = lnDifficulty(N, 33, cycle);
    if (scale !== 1) for (let i = 0; i < N; i++) x[i] *= scale;
    const buckets = Math.floor(N / B);
    const r = new Float64Array(buckets);
    for (let b = 0; b < buckets; b++) r[b] = Math.exp(-x[b * B]);
    const pre = new Float64Array(buckets + 1);
    for (let b = 0; b < buckets; b++) pre[b + 1] = pre[b] + r[b];
    const meanOf = (lo, hi) => (pre[hi + 1] - pre[lo]) / (hi - lo + 1);
    let bestRow = null;
    for (const phase of cycle ? [...Array(32).keys()] : [0]) {
      for (const theta of [0, 0.005, 0.01]) {
        let [gain, n, used] = [0, 0, 0];
        for (let X = 40 + phase; X + 24 < buckets; X += 32) {
          const decide = X - 3;
          const spot = r[decide];
          const mean = meanOf(decide - 31, decide);
          n++;
          if (spot > mean * (1 + theta)) {
            used++;
            gain += Math.log(meanOf(X, X + 23) / meanOf(X - 31, X));
          }
        }
        const row = { phase, theta, value: gain / n, used: used / n, each: gain / Math.max(1, used) };
        if (!bestRow || row.value > bestRow.value) bestRow = row;
      }
    }
    console.log(
      `   ${label.padEnd(62)} worth ${pct(bestRow.value, 2)} of notional per due request (used ${pct(bestRow.used, 0)} of the time, ${pct(bestRow.each, 2)} when used; theta ${pct(bestRow.theta, 1)}${cycle ? `, due at hour ${((bestRow.phase * 24) / 32).toFixed(1)}` : ""})`,
    );
  }
  console.log("   after a 20% fall of hashrate the same option is worth 20% (test/HashPerp.standstill.test.js).");
}

// ---------------------------------------------------------------------------------------------
// 3. What honest reading costs, and what pays for it.
function keeper() {
  console.log(
    "\n3. Reading every bucket: 32 calls a day at 77,234 gas (test/HashPerp.standstill.test.js), nothing paid for a reading",
  );
  console.log(
    "   gas price   cost a day    requests a day whose bounties (0.002 coin, to the EXECUTOR) would cover it",
  );
  for (const gwei of [1, 5, 20, 40]) {
    const cost = (32 * 77234 * gwei) / 1e9;
    console.log(`   ${String(gwei).padStart(4)} gwei   ${cost.toFixed(4)} coin   ${(cost / 0.002).toFixed(1)}`);
  }
  console.log(
    "   an executor that reads nothing and calls only in the block a request falls due spends ~50,000 gas for the same 0.002.",
  );
}

// ---------------------------------------------------------------------------------------------
// 4. The executor's choice of block when nobody else executes at all (stated in mechanism.md as
// "a wait of an hour moves it by about a tenth of a percent"): a long's close is due and its owner
// executes it in the first bucket where the index stands `theta` above its mean of the last five
// days, or after `days` at the latest. Honest readings throughout, no hindsight.
function patience() {
  console.log(
    "\n4. Waiting with a due close in a market nobody else touches (long; execute at index > 5-day mean + theta, or at the deadline)",
  );
  const N = 800 * DAY;
  for (const [label, scale] of [
    ["model noise", 1],
    ["model noise x2", 2],
  ]) {
    const x = lnDifficulty(N, 44, false);
    const buckets = Math.floor(N / B);
    const r = new Float64Array(buckets);
    for (let b = 0; b < buckets; b++) r[b] = Math.exp(-scale * x[b * B]);
    const pre = new Float64Array(buckets + 1);
    for (let b = 0; b < buckets; b++) pre[b + 1] = pre[b] + r[b];
    const index = (b) => (pre[b + 1] - pre[b - 31]) / 32;
    const cells = [];
    for (const days of [1, 3, 7]) {
      let best = -1;
      for (const theta of [0.002, 0.005, 0.01, 0.015, 0.02]) {
        let [gain, n] = [0, 0];
        for (let X = 200; X + days * 32 + 1 < buckets; X += 53) {
          let at = X + days * 32;
          for (let b = X; b < X + days * 32; b++) {
            let ref = 0;
            for (let k = 0; k < 5; k++) ref += index(b - 32 * k) / 5;
            if (index(b) > ref * (1 + theta)) {
              at = b;
              break;
            }
          }
          gain += Math.log(index(at) / index(X));
          n++;
        }
        best = Math.max(best, gain / n);
      }
      cells.push(`up to ${days} day${days > 1 ? "s" : ""}: ${pct(best, 2)}`);
    }
    console.log(`   ${label.padEnd(16)} ${cells.join("    ")}   of notional per due request`);
  }
}

// ---------------------------------------------------------------------------------------------
// 5. What is known ahead. The index is constant inside a bucket and steps at the first call of the
// next by (new reading - the reading that leaves) / 32. The reading that leaves is known exactly;
// the new one is within a block or two of public. k buckets ahead, (32 - k)/32 of the window is
// already taken. A notice is 66 buckets: none of the window an execution settles at exists yet.
function known() {
  console.log("\n5. The index's own steps (model noise, constant hashrate)");
  const N = 400 * DAY;
  const x = lnDifficulty(N, 55, false);
  const buckets = Math.floor(N / B);
  const r = new Float64Array(buckets);
  for (let b = 0; b < buckets; b++) r[b] = Math.exp(-x[b * B]);
  const pre = new Float64Array(buckets + 1);
  for (let b = 0; b < buckets; b++) pre[b + 1] = pre[b] + r[b];
  const index = (b) => (pre[b + 1] - pre[b - 31]) / 32;
  const sd = (f, from, to, stride = 1) => {
    let [s, s2, n] = [0, 0, 0];
    for (let b = from; b < to; b += stride) {
      const v = f(b);
      s += v;
      s2 += v * v;
      n++;
    }
    return Math.sqrt(s2 / n - (s / n) ** 2);
  };
  const step = sd((b) => Math.log(index(b + 1) / index(b)), 100, buckets - 2);
  console.log(
    `   step from one bucket to the next: st.dev ${pct(step, 3)} of the index; executing just before or just after a boundary, knowing the step, is worth about ${pct(0.4 * step, 3)}`,
  );
  console.log(
    "   k buckets ahead   index moves (st.dev)   window already read   error of the forecast (readings to come = today's last)",
  );
  for (const k of [1, 8, 16, 24, 32, 66]) {
    const raw = sd((b) => Math.log(index(b + k) / index(b)), 100, buckets - 70, 7);
    const err = sd(
      (b) => {
        const fresh = Math.min(k, 32);
        let known = 0;
        for (let j = b + k - 31; j <= b; j++) known += r[j];
        return Math.log(index(b + k) / ((known + fresh * r[b]) / 32));
      },
      100,
      buckets - 70,
      7,
    );
    console.log(
      `   ${String(k).padStart(8)}          ${pct(raw, 2).padStart(8)}               ${pct(Math.max(0, 32 - k) / 32, 0).padStart(4)}                  ${pct(err, 2).padStart(6)}`,
    );
  }
}

leans();
freeze();
keeper();
patience();
known();

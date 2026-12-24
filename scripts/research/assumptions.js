// What the contract assumes about ETC's difficulty, measured on a model of the difficulty rule.
// Sections 1 to 5 are about one block's difficulty, which was v0.3.0's index and is what each
// reading of v0.4.0's index is. Section 6 is about the mean of a day, which is v0.4.0's index.
//
//   node scripts/research/assumptions.js
//
// Nothing here talks to a chain. test/etc-difficulty.js is the rule (EIP-100 as activated by
// Atlantis); block intervals are exponential. docs/mechanism.md quotes these numbers and says
// which of them have been checked against chain data.
"use strict";
const {
  mulberry32,
  equilibriumBlockTime,
  expectedStep,
  randomStep,
  expectedPath,
} = require("../../test/etc-difficulty");

const pct = (x, d = 2) => `${(x * 100).toFixed(d)}%`;
const pad = (s, n) => String(s).padStart(n);

// 1. How far can one block move the index?
function oneBlock() {
  console.log("1. One block");
  console.log(
    `   the rule moves difficulty by k/2048 a block, k in [-99, +2]: ${pct(-99 / 2048)} to +${pct(2 / 2048, 3)}`,
  );
  console.log(
    `   a block producer chooses its timestamp within about 15 s: one or two steps of 1/2048, ${pct(2 / 2048, 3)} of the index`,
  );
  console.log(
    `   a fall of ${pct(2 / 2048, 3)} in one block needs a real gap of 27 s, a larger one 36 s or more; ${pct(99 / 2048)} needs 15 minutes without a block`,
  );
  console.log(`   equilibrium block time ${equilibriumBlockTime().toFixed(2)} s`);
}

// 2. After hashrate changes, how much of the move is still to come after a notice of D blocks?
function trend() {
  console.log(
    "\n2. A trend that is public: hashrate changes at block 0, the trader sees it by block 100 and asks then.",
  );
  console.log("   Executed after a notice of D blocks, what is left of the move (expected path, no noise):");
  const notices = [0, 270, 1640, 3300, 6600, 13200];
  console.log(`   hashrate   total move   ${notices.map((d) => pad(`D=${d}`, 9)).join("")}`);
  for (const f of [0.5, 0.8, 0.9, 1.1, 1.2, 2]) {
    const path = expectedPath(f, 100 + 13200 + 40000);
    const final = Math.log(path[path.length - 1]);
    const left = notices.map((d) => final - Math.log(path[100 + d]));
    console.log(
      `   x${pad(f.toFixed(1), 4)}      ${pad(pct(-final), 8)}     ${left.map((x) => pad(pct(-x), 9)).join("")}`,
    );
  }
  console.log("   (the index moves opposite to difficulty; figures are the index move still to come)");
  // The time constant: blocks for the gap to fall to 1/e.
  for (const f of [0.8, 1.2]) {
    const path = expectedPath(f, 20000);
    const final = Math.log(f);
    const at = path.findIndex((d) => Math.abs(final - Math.log(d)) < Math.abs(final) / Math.E);
    console.log(`   hashrate x${f}: the gap falls to 1/e in ${at} blocks`);
  }
}

// A long random path at constant hashrate: ln(difficulty / equilibrium) per block.
function randomPath(blocks, seed, hashrate = () => 1) {
  const rand = mulberry32(seed);
  const t0 = equilibriumBlockTime();
  const x = new Float64Array(blocks + 1);
  const dts = new Float64Array(blocks + 1);
  let d = 1;
  for (let i = 1; i <= blocks; i++) {
    const { change, dt } = randomStep((t0 * d) / hashrate(i), rand);
    d *= 1 + change;
    x[i] = Math.log(d);
    dts[i] = dt;
  }
  return { x, dts };
}

const std = (a) => {
  let s = 0;
  let s2 = 0;
  for (const v of a) {
    s += v;
    s2 += v * v;
  }
  const m = s / a.length;
  return Math.sqrt(s2 / a.length - m * m);
};
const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

// 3. Noise: at constant hashrate difficulty wanders round its equilibrium and comes back.
function noise() {
  const N = 2_000_000;
  const { x } = randomPath(N, 7);
  console.log("\n3. Noise at constant hashrate (2,000,000 simulated blocks)");
  console.log(`   difficulty against its equilibrium: standard deviation ${pct(std(x.subarray(20000)))}`);
  console.log("   move of the index over W blocks:    W      st.dev   0.5%      99.5%");
  for (const W of [1, 8, 32, 100, 270, 1000, 1640, 3300, 6600]) {
    const moves = [];
    for (let i = 20000; i + W <= N; i += Math.max(1, Math.floor(W / 4))) moves.push(x[i] - x[i + W]);
    const sorted = Float64Array.from(moves).sort();
    console.log(
      `   ${pad(W, 41)} ${pad(pct(std(moves)), 9)} ${pad(pct(quantile(sorted, 0.005)), 9)} ${pad(pct(quantile(sorted, 0.995)), 9)}`,
    );
  }

  // What a trader who knows the true hashrate can foresee: difficulty returns to equilibrium, so
  // the expected move over the next H blocks is -x × (1 - e^(-H/tau)). Entering at once it trades
  // on x now; after a notice of D blocks it enters at x(t + D).
  console.log(
    "   a trader who knows hashrate exactly takes the side difficulty will revert to, and holds 6,600 blocks:",
  );
  console.log("        notice D   mean gain per trade, of notional   share of trades that gain");
  const H = 6600;
  for (const D of [0, 32, 270, 1640, 3300, 6600]) {
    let gain = 0;
    let wins = 0;
    let n = 0;
    for (let i = 20000; i + D + H <= N; i += 500) {
      // Above equilibrium now: difficulty is expected to fall, the index to rise: go long.
      const side = x[i] > 0 ? 1 : -1;
      const move = x[i + D] - x[i + D + H]; // the index's log move while held
      gain += side * move;
      wins += side * move > 0 ? 1 : 0;
      n++;
    }
    console.log(
      `        ${pad(D, 8)}   ${pad(pct(gain / n, 3), 12)}                       ${pad(pct(wins / n, 1), 8)}`,
    );
  }

  // The same for a trader who only has what the chain shows: the move of difficulty over the last
  // M blocks. Which way to trade on it is fitted on the first half of the path and scored on the
  // second.
  console.log("   a trader with the chain's own data only (difficulty's move over the last M blocks), same trade:");
  console.log(`        notice D   ${[270, 1640, 6600].map((m) => pad(`M=${m}`, 10)).join("")}`);
  for (const D of [0, 32, 270, 1640, 3300, 6600]) {
    const row = [];
    for (const M of [270, 1640, 6600]) {
      const score = (from, to) => {
        let gain = 0;
        let n = 0;
        for (let i = from; i + D + H <= to; i += 500) {
          const side = x[i] > x[i - M] ? 1 : -1;
          gain += side * (x[i + D] - x[i + D + H]);
          n++;
        }
        return gain / n;
      };
      const half = Math.floor(N / 2);
      const sign = score(20000, half) >= 0 ? 1 : -1;
      row.push(pad(pct(sign * score(half, N), 3), 10));
    }
    console.log(`        ${pad(D, 8)}   ${row.join("")}`);
  }
}

// 4. Whoever chooses the block: the best of the next W blocks against the first.
function choice() {
  const N = 1_000_000;
  const { x } = randomPath(N, 11);
  console.log("\n4. Choosing the block: the gain from executing at the best of the next W blocks instead of the first");
  console.log("        W      mean gain, of notional");
  for (const W of [1, 2, 8, 32, 100, 270, 1000]) {
    let gain = 0;
    let n = 0;
    for (let i = 20000; i + W <= N; i += 97) {
      let best = 0;
      for (let j = 1; j < W; j++) best = Math.max(best, x[i] - x[i + j]);
      gain += best;
      n++;
    }
    console.log(`        ${pad(W, 5)}  ${pad(pct(gain / n, 3), 10)}`);
  }
}

// 5. A smoothed index against the block's own: how far behind is an average of W blocks?
function lag() {
  console.log("\n5. What an average costs: 100 blocks after hashrate changes by 20%, sampled in every block");
  for (const f of [0.8, 1.2]) {
    const path = expectedPath(f, 3000);
    for (const W of [270]) {
      let ema = 1;
      const out = [];
      for (let i = 1; i <= 3000; i++) {
        ema += (path[i] - ema) * (1 - Math.exp(-1 / W));
        if (i === 100 || i === 500 || i === 1500) out.push(`block ${i}: ${pct(Math.log(ema / path[i]), 2)}`);
      }
      console.log(`   hashrate x${f}, ${W}-block average behind spot by  ${out.join("   ")}`);
    }
  }
  console.log(
    `   expected step at equilibrium: ${expectedStep(equilibriumBlockTime()).toExponential(1)} (zero by construction)`,
  );
}

// 6. The hour of the day. ETC headers show difficulty following the UTC hour, 5.6% from high to
// low (docs/security.md). Hashrate here follows a daily sine sized to give difficulty that range.
// The index a trade settles at is either the block's own or the mean of the last DAY blocks.
function daily() {
  const DAY = 6400;
  const amplitude = 0.0475; // of hashrate: the rule passes on 59% of a daily cycle
  const blocks = 400 * DAY;
  const { x } = randomPath(blocks, 11, (i) => Math.exp(amplitude * Math.sin((2 * Math.PI * i) / DAY)));
  const sum = new Float64Array(blocks + 1);
  for (let i = 1; i <= blocks; i++) sum[i] = sum[i - 1] + x[i];
  const mean = (i, w = DAY) => (sum[i] - sum[i - w]) / w;
  const byPhase = (f) => {
    const totals = new Float64Array(24);
    for (let day = 2; day < 398; day++)
      for (let h = 0; h < 24; h++) totals[h] += f(day * DAY + Math.round((h * DAY) / 24));
    return Array.from(totals, (t) => t / 396);
  };
  const range = (a) => Math.max(...a) - Math.min(...a);
  console.log("\n6. Hashrate follows the hour of the day (a sine of 4.75% either way; 400 simulated days)");
  console.log(`   difficulty by hour, high to low: ${pct(range(byPhase((i) => x[i])))} (ETC headers: 5.6%)`);
  console.log(
    "   a position opened at the best hour and closed at the best hour 1.5 days later, mean gain of notional:",
  );
  const edge = (price, hold) => Math.max(...byPhase((i) => price(i + hold) - price(i)).map(Math.abs));
  console.log(`      settled at the block's own index:   ${pct(edge((i) => x[i], 1.5 * DAY))}`);
  console.log(`      settled at the mean of the last day: ${pct(edge((i) => mean(i), 1.5 * DAY))}`);
  // The window is counted in blocks and a day is counted in seconds: 5% out either way.
  for (const w of [0.95, 1.05]) {
    const W = Math.round(w * DAY);
    console.log(`      mean of ${W} blocks (${pct(w - 1, 0)} off a day):   ${pct(edge((i) => mean(i, W), 1.5 * DAY))}`);
  }

  console.log("   what an average brings back: hashrate changes by 20% at block 0, the trader asks at block 100.");
  console.log("   Executed after a notice of D blocks at the mean of the last day, the index move still to come:");
  const notices = [6600, 9900, 13200, 16500];
  console.log(`   hashrate   ${notices.map((d) => pad(`D=${d}`, 9)).join("")}`);
  for (const f of [0.5, 0.8, 1.2, 2]) {
    const path = expectedPath(f, 100 + 16500 + 40000).map(Math.log);
    const final = path[path.length - 1];
    const left = notices.map((d) => {
      let total = 0;
      for (let i = 100 + d - DAY + 1; i <= 100 + d; i++) total += i > 0 ? path[i] : 0;
      return final - total / DAY;
    });
    console.log(`   x${pad(f.toFixed(1), 4)}      ${left.map((v) => pad(pct(-v), 9)).join("")}`);
  }

  console.log("   a miner with 30% of hashrate stops for 300 blocks: the most the index moves");
  const paused = expectedPath(0.7, 300);
  // Hashrate is back to what it was; difficulty starts from where the pause left it.
  const back = expectedPath(1 / paused[300], 3 * DAY).map((d) => d * paused[300]);
  const path = [...paused, ...back.slice(1)].map(Math.log);
  let low = 0;
  let lowMean = 0;
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    total += path[i] - (i > DAY ? path[i - DAY] : 0);
    low = Math.min(low, path[i]);
    lowMean = Math.min(lowMean, total / DAY);
  }
  console.log(`      the block's own index: ${pct(-low)}      the mean of the last day: ${pct(-lowMean)}`);

  console.log("   the mean kept from one reading every K blocks, each held until the next: error against every block");
  for (const K of [25, 100, 270, 800]) {
    const errors = [];
    for (let end = 3 * DAY; end < blocks; end += 997) {
      let held = 0;
      for (let i = end - DAY + 1; i <= end; i++) held += x[i - (i % K)];
      errors.push(held / DAY - mean(end));
    }
    console.log(`      K=${pad(K, 4)}: st.dev ${pct(std(errors), 3)}`);
  }
}

oneBlock();
trend();
noise();
choice();
lag();
daily();

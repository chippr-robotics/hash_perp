// Review of v0.4.0. What a block producer's choice of TIMESTAMP does to difficulty when it is a
// policy and not one block. Model only: the rule of test/etc-difficulty.js, exponential block
// intervals in real time, plus two facts about timestamps that the repo's model leaves out
// because it takes the timestamp difference to be the real interval:
//   - a block's timestamp must exceed its parent's (ts >= parent + 1);
//   - nodes accept a block stamped at most `future` seconds ahead of their clock (15 in
//     geth-family clients; 0 here means the producer never stamps ahead of real time at all).
// Honest producers stamp max(parent + 1, now). The attacker has share p of hashrate and stamps
// only its own blocks, inside those bounds. Hashrate never changes and no block is withheld.
//
// Why it works. With k = base - floor(dt / 9), difficulty is steady when the mean of floor(dt/9)
// equals the mean base, i.e. when   mean block time = 9 x (base + mean fractional part of dt/9).
// The sum of dt telescopes to elapsed time whatever anyone stamps, but the fractional parts do
// not: a producer that makes its own dt a multiple of 9 ("low") removes its fraction and block
// time, hence difficulty, settles lower; one that makes its own dt = 8 ("high") adds 8/9.
//
//   node scripts/research/timestamps.js
"use strict";
const { mulberry32, equilibriumBlockTime, UNCLE_RATE } = require("../../test/etc-difficulty");

/**
 * policy(i) -> "honest" | "low" | "high" | "shy" for block i (applies to the attacker's blocks
 * only). "shy" is what ETC's largest producer does: the honest stamp, but one second earlier
 * whenever that would be a multiple of 9 after the parent.
 * Returns ln(difficulty / model equilibrium) per block, each block's real time, and how many of
 * the attacker's blocks carry a lower difficulty than an honest stamp would have given them
 * (those lose a fork race against a competing block; the others do not).
 */
function simulate(blocks, p, policy, seed, future = 15, uncleRate = UNCLE_RATE) {
  const rand = mulberry32(seed);
  const t0 = equilibriumBlockTime(uncleRate);
  const x = new Float64Array(blocks + 1);
  const time = new Float64Array(blocks + 1);
  const mine = new Uint8Array(blocks + 1);
  let d = 1;
  let now = 1e6;
  let parentTs = Math.floor(now);
  let lighter = 0;
  for (let i = 1; i <= blocks; i++) {
    now += -t0 * d * Math.log(1 - rand());
    const honestTs = Math.max(parentTs + 1, Math.floor(now));
    let ts = honestTs;
    const attacker = rand() < p;
    const mode = policy(i);
    if (attacker) mine[i] = 1;
    if (attacker && mode !== "honest") {
      const maxDelta = Math.max(1, Math.floor(now) + future - parentTs);
      // low:  the largest multiple of 9 it may stamp; if it cannot reach 9, the smallest (1)
      // high: 8, or as near to 8 as it may
      const honest = honestTs - parentTs;
      const delta =
        mode === "low"
          ? maxDelta >= 9
            ? maxDelta - (maxDelta % 9)
            : 1
          : mode === "high"
            ? Math.min(8, maxDelta)
            : honest - (honest % 9 === 0 ? 1 : 0);
      ts = parentTs + delta;
      if (Math.floor(delta / 9) > Math.floor((honestTs - parentTs) / 9)) lighter++;
    }
    const adj = Math.max((rand() < uncleRate ? 2 : 1) - Math.floor((ts - parentTs) / 9), -99);
    d *= 1 + adj / 2048;
    parentTs = ts;
    x[i] = Math.log(d);
    time[i] = now;
  }
  return { x, time, mine, lighter };
}

const pct = (v, dgt = 2) => `${(v * 100).toFixed(dgt)}%`;
const mean = (a, from, to) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i];
  return s / (to - from);
};

function equilibria() {
  const N = 1_200_000;
  const from = 100_000;
  const base = simulate(N, 0, () => "honest", 5);
  const x0 = mean(base.x, from, N);
  const bt0 = (base.time[N] - base.time[from]) / (N - from);
  console.log(
    "1. Where the index settles when a share p of blocks is stamped by policy (constant hashrate, 1.2M blocks)",
  );
  console.log(`   everyone honest: block time ${bt0.toFixed(2)} s`);
  console.log("                 never ahead of the clock (future = 0)        up to 15 s ahead (future = 15)");
  console.log(
    "   share p    low      high     swing   block time low/high    low      high     swing   block time low/high",
  );
  for (const p of [0.02, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5]) {
    const cells = [];
    for (const future of [0, 15]) {
      const lo = simulate(N, p, () => "low", 5, future);
      const hi = simulate(N, p, () => "high", 5, future);
      const [xl, xh] = [mean(lo.x, from, N), mean(hi.x, from, N)];
      const bt = (r) => ((r.time[N] - r.time[from]) / (N - from)).toFixed(2);
      cells.push(
        `${pct(Math.expm1(x0 - xl)).padStart(7)} ${pct(Math.expm1(x0 - xh)).padStart(8)} ${pct(Math.expm1(xh - xl)).padStart(8)}     ${bt(lo)} / ${bt(hi)} s  `,
      );
    }
    console.log(`   ${pct(p, 0).padStart(5)}   ${cells.join("  ")}`);
  }
  const lo = simulate(N, 0.3, () => "low", 5, 0);
  const lo15 = simulate(N, 0.3, () => "low", 5, 15);
  let own = 0;
  for (let i = 1; i <= N; i++) own += lo.mine[i];
  console.log(
    `   attacker's blocks made lighter than an honest stamp would (lose a fork race): future 0: ${pct(lo.lighter / own, 1)}, future 15: ${pct(lo15.lighter / own, 0)}; "high" blocks are never lighter`,
  );
}

// The path after a switch of policy: how fast one block's index and the mean of a day follow.
function path(p, future) {
  const DAY = 6400;
  const runs = 40;
  const span = 4 * DAY;
  const pre = 3 * DAY;
  const dAvg = new Float64Array(span + 1);
  const rate = [0, 0, 0, 0];
  for (let s = 0; s < runs; s++) {
    const r = simulate(pre + span, p, (i) => (i <= pre ? "high" : "low"), 100 + s, future);
    for (let i = 0; i <= span; i++) dAvg[i] += r.x[pre + i] / runs;
    let [a, b] = [0, 0];
    for (let i = DAY; i <= pre; i++) a += r.mine[i];
    for (let i = pre + DAY; i <= pre + span; i++) b += r.mine[i];
    rate[0] += a;
    rate[1] += r.time[pre] - r.time[DAY];
    rate[2] += b;
    rate[3] += r.time[pre + span] - r.time[pre + DAY];
  }
  const meanInv = (i) => {
    let sum = 0;
    for (let b = i - DAY + 200; b <= i; b += 200) sum += Math.exp(-dAvg[Math.max(0, b)]);
    return sum / 32;
  };
  console.log(
    `\n2. A producer with ${pct(p, 0)} stamps "high" for three days and switches to "low" at block 0 (future = ${future}, mean of ${runs} paths)`,
  );
  console.log("   blocks after the switch    one block's index    the mean of 32 readings (the contract's index)");
  const i0 = Math.exp(-dAvg[0]);
  for (const b of [0, 200, 800, 1600, 3200, 6400, 9600, 13200, 19200]) {
    console.log(
      `   ${String(b).padStart(8)}                  ${pct(Math.exp(-dAvg[b]) / i0 - 1).padStart(8)}             ${pct(meanInv(b) / i0 - 1).padStart(8)}`,
    );
  }
  const honest = (p * 86400) / 13.11;
  console.log(
    `   the producer's own blocks per day of real time: ${((rate[0] / rate[1]) * 86400).toFixed(0)} while "high", ${((rate[2] / rate[3]) * 86400).toFixed(0)} while "low" (honest network: ${honest.toFixed(0)})`,
  );
}

// What ETC's largest producer does today, at the shares of blocks it has had, and where the index
// would go if it stopped or turned to stamping "low".
function asFound() {
  const N = 3_000_000;
  const from = 100_000;
  const settle = (p, mode, future) => {
    const r = simulate(N, p, () => mode, 5, future);
    return { x: mean(r.x, from, N), blockTime: (r.time[N] - r.time[from]) / (N - from) };
  };
  const honest = settle(0, "honest", 0);
  console.log("\n3. A producer that never stamps a multiple of 9 (stamps a second early instead)");
  console.log(`   everyone honest: block time ${honest.blockTime.toFixed(2)} s`);
  console.log(
    "   share p   difficulty held up by   block time   index if it stops   index if it turns to low (future = 0)",
  );
  for (const p of [0.43, 0.5, 0.55, 0.65]) {
    const shy = settle(p, "shy", 0);
    const low = settle(p, "low", 0);
    const up = pct(Math.expm1(shy.x - honest.x), 1);
    console.log(
      `   ${pct(p, 0).padStart(5)}     ${up.padStart(8)}               ${shy.blockTime.toFixed(2)} s      +${up.padStart(4)}               +${pct(Math.expm1(shy.x - low.x), 1)}`,
    );
  }
}

if (require.main === module) {
  equilibria();
  path(0.3, 0);
  path(0.1, 0);
  path(0.3, 15);
  asFound();
}
module.exports = { simulate };

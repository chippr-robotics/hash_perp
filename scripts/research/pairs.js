// What a hashprice floor would have paid, month by month, over ten years of ETC's hashrate.
// docs/dated-pairs.md quotes these numbers.
//
//   node scripts/research/pairs.js etc.csv        the file: see history.js
//
// A floor of width w pays the fall of the mean hashprice of the days after the start, against the
// day of the start, up to w. Everything is a share of the revenue hedged: the hashprice of the
// start times the days. The premium is paid at the start and the backer's stake is w less it.
// Hashprice is taken as 1 / hashrate of the day, because a series settles on difficulty alone.
"use strict";
const { mulberry32 } = require("../../test/etc-difficulty");
const { load, mean, sorted, pct } = require("./history");

/** Mean hashprice over the `days` after each start, against the start. */
function months(rows, days, from, to) {
  const index = rows.map((r) => 1 / r.hash);
  const sum = [0];
  for (const x of index) sum.push(sum[sum.length - 1] + x);
  const out = [];
  for (let i = 0; i + days < rows.length; i++) {
    if (rows[i].day < from || rows[i + days].day >= to) continue;
    out.push((sum[i + days + 1] - sum[i + 1]) / days / index[i]);
  }
  return out;
}

const pays = (x, low, high) => Math.min(Math.max(high - x, 0), high - low);

function main() {
  const rows = load(process.argv[2]);
  const random = mulberry32(3);
  const WIDTH = 0.3;
  for (const [name, from] of [
    ["since 2023", "2023"],
    ["ten years", "2016"],
  ]) {
    const xs = months(rows, 30, from, "9999");
    const floor = xs.map((x) => pays(x, 1 - WIDTH, 1));
    const draws = [];
    for (let n = 0; n < 1000; n++) {
      const pick = [];
      while (pick.length < floor.length) {
        const s = Math.floor(random() * (floor.length - 180));
        for (let j = s; j < s + 180; j++) pick.push(floor[j]);
      }
      draws.push(mean(pick));
    }
    const d = sorted(draws);
    console.log(`${name}, ${xs.length} starts, 30 days, a floor of 30%`);
    console.log(
      `   pays ${pct(mean(floor))} on average (95% of draws ${pct(d[25])} to ${pct(d[974])}), ` +
        `something in ${pct(mean(floor.map((f) => (f > 0 ? 1 : 0))), 0)}, all of it in ${pct(mean(floor.map((f) => (f >= WIDTH - 1e-12 ? 1 : 0))))}`,
    );
    for (const premium of [0.03, 0.04, 0.05, 0.06, 0.08]) {
      const r = floor.map((f) => (premium - f) / (WIDTH - premium));
      console.log(
        `   premium ${pct(premium, 0)}: backer's mean ${pct(mean(r))} of stake, ` +
          `ahead in ${pct(mean(r.map((x) => (x > 0 ? 1 : 0))), 0)}, worst ${pct(Math.min(...r), 0)}`,
      );
    }
    const widths = [0.1, 0.2, 0.3, 0.5].map((w) => `${pct(w, 0)}: ${pct(mean(xs.map((x) => pays(x, 1 - w, 1))))}`);
    console.log(`   break-even premium by width: ${widths.join(", ")}`);
    const lengths = [30, 60, 90].map(
      (n) => `${n} days: ${pct(mean(months(rows, n, from, "9999").map((x) => pays(x, 1 - WIDTH, 1))))}`,
    );
    console.log(`   by length: ${lengths.join(", ")}`);
    console.log(`   lock from 70% to 130%: ${pct(mean(xs.map((x) => pays(x, 0.7, 1.3))))}`);
  }
  const years = [];
  for (let y = 2017; y <= 2025; y++) {
    years.push(`${y} ${pct(mean(months(rows, 30, `${y}`, `${y + 1}`).map((x) => pays(x, 1 - WIDTH, 1))))}`);
  }
  console.log(`break-even premium by year: ${years.join(", ")}`);
}

main();

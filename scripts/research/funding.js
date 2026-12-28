// Who takes each side, and what a long has to be paid: ETC's daily price and hashrate over ten
// years, and the funding formula of the contract. docs/long-vault.md quotes these numbers.
//
//   curl -sSLO https://raw.githubusercontent.com/coinmetrics/data/master/csv/etc.csv
//   node scripts/research/funding.js etc.csv
//
// The file is Coin Metrics' community data (CC BY-NC 4.0) and is not kept here. The index is taken
// as 1 / hashrate of the day, because the contract settles at a constant block reward. Positions
// are fully matched, are not liquidated and pay nothing for their requests.
"use strict";
const fs = require("node:fs");
const { mulberry32 } = require("../../test/etc-difficulty");
const draft = require("../deploy/params/etc.json");

const ratio = (name) => Number(draft[name]) / 1e18;
const MARGIN = ratio("initialMarginRatio");
const SLOPE = ratio("premiumScale") * ratio("fundingK");
const CAP = ratio("fundingCap");
const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sorted = (a) => [...a].sort((x, y) => x - y);
const median = (a) => {
  const s = sorted(a);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function load(path) {
  const [head, ...lines] = fs.readFileSync(path, "utf8").trim().split("\n");
  const names = head.split(",");
  const [t, p, h] = ["time", "PriceUSD", "HashRate"].map((n) => names.indexOf(n));
  return lines
    .map((l) => l.split(","))
    .filter((c) => c[p] && c[h])
    .map((c) => ({ day: c[t].slice(0, 10), price: Number(c[p]), hash: Number(c[h]) }));
}

/** Funding rate a day when shorts are `r` times longs, and the ratio at which it is `f`. */
const rateAt = (r) => Math.min((SLOPE * (r - 1)) / (r + 1), CAP);
const ratioAt = (f) => (f <= 0 ? 1 : f > CAP ? Infinity : (1 + f / SLOPE) / (1 - f / SLOPE));

// 1. A miner's hedge over a month: what is left of the swing in 30 days of revenue.
function hedge() {
  const DAYS = 30;
  const DAILY = 0.021; // standard deviation of the index over 6,600 blocks (docs/mechanism.md)
  const random = mulberry32(1);
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const totals = { none: [], "1 day, held": [], "30 days, held": [], "30 days, one closed a day": [] };
  for (let n = 0; n < 20_000; n++) {
    const index = [1];
    for (let i = 0; i < DAYS; i++) index.push(index[i] * (1 + DAILY * normal()));
    const mined = index.slice(1).reduce((s, x) => s + x, 0);
    let ladder = 0;
    for (let i = 0; i < DAYS; i++) ladder += (DAYS - i) * (index[i + 1] - index[i]);
    totals.none.push(mined);
    totals["1 day, held"].push(mined - (index[DAYS] - 1));
    totals["30 days, held"].push(mined - DAYS * (index[DAYS] - 1));
    totals["30 days, one closed a day"].push(mined - ladder);
  }
  console.log("1. Thirty days of revenue, standard deviation in days of revenue (random walk, no funding)");
  for (const [name, a] of Object.entries(totals)) {
    const m = mean(a);
    console.log(`   ${name.padEnd(28)}${Math.sqrt(mean(a.map((x) => (x - m) ** 2))).toFixed(2)}`);
  }
}

const MERGE = ["2022-07-01", "2023-01-01"];
/** Whether the span from day `a` to day `b` touches the half year of Ethereum's Merge. */
const merged = (a, b) => a < MERGE[1] && b >= MERGE[0];

// 2. Does hashrate follow price?
function follow(rows) {
  console.log("\n2. Hashrate against price, slope of log moves over 90 days, the Merge left out");
  for (const [name, from] of [
    ["all years", "2016"],
    ["since 2023", "2023"],
  ]) {
    const sums = { up: [0, 0], down: [0, 0] };
    for (let i = 0; i + 90 < rows.length; i++) {
      const [a, b] = [rows[i], rows[i + 90]];
      if (a.day < from || merged(a.day, b.day)) continue;
      const x = Math.log(b.price / a.price);
      const s = x > 0 ? sums.up : sums.down;
      s[0] += x * Math.log(b.hash / a.hash);
      s[1] += x * x;
    }
    console.log(
      `   ${name}: price up ${(sums.up[0] / sums.up[1]).toFixed(2)}, down ${(sums.down[0] / sums.down[1]).toFixed(2)}`,
    );
  }
  for (const [days, fall] of [
    [30, 0.3],
    [90, 0.4],
  ]) {
    const falls = [];
    for (let i = 0; i + days < rows.length;) {
      const [a, b] = [rows[i], rows[i + days]];
      if (b.price / a.price - 1 > -fall) {
        i++;
        continue;
      }
      falls.push({ a, b });
      i += days;
    }
    const hash = falls.map(({ a, b }) => b.hash / a.hash - 1);
    const outside = falls.filter(({ a, b }) => !merged(a.day, b.day));
    const hold = outside.map(({ a, b }) => b.price / a.price);
    const long = outside.map(({ a, b }, i) => hold[i] * (1 + (a.hash / b.hash - 1) / MARGIN));
    console.log(
      `   ${falls.length} falls of ${pct(fall, 0)} in ${days} days: median hashrate ${pct(median(hash))}, ` +
        `lower in ${hash.filter((x) => x < 0).length}. In dollars, ${outside.length} outside the Merge: ` +
        `coin ${pct(mean(hold) - 1, 0)}, coin in a long ${pct(mean(long) - 1, 0)}`,
    );
  }
}

/** Every position of `days` within [from, to): what the index paid, and days of funding at a rate of one. */
function holds(rows, days, from, to) {
  const index = rows.map((r) => 1 / r.hash);
  const sum = [0];
  for (const x of index) sum.push(sum[sum.length - 1] + x);
  const out = [];
  for (let i = 0; i + days < rows.length; i++) {
    if (rows[i].day < from || rows[i + days].day >= to) continue;
    out.push({
      gain: index[i + days] / index[i] - 1,
      funding: (sum[i + days] - sum[i]) / index[i],
      priceUp: rows[i + days].price > rows[i].price,
    });
  }
  return out;
}

// 3. What a long has to be paid.
function funding(rows) {
  const DAYS = 30;
  const need = (hs, a = 0) =>
    ((a * DAYS * MARGIN) / 365 - mean(hs.map((h) => h.gain))) / mean(hs.map((h) => h.funding));
  const more = (f) => (ratioAt(f) === 1 ? "none" : pct(ratioAt(f) - 1, 0));
  console.log(
    `\n3. A long held ${DAYS} days on ${pct(MARGIN, 0)} margin: funding a day, and how many more shorts than longs`,
  );
  const random = mulberry32(2);
  for (const [name, from] of [
    ["ten years", "2016"],
    ["since 2023", "2023"],
  ]) {
    const hs = holds(rows, DAYS, from, "9999");
    const goals = [0, 0.1, 0.2].map((a) => `${pct(a, 0)} a year: ${pct(need(hs, a), 3)} (${more(need(hs, a))})`);
    const draws = [];
    for (let n = 0; n < 1000; n++) {
      const pick = [];
      while (pick.length < hs.length) {
        const s = Math.floor(random() * (hs.length - 180));
        pick.push(...hs.slice(s, s + 180));
      }
      draws.push(need(pick));
    }
    const d = sorted(draws);
    console.log(`   ${name}: ${goals.join(", ")}; break-even, 95% of draws: ${more(d[25])} to ${more(d[974])}`);
    for (const r of [1, 1.05, 1.1, 1.25]) {
      const v = hs.map((h) => (h.gain + rateAt(r) * h.funding) / MARGIN);
      console.log(
        `     ${r.toFixed(2)} shorts to a long, ${pct(rateAt(r), 3)} a day: ${pct((mean(v) * 365) / DAYS, 0)} a year, ` +
          `worst ${DAYS} days ${pct(Math.min(...v), 0)}`,
      );
    }
    const far = holds(rows, 90, from, "9999");
    const lost = (a) => a.reduce((s, h) => s - Math.min(h.gain, 0), 0);
    console.log(
      `     share of losses over 90 days that fell while price rose: ${pct(lost(far.filter((h) => h.priceUp)) / lost(far), 0)}` +
        ` (price rose in ${pct(far.filter((h) => h.priceUp).length / far.length, 0)} of them)`,
    );
  }
  const years = [];
  for (let y = 2017; y <= 2025; y++) years.push(`${y} ${more(need(holds(rows, DAYS, `${y}`, `${y + 1}`)))}`);
  console.log(`   break-even by year, more shorts than longs: ${years.join(", ")}`);
}

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/research/funding.js etc.csv");
  process.exit(1);
}
const rows = load(file);
console.log(`${rows.length} days, ${rows[0].day} to ${rows[rows.length - 1].day}\n`);
hedge();
follow(rows);
funding(rows);

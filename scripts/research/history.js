// ETC's daily price and hashrate, and the arithmetic the scripts on them share: funding.js and
// pairs.js. The file is Coin Metrics' community data (CC BY-NC 4.0) and is not kept here:
//
//   curl -sSLO https://raw.githubusercontent.com/coinmetrics/data/master/csv/etc.csv
"use strict";
const fs = require("node:fs");

const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sorted = (a) => [...a].sort((x, y) => x - y);
const median = (a) => {
  const s = sorted(a);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The days that have both a price and a hashrate, oldest first. */
function load(path) {
  if (!path) {
    console.error("usage: node <script> etc.csv");
    process.exit(1);
  }
  const [head, ...lines] = fs.readFileSync(path, "utf8").trim().split("\n");
  const names = head.split(",");
  const [t, p, h] = ["time", "PriceUSD", "HashRate"].map((n) => names.indexOf(n));
  const rows = lines
    .map((l) => l.split(","))
    .filter((c) => c[p] && c[h])
    .map((c) => ({ day: c[t].slice(0, 10), price: Number(c[p]), hash: Number(c[h]) }));
  console.log(`${rows.length} days, ${rows[0].day} to ${rows[rows.length - 1].day}\n`);
  return rows;
}

const MERGE = ["2022-07-01", "2023-01-01"];
/** Whether the span from day `a` to day `b` touches the half year of Ethereum's Merge. */
const merged = (a, b) => a < MERGE[1] && b >= MERGE[0];

module.exports = { load, mean, median, sorted, pct, merged };

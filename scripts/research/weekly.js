// The day of the week. Since the Merge ETC has had more hashrate at weekends, so the mean of a day
// (the contract's index, inverted) is high around Monday and low in midweek. The calendar is known
// further ahead than any notice. This sizes the trade on a model without noise, and what each way
// of removing it would do to the other trade a notice is there for: a late reaction to a fall in
// hashrate that is already public.
//
// Steps of one reading (200 blocks). Difficulty closes on hashrate with a time constant of 2,400
// blocks. The weekly profile of hashrate is shaped so that the mean of a day has the day means
// measured on the chain (average of 2025 and 2026).
//
//   node scripts/research/weekly.js
"use strict";

const DAY = 32;
const WEEK = 7 * DAY;
const NOTICE = 66;
const TAU = 12;
const LENGTH = 12 * WEEK;
const CHANGE = 6 * WEEK;
// ln of the mean of a day about its centred 7-day mean, Monday to Sunday, UTC
const MEASURED = [106, -63, -66, -74, -60, 24, 154].map((v) => v / 1e4);
// The rule and the mean flatten and delay what hashrate does; undo that in the input.
const GAIN = 1.35;
const LEAD = DAY / 2 + TAU;

function weekly(i) {
  const at = ((i + LEAD) % WEEK) / DAY - 0.5;
  const day = Math.floor(at);
  const part = at - day;
  return GAIN * (MEASURED[(day + 7) % 7] * (1 - part) + MEASURED[(day + 8) % 7] * part);
}
const fall = (i) => (i >= CHANGE ? Math.log(0.8) : 0);

/** ln of the mean of `window` readings of difficulty, for ln hashrate `h(i)`. */
function lnMean(h, window) {
  const inverse = [];
  const out = [];
  let d = h(0);
  for (let i = 0; i < LENGTH; i++) {
    d += (h(i) - d) * (1 - Math.exp(-1 / TAU));
    inverse.push(Math.exp(-d));
    const last = inverse.slice(-window);
    out.push(-Math.log(last.reduce((a, b) => a + b, 0) / last.length));
  }
  return out;
}

/** The most any request time and any allowed hold takes from the calendar alone. */
function calendarTrade(window, start, holds) {
  const m = lnMean(weekly, window);
  let best = 0;
  for (let asked = 3 * WEEK; asked < 4 * WEEK; asked++) {
    const from = start(asked);
    for (const hold of holds) best = Math.max(best, Math.abs(m[from + hold] - m[from]));
  }
  return best;
}

/** Share of the index's move still to come for a request made half a day after hashrate fell. */
function lateReaction(window, start) {
  const m = lnMean(fall, window);
  const end = m[LENGTH - 1];
  return (end - m[start(CHANGE + DAY / 2)]) / (end - m[CHANGE - 1]);
}

const pct = (v) => `${(v * 100).toFixed(2)}%`.padStart(8);
const any = Array.from({ length: WEEK / 8 }, (_, i) => 8 * (i + 1));
const after = (notice) => (asked) => asked + notice;
const weeklyDay = (asked) => Math.ceil((asked + NOTICE) / WEEK) * WEEK;

function main() {
  const m = lnMean(weekly, DAY);
  const means = MEASURED.map((_, d) => {
    const day = m.slice(4 * WEEK + d * DAY, 4 * WEEK + (d + 1) * DAY);
    return Math.round((day.reduce((a, b) => a + b, 0) / DAY) * 1e4);
  });
  console.log(`day means of ln M x 1e4, Mon to Sun: model ${means.join(" ")}`);
  console.log(`                                 measured ${MEASURED.map((v) => Math.round(v * 1e4)).join(" ")}`);
  console.log("\n                                               calendar     of a public move,");
  console.log("                                               trade        left to a late request");
  const rows = [
    ["window a day, notice 66 readings (v0.4.0)", DAY, after(NOTICE), any],
    ["window a week, notice 66", WEEK, after(NOTICE), any],
    ["window a week, notice a week and 34", WEEK, after(WEEK + 34), any],
    ["window a day, settled one day a week", DAY, weeklyDay, [WEEK, 2 * WEEK]],
    ["the same, the week set 1.3% long", DAY, weeklyDay, [WEEK + 3]],
  ];
  for (const [name, window, start, holds] of rows) {
    console.log(
      `${name.padEnd(46)}${pct(calendarTrade(window, start, holds))}     ${pct(lateReaction(window, start))}`,
    );
  }
}

if (require.main === module) main();
module.exports = { calendarTrade, lateReaction };

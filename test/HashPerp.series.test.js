// What a contract that settles on the mean hashprice of a month can take from HashPerp
// (docs/dated-pairs.md). HashPerp keeps a day of readings and no more. One look at `lastInverse`
// a window gives the month: the windows lie end to end, so the mean of the looks is the mean of
// every reading. And `lastInverse` has no block reward in it, so a change of era does not show.
"use strict";
const { expect } = require("chai");
const { DAY, BUCKET, GAS, blockNumber, scaled, etc, walk } = require("./replay");
const { inverseOf } = require("./helpers");

const DAYS = 30;

describe("HashPerp seen from a contract that settles on a month", function () {
  it("one look a window adds up to every reading of the month, across a change of era", async function () {
    this.timeout(300_000);
    // An era ends in the middle of the month.
    const eraLength = (await blockNumber()) + BigInt(17 * DAY);
    const ctx = await etc({ eraLength });
    const { perp, signers } = ctx;
    const keeper = signers[4];
    // A day's cycle on a rise of a third over the month.
    const difficulty = (o) => 1 + 0.03 * Math.sin((2 * Math.PI * o) / DAY) + Math.max(0, o - DAY) / (3 * DAYS * DAY);

    const looks = [];
    const readings = [];
    const index = {};
    await walk(
      ctx,
      0,
      (DAYS + 1) * DAY,
      difficulty,
      (o) => {
        if (o > DAY) readings.push(inverseOf(scaled(difficulty(o))));
        return [() => perp.connect(keeper).poke(0, GAS)];
      },
      {
        each: async (o) => {
          if (o < DAY || o % DAY !== 0) return;
          // Without an index `lastInverse` is an old one. This is how a caller can tell.
          expect(await perp.lastAccrualBlock()).to.equal(await blockNumber());
          looks.push(await perp.lastInverse());
          index[o / DAY] = await perp.lastIndex();
        },
      },
    );

    const [start, ...month] = looks;
    expect(month.length).to.equal(DAYS);
    expect(readings.length).to.equal((DAYS * DAY) / BUCKET);
    const mean = (a) => Number(a.reduce((s, x) => s + x, 0n)) / a.length;
    expect(mean(month) / mean(readings)).to.be.closeTo(1, 1e-9);

    // The index stepped down by a fifth on the way and the looks did not.
    const step = (a, d) => Number(a[d]) / Number(a[d - 1]);
    const era = Object.keys(index)
      .map(Number)
      .slice(1)
      .filter((d) => step(index, d) < 0.85);
    expect(era.length).to.equal(1);
    const [d] = era;
    expect(step(index, d) / step(looks, d - 1)).to.be.closeTo(0.8, 1e-6);

    // What the month pays, as a share of the pot of a floor of 30%.
    const fall = 1 - mean(month) / Number(start);
    expect(fall).to.be.gt(0.1);
    expect(fall).to.be.lt(0.2);
  });
});

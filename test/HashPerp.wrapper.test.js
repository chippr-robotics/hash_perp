// What a contract that holds positions for others can rely on (docs/long-vault.md). Anyone may
// execute a request, so a vault is not there in the block its new position becomes active. The
// position stores the side's accumulator of that block, and from it the vault can work out what
// its older positions were worth then. And why it has to: a price for shares taken when a deposit
// is asked for is a price from before a move that is already public.
"use strict";
const { expect } = require("chai");
const { WAD, UNIT, GAS, etc, walk } = require("./replay");
const { expectedPath } = require("./etc-difficulty");
const { ACC } = require("./helpers");

describe("HashPerp seen from a contract that holds positions for others", function () {
  for (const [factor, figures] of [
    [0.8, { index: [0.1, 24.96, 25.0], worth: [0.06, 12.97, 13.21] }],
    [1.2, { index: [-0.07, -16.64, -16.67], worth: [-0.03, -7.94, -7.81] }],
  ]) {
    it(`hashrate x ${factor}: worth at another position's activation is rebuilt to the wei`, async function () {
      this.timeout(300_000);
      const ctx = await etc();
      const { perp, signers, p } = ctx;
      const [, first, second, miner, keeper] = signers;
      const notice = Number(p.noticeBlocks);
      const size = 100n * UNIT;
      const margin = ((size * (await perp.getIndex())) / WAD) * 2n;
      const bounties = 4n * p.executionBounty;

      const change = 20_000;
      const asked = change + 200;
      const path = expectedPath(factor, 3 * notice);
      const difficulty = (o) => (o <= change ? 1 : path[o - change]);
      const worth = {};
      const index = {};
      const marks = [asked, asked + notice, asked + 2 * notice];

      await walk(
        ctx,
        0,
        asked + 2 * notice,
        difficulty,
        (o) => {
          const sends = [() => perp.connect(keeper).poke(10, GAS)];
          const open = (who, isLong, units, locked) =>
            sends.push(() =>
              perp.connect(who).requestOpen(isLong, units, locked, { value: locked + bounties, ...GAS }),
            );
          if (o === 6_600) {
            open(first, true, size, margin);
            open(miner, false, 2n * size, 3n * margin);
          }
          if (o === asked) open(second, true, size / 2n, margin);
          return sends;
        },
        {
          each: async (o) => {
            if (o === change || marks.includes(o)) {
              worth[o] = await perp.previewEquity(1n);
              index[o] = await perp.getIndex();
            }
          },
        },
      );

      const older = await perp.getPosition(1n);
      const newer = await perp.getPosition(3n);
      expect(older.owner).to.equal(first.address);
      expect(newer.owner).to.equal(second.address);
      expect(newer.active).to.equal(true);

      // The keeper made it active a notice after it was asked for. The accumulator has moved
      // since, and what the older position was worth in that block can still be worked out.
      const delta = newer.entryAcc - older.entryAcc;
      const gained = older.size * delta;
      const rebuilt = older.margin + (gained >= 0n ? gained / ACC : -((-gained + ACC - 1n) / ACC));
      expect(rebuilt).to.equal(worth[asked + notice]);
      expect(worth[asked + 2 * notice]).to.not.equal(rebuilt);

      // Nearly all of the move comes between the request and the activation. In percent, against
      // the block hashrate changed in: the figures docs/long-vault.md quotes.
      const since = (values) => marks.map((o) => (Number(values[o] - values[change]) / Number(values[change])) * 100);
      since(index).forEach((x, i) => expect(x).to.be.closeTo(figures.index[i], 0.01));
      since(worth).forEach((x, i) => expect(x).to.be.closeTo(figures.worth[i], 0.01));
    });
  }
});

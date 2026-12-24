// Economic review of v0.4.0, finding 2: the standstill is not only what happens to a market
// everyone has left. Nine buckets without a reading (6 h 45 min) stop the index for the 23
// buckets that follow (17 h 15 min) whatever anyone then does, because a missed bucket cannot be
// read afterwards and stays in the window for a day. The index reports `ready` until the ninth
// bucket has begun. Whoever has been a market's reader can therefore stop it at will, and a
// request that is "binding" becomes one it can put off by most of a day, after seeing which way
// the mean is about to move.
//
// The contract answers it by paying for readings: every request pays for the readings of its
// notice and of one window more, so each bucket the reader leaves is a bounty for whoever calls
// first. The first cases below run with readings unpaid, as the review found them, and show what
// the bounty is there to prevent; the last runs at the deployment's bounty.
//
//   HASHPERP_SOLC_PATH=... npx hardhat test test/HashPerp.standstill.test.js
"use strict";
const { expect } = require("chai");
// HASHPERP_REVIEW_VERBOSE=1 prints the figures the documents quote.
const log = process.env.HASHPERP_REVIEW_VERBOSE ? console.log : () => {};
const { WAD, UNIT, GAS, DAY, PAID_READING, pct, etc, walk, mineTo, sameBlock, eventsOf } = require("./replay");
const { requestPrice } = require("./helpers");
const { expectedPath } = require("./etc-difficulty");

describe("HashPerp v0.4.0: a market with one unpaid reader can be stopped by it", function () {
  this.timeout(3_600_000);

  describe("how long it stays stopped", function () {
    // An honest keeper reads every bucket for a day and a half, misses `missed` buckets, and
    // then reads every bucket again. Returns the number of buckets after its return without an
    // index, and what was refused meanwhile.
    async function outage(missed) {
      const market = await etc();
      const { perp, signers, p } = market;
      const [long, short, keeper] = signers;
      const poke = () => perp.connect(keeper).poke(10, GAS);
      await walk(
        market,
        0,
        DAY,
        () => 1,
        () => [poke],
      );
      const index = await perp.getIndex();
      const margin = (3n * 100n * UNIT * index) / (2n * WAD) + 10n ** 12n;
      const ask = (who, isLong) => () =>
        perp.connect(who).requestOpen(isLong, 100n * UNIT, margin, { value: margin + requestPrice(p), ...GAS });
      const notice = Number(p.noticeBlocks);
      const active = DAY + 200 + notice;
      await walk(
        market,
        DAY + 1,
        active + 200,
        () => 1,
        (o) => (o === DAY + 200 ? [poke, ask(long, true), ask(short, false)] : [poke]),
      );
      expect((await perp.getMarket()).longOpenInterest).to.equal(100n * UNIT);
      // The long asks to close; the request falls due while the keeper is away.
      const from = active + 400 + notice; // the first bucket the keeper misses
      let reading = 0n; // gas of a keeper's call that takes a reading and accrues, nothing else
      await walk(
        market,
        active + 201,
        from - 200,
        () => 1,
        (o) =>
          o === from - notice + 50
            ? [() => perp.connect(long).requestClose(1n, { value: requestPrice(p), ...GAS })]
            : [poke],
        {
          extra: [from - notice + 50],
          each: (o, receipts) => {
            if (o % 200 === 0) reading = receipts[0].gasUsed;
          },
        },
      );
      expect((await perp.getMarket()).readings).to.equal(32n);

      // The keeper is away. Difficulty falls by a third meanwhile: one block's index is up by a
      // half, and a short at the minimum margin is below maintenance at it.
      const back = from + missed * 200;
      const difficulty = (o) => (o < from ? 1 : 2 / 3);
      let stopped = 0;
      let liquidationRefused = 0;
      let executed = null;
      let gas = 0n;
      let liquidated = false;
      let jump = 0n;
      for (let o = back; executed === null; o += 200) {
        await mineTo(market.t0 + BigInt(o));
        const [, pokeReceipt, liquidation] = await sameBlock([
          () => perp.setDifficulty((2_000_000_000_000_000n * BigInt(Math.round(difficulty(o) * 1e6))) / 10n ** 6n, GAS),
          poke,
          () => perp.connect(keeper).liquidate(2n, GAS),
        ]);
        gas = reading;
        expect(pokeReceipt.status).to.equal(1);
        const view = await perp.getMarket();
        if (view.ready) {
          executed = o;
          liquidated = liquidation.status === 1;
          jump = view.index;
        } else {
          stopped++;
          expect(view.dueRequests).to.equal(1n); // the close is due and cannot be executed
          if (liquidation.status === 0) liquidationRefused++;
        }
        if (stopped > 40) throw new Error("never ready");
      }
      return { stopped, liquidationRefused, hours: (stopped * 200 * 13.5) / 3600, gas, liquidated, jump, index };
    }

    it("eight missed buckets cost nothing, nine cost seventeen hours", async function () {
      const rows = [];
      for (const missed of [8, 9, 12, 20, 40]) rows.push([missed, await outage(missed)]);
      for (const [missed, r] of rows) {
        log(
          `      keeper away for ${String(missed).padStart(2)} buckets (${((missed * 45) / 60).toFixed(2)} h): no index for ${String(r.stopped).padStart(2)} more buckets ` +
            `(${r.hours.toFixed(2)} h) with a call in every one of them, ${r.liquidationRefused} calls to liquidate refused; the first call with an index ` +
            `moves it ${pct(r.jump - r.index, r.index)} in one step${r.liquidated ? " and the short at the minimum margin is given notice in the same block" : ""}; a reading call uses ${r.gas} gas`,
        );
      }
      const by = Object.fromEntries(rows);
      expect(by[8].stopped).to.equal(0);
      expect(by[9].stopped).to.equal(23);
      expect(by[9].liquidationRefused).to.equal(23);
      expect(by[40].stopped).to.equal(23);
    });
  });

  describe("a request its owner can put off", function () {
    // A thin market: the attacker is the only account that calls it without being paid to, and
    // it leaves six hours a day unread, as the leaning reader of docs/mechanism.md does (24 of 32
    // readings: the index is `ready` throughout, and a view says so). A keeper works for the
    // bounties: it calls in the block a request falls due, and then in the first block of every
    // bucket until it has been paid. The attacker's long was requested to close two days ago,
    // before anything happened. Hashrate changes 1,050 blocks before the close is due, and the
    // attacker then leaves ONE more bucket unread, the one before the close is due.
    async function run({ factor, freeze, backstop = false, paid = false }) {
      const market = await etc(paid ? { readingBounty: PAID_READING } : {});
      const { perp, signers, p } = market;
      const [hedger, attacker, keeper, stranger] = signers;
      const notice = Number(p.noticeBlocks);
      const size = 500n * UNIT;
      const unread = (o) => o % DAY >= 4800; // the attacker's daily gap: the last 8 buckets
      const gap = 5 * DAY + 4800; // the gap the change of hashrate falls in
      const change = gap + 800;
      const stopFrom = 6 * DAY; // the bucket after that gap: a freezing attacker does not read it
      const due = stopFrom + 250; // in the bucket after
      const path = expectedPath(factor, 3 * DAY);
      const difficulty = (o) => (o < change ? 1 : path[o - change]);
      const read = () => perp.connect(attacker).poke(10, GAS);
      const keep = () => perp.connect(keeper).poke(10, GAS);

      await walk(market, 0, DAY, difficulty, (o) => (unread(o) ? null : [read]));
      const start = await perp.getIndex();
      const margin = 3n * ((size * start) / WAD);
      const ask = (who, isLong) => () =>
        perp.connect(who).requestOpen(isLong, size, margin, { value: margin + requestPrice(p), ...GAS });
      const events = {
        [DAY + 10]: [ask(hedger, false)],
        [DAY + 20]: [ask(attacker, true)],
        [DAY + 20 + notice]: [keep],
        [due - notice]: [() => perp.connect(attacker).requestClose(2n, { value: requestPrice(p), ...GAS })],
      };
      // The nine buckets the attacker leaves unread: the eight of its daily gap and the one
      // after. With readings paid, each is looked at half way through, before anyone has called.
      const looks = new Set();
      if (paid) for (let o = gap; o <= stopFrom; o += 200) looks.add(o + 100);
      const fee = requestPrice(p) - p.executionBounty;
      const seen = {
        due: [],
        pot: [],
        left: null,
        after: null,
        filled: null,
        strangerBefore: null,
        strangerAfter: null,
      };
      let closedAt = null;
      let readyThroughout = true;
      let viewBefore = null;
      let lastLook = null;
      let nextLook = null;
      const end = due + 24 * 200 + 400;
      // A stranger that reads, late in the bucket, any bucket nobody has read by then.
      const late = [];
      if (backstop) for (let o = 150; o <= end; o += 200) late.push(o);
      await walk(
        market,
        DAY + 1,
        end,
        difficulty,
        (o) => {
          if (o % 200 === 150) return [() => perp.connect(stranger).poke(0, GAS)];
          if (looks.has(o)) return [() => stranger.sendTransaction({ to: stranger.address })];
          // Not a call to the contract: a block to look at the views in.
          if (o === stopFrom + 100 || o === stopFrom + 220)
            return [() => stranger.sendTransaction({ to: stranger.address })];
          if (closedAt !== null && o > closedAt) return unread(o) ? null : [keep];
          if (events[o]) return events[o];
          if (o >= due) return [keep]; // the keeper: in the block it is due, then every bucket
          if (freeze && o >= stopFrom) return null;
          return unread(o) ? null : [read];
        },
        {
          extra: [
            ...Object.keys(events).map(Number),
            due,
            ...late,
            ...looks,
            ...(freeze && !backstop ? [stopFrom + 100, stopFrom + 220] : []),
          ],
          each: async (o, receipts) => {
            const view = await perp.getMarket();
            if (paid && o === due - notice) {
              // What the attacker's own request did to the pot: it paid for the readings the
              // pot was short of, after the reading its call took was paid for out of what was
              // there.
              const before = await perp.readingPot({ blockTag: Number(market.t0) + o - 1 });
              const reads = eventsOf(perp, receipts[0], "DifficultyRead");
              const out = reads.length ? reads[0].args.paid : 0n;
              seen.left = before - out;
              seen.after = await perp.readingPot();
              seen.filled = seen.after - seen.left;
            }
            if (looks.has(o)) {
              if (seen.strangerBefore === null) seen.strangerBefore = await perp.marginBalance(stranger.address);
              seen.due.push(view.readingDue);
              seen.pot.push(view.readingPot);
            }
            if (paid && o === stopFrom + 150) seen.strangerAfter = await perp.marginBalance(stranger.address);
            if (o < stopFrom && o > DAY && !view.ready) readyThroughout = false;
            if (o === stopFrom - 1800) viewBefore = view.readings;
            // In the one bucket that decides it a view still shows an index with 24 readings;
            // in the next it shows none, and nothing anyone does brings it back for 17 hours.
            if (o === stopFrom + 100) lastLook = [view.ready, view.readings];
            if (o === stopFrom + 220) nextLook = [view.ready, view.readings];
            if (closedAt === null && o >= due && (await perp.positionCount()) === 1n) closedAt = o;
          },
        },
      );
      expect(readyThroughout).to.equal(true);
      if (!backstop) expect(viewBefore).to.equal(24n);
      if (freeze && !backstop) {
        expect(lastLook).to.deep.equal([true, 24n]);
        expect(nextLook).to.deep.equal([false, 23n]);
      }
      const notional = (size * start) / WAD;
      return {
        seen,
        fee,
        // Buckets after the one the attacker asked to close in, to the last one it leaves unread.
        covered: Math.floor(stopFrom / 200) - Math.floor((due - notice) / 200),
        closedAt,
        late: closedAt - due,
        attacker: (await perp.marginBalance(attacker.address)) - margin,
        hedger: (await perp.previewEquity(1n)) - margin,
        notional,
      };
    }

    it("is an option on the move the mean has not made yet: +20% of notional on a 20% fall of hashrate, for nothing", async function () {
      const rows = {};
      for (const factor of [0.8, 1.25]) {
        for (const freeze of [false, true]) rows[`${factor}${freeze}`] = await run({ factor, freeze });
      }
      for (const factor of [0.8, 1.25]) {
        const [kept, frozen] = [rows[`${factor}false`], rows[`${factor}true`]];
        log(
          `      hashrate x${factor}: readings kept up, the close is executed ${kept.late} blocks after it is due and the long ends ` +
            `${pct(kept.attacker, kept.notional)} of notional; one bucket left unread, it is executed ${frozen.late} blocks late ` +
            `(the keeper called in every bucket from the block it was due) and the long ends ${pct(frozen.attacker, frozen.notional)}; ` +
            `the short it faced ${pct(frozen.hedger, frozen.notional)} against ${pct(kept.hedger, kept.notional)}`,
        );
      }
      const up = rows["0.8true"];
      const upKept = rows["0.8false"];
      const down = rows["1.25true"];
      const downKept = rows["1.25false"];
      expect(upKept.late).to.equal(0);
      expect(up.late).to.be.gte(4500); // most of a day, with a keeper awake throughout
      expect(up.attacker - upKept.attacker).to.be.gt((up.notional * 15n) / 100n);
      // When the move is against it the reader keeps reading and is out on time. Read the other
      // way round, this row is a reader that is SHORT keeping a long that had asked to leave in
      // the market for the fall: the long loses 17% where it was to lose 1%.
      expect(downKept.attacker).to.be.gt((-downKept.notional * 3n) / 100n);
      expect(down.attacker).to.be.lt((-down.notional * 12n) / 100n);
    });

    it("is gone when anyone reads every bucket the reader leaves, including the one in which nothing looks wrong", async function () {
      // Readings unpaid: the stranger here does it as a favour.
      const saved = await run({ factor: 0.8, freeze: true, backstop: true });
      log(
        `      with a stranger reading late in every unread bucket: the close is executed ${saved.late} blocks after it is due and the long ends ${pct(saved.attacker, saved.notional)}`,
      );
      expect(saved.late).to.equal(0);
      expect(saved.attacker).to.be.lt((saved.notional * 4n) / 100n);
    });

    it("open: is unchanged when the bounty is on offer and nobody takes it", async function () {
      const unpaid = await run({ factor: 0.8, freeze: true });
      const offered = await run({ factor: 0.8, freeze: true, paid: true });
      // A full bounty stood waiting in each of the nine buckets the reader left, and nobody
      // called. The close is executed as late and the long ends as far ahead as with readings
      // unpaid: paying for readings works through whoever collects, and through nothing else.
      expect(offered.seen.due).to.deep.equal(Array(9).fill(PAID_READING));
      expect(offered.late).to.equal(unpaid.late);
      expect(offered.late).to.be.gte(4500);
      expect(offered.attacker).to.be.gt((offered.notional * 15n) / 100n);
      log(
        `      readings paid at ${PAID_READING} wei and nobody collecting: the close is executed ${offered.late} blocks after it is due ` +
          `and the long ends ${pct(offered.attacker, offered.notional)}`,
      );
    });

    it("is answered by paying for readings: every bucket the reader leaves is a bounty for whoever calls", async function () {
      const run9 = await run({ factor: 0.8, freeze: true, backstop: true, paid: true });
      const { seen, fee } = run9;
      // The attacker's own request to close left 98 readings in the pot, more than the buckets
      // between it and the last one it leaves unread: the pot it would need empty it filled,
      // and paid for every reading that was not there.
      expect(fee).to.equal(98n * PAID_READING);
      expect(seen.after).to.equal(fee);
      expect(seen.left).to.be.lt(fee);
      expect(seen.filled).to.equal(fee - seen.left);
      expect(run9.covered).to.be.lt(98);
      // In each of the nine buckets it leaves, a view shows a full bounty waiting for the
      // first caller, the bucket in which nothing else looks wrong included.
      expect(seen.due).to.deep.equal(Array(9).fill(PAID_READING));
      for (const pot of seen.pot) expect(pot).to.be.gte(fee - BigInt(run9.covered) * PAID_READING);
      // A stranger that calls late in each of them is paid nine bounties, the index never
      // stops, and the close is executed in the block it is due.
      expect(seen.strangerAfter - seen.strangerBefore).to.equal(9n * PAID_READING);
      expect(run9.late).to.equal(0);
      expect(run9.attacker).to.be.lt((run9.notional * 4n) / 100n);
      log(
        `      readings paid at ${PAID_READING} wei: the stranger is paid ${seen.strangerAfter - seen.strangerBefore} wei for nine readings, ` +
          `the close is executed ${run9.late} blocks after it is due and the long ends ${pct(run9.attacker, run9.notional)}`,
      );
    });
  });
});

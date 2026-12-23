const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { setBalance, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  open,
  request,
  eventsOf,
  blockReward,
  hashprice,
  paramsOf,
  penaltyOf,
  mine,
} = require("./helpers");
const { loadParams } = require("../scripts/deploy/create2");
const { expectedPath } = require("./etc-difficulty");

// The findings of the adversarial reviews of v0.1.0 and v0.2.0 (docs/security.md), replayed
// against this version with the parameters in scripts/deploy/params/etc.json. Each test sets up
// the attack the review demonstrated and requires that it no longer pays. Where a review measured
// a figure, the test says what it was.

async function market(overrides = {}) {
  const signers = (await ethers.getSigners()).slice(0, 6);
  for (const s of signers) await setBalance(s.address, 10n ** 27n);
  const perp = await deployPerp({ ...loadParams("etc"), ...overrides });
  return { perp, signers, p: await paramsOf(perp) };
}

const blockNumber = async () => BigInt(await ethers.provider.getBlockNumber());
const balance = (perp, who) => perp.marginBalance(who.address);
const GAS = { gasLimit: 2_000_000n };

/** Sends several transactions and mines them in one block, in the order given. */
async function sameBlock(sends) {
  await network.provider.send("evm_setAutomine", [false]);
  const txs = [];
  try {
    for (const send of sends) txs.push(await send());
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
  await mine(1);
  const receipts = [];
  for (const tx of txs) receipts.push(await ethers.provider.getTransactionReceipt(tx.hash));
  expect(new Set(receipts.map((r) => r.blockNumber)).size).to.equal(1);
  for (const r of receipts) expect(r.status).to.equal(1);
  return receipts;
}

/** Mines up to the block before `target`, so that the next block mined is `target`. */
async function mineTo(target) {
  const blocks = target - 1n - (await blockNumber());
  expect(blocks >= 0n, `block ${target} has passed`).to.equal(true);
  if (blocks > 0n) await mine(blocks);
}

/** A multiple of the default difficulty. */
const scaled = (multiple) => (DEFAULT_DIFFICULTY * BigInt(Math.round(multiple * 1e12))) / 10n ** 12n;

/** Requests and waits out the notice, with `percent` of notional as margin. */
async function openAt(perp, who, isLong, size, percent = 150n, executor) {
  const index = await perp.getIndex();
  return open(perp, who, isLong, size, { margin: (((size * index) / WAD) * percent) / 100n + 10n ** 12n, executor });
}

describe("HashPerp review findings: v0.1.0", function () {
  this.timeout(300_000);

  describe("1. trading against the lagging average", function () {
    it("has no average to trade against: a call settles at the difficulty of its own block", async function () {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [alice, bob, keeper] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      const short = await openAt(perp, bob, false, 100n * UNIT, 300n, keeper);
      const entry = short.index;

      // Difficulty falls 20% in the block of the call. In v0.1.0 and v0.2.0 the index moved a
      // fraction of the way and the rest was there for whoever arrived next.
      const difficulty = scaled(0.8);
      const [, receipt] = await sameBlock([
        () => perp.setDifficulty(difficulty, GAS),
        () => perp.connect(keeper).poke(0, GAS),
      ]);
      const index = hashprice(blockReward(BigInt(receipt.blockNumber), p.eraLength), difficulty, p.unitHashrate);
      expect(index).to.be.closeTo((entry * 5n) / 4n, entry / 10n ** 12n);
      expect(await perp.lastIndex()).to.equal(index);
      expect(await perp.getIndex()).to.equal(index);
      // The whole move has changed hands, between the positions that were there for it.
      const gain = 100n * (index - entry);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + gain, 3n);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin - gain, 3n);
    });
  });

  describe("2. the era boundary", function () {
    it("pays a short that becomes active in the last block of an era nothing for the step", async function () {
      const notice = loadParams("etc").noticeBlocks;
      const boundary = (await blockNumber()) + 4n * notice;
      const { perp, signers, p } = await market({ eraLength: boundary });
      const [alice, miner, attacker, keeper] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      const hedge = await openAt(perp, miner, false, 100n * UNIT, 150n, keeper);
      const index = hedge.index;

      // The attacker asks a notice ahead, so that 99 times the miner's size becomes active
      // beside it in the last block of era 0.
      await mineTo(boundary - notice);
      const snipe = await request(perp, attacker, false, 9_900n * UNIT);
      expect(snipe.activeFromBlock).to.equal(boundary);
      await mineTo(boundary);
      await perp.connect(keeper).poke(1);
      expect(await blockNumber()).to.equal(boundary);
      expect((await perp.getPosition(snipe.id)).active).to.equal(true);
      const hedgeBefore = await perp.previewEquity(hedge.id);
      const longBefore = await perp.previewEquity(long.id);

      // First block of era 1: the index has stepped down, and nothing has moved.
      await perp.connect(keeper).poke(0);
      expect(await blockNumber()).to.equal(boundary + 1n);
      expect(await perp.getIndex()).to.equal((index * 4n) / 5n);
      // One block of funding from the heavier short side is all that changed hands.
      const funding = (await perp.previewEquity(long.id)) - longBefore;
      expect(funding).to.be.gt(0n);
      expect(funding).to.be.lt((100n * index) / 10n ** 5n);
      expect(await perp.previewEquity(snipe.id)).to.be.lte(snipe.margin);
      expect(await perp.previewEquity(hedge.id)).to.be.lte(hedgeBefore);
      expect(await perp.previewEquity(hedge.id)).to.be.gt(hedgeBefore - funding);
      expect(p.noticeBlocks).to.equal(notice);
    });
  });

  describe("3. margin left behind by a rising index", function () {
    it("holds an unmatched long to the margin its size asks for at the index now", async function () {
      const { perp, signers, p } = await market();
      const [sybil, keeper] = signers;
      const sleeper = await openAt(perp, sybil, true, 26n * UNIT, 150n, keeper);
      const earned = await balance(perp, keeper);

      // Difficulty falls 45%: the index is 1.8 times what it was, and the long's margin is 83% of
      // its notional now. In v0.1.0 it stayed safe at any multiple.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 55n) / 100n);
      await mine(3_000);
      await perp.connect(keeper).poke(0);
      const index = await perp.getIndex();
      expect(index).to.be.gt((sleeper.index * 18n) / 10n);
      const view = await perp.previewPosition(sleeper.id);
      expect(view.equity).to.equal(sleeper.margin);
      expect(view.liquidatable).to.equal(true);

      // Whoever removes it is paid 5% of its notional at the index now.
      await perp.connect(keeper).liquidate(sleeper.id);
      expect((await balance(perp, keeper)) - earned).to.equal(penaltyOf(26n * UNIT, await perp.lastIndex(), p));
    });

    it("holds a position the index outran during its notice to the same margin from its first block", async function () {
      const { perp, signers, p } = await market();
      const [sybil, keeper] = signers;
      const sleeper = await request(perp, sybil, true, 26n * UNIT);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 55n) / 100n);
      await mineTo(sleeper.activeFromBlock);
      await perp.connect(keeper).poke(1);
      const view = await perp.previewPosition(sleeper.id);
      expect(view.position.active).to.equal(true);
      expect(view.liquidatable).to.equal(true);
      const before = await balance(perp, keeper);
      await perp.connect(keeper).liquidate(sleeper.id);
      expect((await balance(perp, keeper)) - before).to.equal(penaltyOf(26n * UNIT, await perp.lastIndex(), p));
    });
  });

  describe("4. a shortfall waiting to be charged", function () {
    // Two shorts, one thin and one well margined, and a long. The index triples in one accrual,
    // which leaves the thin short under water and the short pot with less than the other is owed.
    async function underwater() {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [thinOwner, fatOwner, longOwner, keeper] = signers;
      const thin = await openAt(perp, thinOwner, false, 1000n * UNIT, 150n, keeper);
      const fat = await openAt(perp, fatOwner, false, 100n * UNIT, 6_000n, keeper);
      await openAt(perp, longOwner, true, 1100n * UNIT, 1_000n, keeper);
      await perp.connect(fatOwner).requestClose(fat.id, { value: p.executionBounty });
      await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
      await perp.poke(0);
      expect(await perp.previewEquity(thin.id)).to.be.lt(0n);
      return { perp, p, thin, fat, fatOwner, keeper };
    }

    it("pays a keeper to remove a position that has nothing left", async function () {
      const { perp, p, thin, keeper } = await underwater();
      const before = await balance(perp, keeper);
      await perp.connect(keeper).liquidate(thin.id);
      expect((await balance(perp, keeper)) - before).to.equal(penaltyOf(1000n * UNIT, await perp.getIndex(), p));
    });

    // A close is binding in this version: it cannot be held back until the pot can pay it, as
    // `minPaid` allowed in v0.2.0. What protects it is that the position under water can be
    // removed by anyone, for a bounty, at any time before the close is executed. Pinned here as
    // it stands; see "Known limitations" in docs/security.md.
    it("pays a close no more than its side holds, and all it is worth once the position under water is removed", async function () {
      const { perp, p, thin, fat, fatOwner, keeper } = await underwater();
      const view = await perp.previewPosition(fat.id);
      expect(view.closeValue).to.be.lt(view.equity);
      const snapshot = await takeSnapshot();

      // Executed while the thin short is still there: the close is paid the pot, which is short
      // by what the thin short owes.
      await mineTo(view.position.closeFromBlock);
      let receipt = await (await perp.connect(keeper).poke(1)).wait();
      let [closed] = eventsOf(perp, receipt, "PositionClosed");
      expect(closed.args.paid).to.be.lt(closed.args.equity);
      await snapshot.restore();

      // With the thin short liquidated first, its shortfall is spread over the side by size and
      // the close is paid what it is then worth, in full.
      await perp.connect(keeper).liquidate(thin.id);
      const after = await perp.previewPosition(fat.id);
      expect(after.closeValue).to.be.closeTo(after.equity, 3n);
      expect(after.equity).to.be.lt(view.equity);
      await mineTo(view.position.closeFromBlock);
      receipt = await (await perp.connect(keeper).poke(1)).wait();
      [closed] = eventsOf(perp, receipt, "PositionClosed");
      expect(closed.args.paid).to.be.closeTo(closed.args.equity, 3n);
      expect(await balance(perp, fatOwner)).to.equal(closed.args.paid);
      expect(p.executionBounty).to.be.gt(0n);
    });
  });

  describe("5. the caller's choice of sample", function () {
    it("moves the same between two blocks however many calls fall between them", async function () {
      const { perp, signers } = await market();
      const [alice, bob, keeper] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      const short = await openAt(perp, bob, false, 100n * UNIT, 300n, keeper);
      // A path that rises 30% and comes most of the way back.
      const path = [];
      for (let i = 1; i <= 40; i++) path.push(scaled(i <= 20 ? 1 - 0.0115 * i : 0.77 + 0.009 * (i - 20)));

      const snapshot = await takeSnapshot();
      for (const difficulty of path) {
        await sameBlock([() => perp.setDifficulty(difficulty, GAS), () => perp.connect(keeper).poke(0, GAS)]);
      }
      const every = [await perp.previewEquity(long.id), await perp.previewEquity(short.id), await perp.getIndex()];
      await snapshot.restore();

      // The same blocks with nobody calling until the last.
      for (const difficulty of path.slice(0, -1)) await perp.setDifficulty(difficulty);
      await sameBlock([() => perp.setDifficulty(path.at(-1), GAS), () => perp.connect(keeper).poke(0, GAS)]);
      const once = [await perp.previewEquity(long.id), await perp.previewEquity(short.id), await perp.getIndex()];

      expect(once[2]).to.equal(every[2]);
      // A wei of rounding a call, in the pots' favour.
      expect(once[0]).to.be.closeTo(every[0], 100n);
      expect(once[1]).to.be.closeTo(every[1], 100n);
      expect(once[0] - long.margin).to.be.closeTo(100n * (once[2] - long.index), 100n);
    });
  });
});

describe("HashPerp review findings: v0.2.0", function () {
  this.timeout(300_000);

  // H-1 of the first review. Difficulty follows hashrate over hours, so after hashrate moves the
  // direction of the index is public before most of the move has happened. In v0.2.0 a long that
  // opened 100 blocks after a 20% fall in hashrate, against a lone short, ended 18.4% of its
  // notional ahead. Here it has to ask a notice ahead, and the move is over when it gets in.
  describe("the trend of difficulty is public before the index has moved", function () {
    it("leaves a long that asks after hashrate falls 20% with none of the move", async function () {
      const { perp, signers, p } = await market();
      const [victim, counterparty, attacker, keeper] = signers;
      const size = 100n * UNIT;
      const short = await openAt(perp, victim, false, size, 400n, keeper);
      const long = await openAt(perp, counterparty, true, size, 400n, keeper);
      const entry = long.index;
      const notional = (size * entry) / WAD;

      // Hashrate falls 20% at block t0. Difficulty then follows the expected path of ETC's rule.
      const path = expectedPath(0.8, 3 * Number(p.noticeBlocks));
      const t0 = await blockNumber();
      const at = async (target, sends) => {
        await mineTo(t0 + BigInt(target));
        return sameBlock([() => perp.setDifficulty(scaled(path[target]), GAS), ...sends]);
      };

      // 100 blocks in, block times have made the fall plain. The attacker asks for a long.
      const margin = 3n * notional;
      await at(100, [
        () => perp.connect(attacker).requestOpen(true, size, margin, { value: margin + p.executionBounty, ...GAS }),
      ]);
      const asked = await perp.getIndex();
      const attackerId = (await perp.nextPositionId()) - 1n;
      const longAtAsk = await perp.previewEquity(long.id);

      // It becomes active a notice later, and asks to close at once.
      const active = 100 + Number(p.noticeBlocks);
      await at(active, [() => perp.connect(keeper).poke(1, GAS)]);
      expect((await perp.getPosition(attackerId)).active).to.equal(true);
      const opened = await perp.getIndex();
      await at(active + 1, [
        () => perp.connect(attacker).requestClose(attackerId, { value: p.executionBounty, ...GAS }),
      ]);
      const closing = active + 1 + Number(p.noticeBlocks);
      const [, receipt] = await at(closing, [() => perp.connect(keeper).poke(1, GAS)]);
      const [closed] = eventsOf(perp, receipt, "PositionClosed");
      expect(closed.args.id).to.equal(attackerId);
      const final = await perp.getIndex();

      // The index rose about 25% in all, and most of that after the attacker asked.
      expect(final).to.be.gt((entry * 124n) / 100n);
      expect(final - asked).to.be.gt((entry * 20n) / 100n);
      // What was left when the attacker's position became active: under a quarter of a percent.
      expect(final - opened).to.be.lt(entry / 400n);
      // The attacker shared one unit of match with the long for that remainder, and paid two
      // bounties and a notice of funding from the heavier side for it.
      const gain = (await balance(perp, attacker)) - margin;
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        const pct = (x) => `${(Number((x * 1_000_000n) / notional) / 10_000).toFixed(3)}%`;
        console.log(
          `      index: +${pct(((final - entry) * size) / WAD)} in all, +${pct(((final - asked) * size) / WAD)} after the ask, ` +
            `+${pct(((final - opened) * size) / WAD)} after the position became active; attacker ${pct(gain)} of notional`,
        );
      }
      expect(gain).to.be.lt(notional / 800n);
      // The move went to the long that was there for it, less the funding its side paid once the
      // attacker had made it the heavier one.
      expect(await perp.previewEquity(long.id)).to.be.gt(longAtAsk + ((final - asked) * size * 97n) / (100n * WAD));
      expect(await perp.previewEquity(short.id)).to.be.lt(short.margin - (notional * 24n) / 100n);
    });
  });

  // M-1 of the third review. Fees were paid to whoever was on a side when they fell due, so an
  // account that opened beside two positions leaving opposite sides in one block was paid by
  // both. There are no such fees now.
  describe("fees paid to whoever is there when they fall due", function () {
    it("pays an account beside two positions leaving opposite sides in one block nothing", async function () {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [alice, bob, attacker, keeper] = signers;
      const leavingLong = await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      const leavingShort = await openAt(perp, bob, false, 100n * UNIT, 300n, keeper);
      const beside = await openAt(perp, attacker, true, 100n * UNIT, 300n, keeper);
      await sameBlock([
        () => perp.connect(alice).requestClose(leavingLong.id, { value: p.executionBounty, ...GAS }),
        () => perp.connect(bob).requestClose(leavingShort.id, { value: p.executionBounty, ...GAS }),
      ]);
      const before = [await perp.previewEquity(beside.id), await balance(perp, attacker)];
      await mineTo((await perp.getPosition(leavingLong.id)).closeFromBlock);
      const receipt = await (await perp.connect(keeper).poke(2)).wait();
      expect(eventsOf(perp, receipt, "PositionClosed").length).to.equal(2);
      expect(await perp.previewEquity(beside.id)).to.equal(before[0]);
      expect(await balance(perp, attacker)).to.equal(before[1]);
      expect((await perp.getMarket()).longPot).to.equal(before[0]);
    });
  });

  // M-2 of the first review. One sample of difficulty stood for at most 32 blocks, so a market
  // nobody had touched fell behind and whoever called next chose how far it caught up.
  describe("an index that falls behind a quiet market", function () {
    it("settles the whole move in the first call after a long silence", async function () {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [alice, bob, keeper] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      await openAt(perp, bob, false, 100n * UNIT, 300n, keeper);
      await mine(20_000);
      const difficulty = scaled(0.7);
      const [, receipt] = await sameBlock([
        () => perp.setDifficulty(difficulty, GAS),
        () => perp.connect(keeper).poke(0, GAS),
      ]);
      const index = hashprice(blockReward(BigInt(receipt.blockNumber), p.eraLength), difficulty, p.unitHashrate);
      expect(await perp.lastIndex()).to.equal(index);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + 100n * (index - long.index), 3n);
    });
  });

  // L-1 of the second review, and the note under it: liquidation was a way out that skipped what
  // a close paid. Liquidation is still immediate, so it must not be open to a position that is
  // healthy.
  describe("liquidation as a way out", function () {
    it("gives a healthy position no way out but the notice", async function () {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [alice, bob, keeper] = signers;
      await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      const short = await openAt(perp, bob, false, 100n * UNIT, 150n, keeper);
      // The index rises 30%: the short has lost 30% of its entry notional and wants out.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 130n);
      await perp.connect(keeper).poke(0);
      const view = await perp.previewPosition(short.id);
      expect(view.liquidatable).to.equal(false);
      // It cannot be liquidated, by its owner or anyone, and cannot make itself liquidatable.
      for (const who of [bob, keeper]) {
        await expect(perp.connect(who).liquidate(short.id)).to.be.revertedWithCustomError(perp, "NotLiquidatable");
      }
      await expect(perp.connect(bob).removeMargin(short.id, 1n)).to.be.revertedWithCustomError(
        perp,
        "InsufficientMargin",
      );
      // The close it asks for happens a notice later, at the index of that block.
      await perp.connect(bob).requestClose(short.id, { value: p.executionBounty });
      const due = (await perp.getPosition(short.id)).closeFromBlock;
      expect(due).to.equal((await blockNumber()) + p.noticeBlocks);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 133n);
      await mineTo(due - 1n);
      await expect(perp.connect(keeper).poke(5)).to.not.emit(perp, "PositionClosed");
      await expect(perp.connect(keeper).poke(5)).to.emit(perp, "PositionClosed");
      expect(await balance(perp, bob)).to.be.lt(view.equity);
    });
  });
});

// What the notice does not cover, pinned as it stands so that a change which closes one of these,
// or makes it worse, shows up as a failing test. See "Known limitations" in docs/security.md.
describe("HashPerp v0.3.0: open", function () {
  this.timeout(300_000);

  describe("a request is executed at the index of the block that executes it", function () {
    it("lets whoever executes choose the block, until someone else executes first", async function () {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [alice, bob, attacker, keeper] = signers;
      await openAt(perp, alice, true, 100n * UNIT, 300n, keeper);
      await openAt(perp, bob, false, 100n * UNIT, 300n, keeper);
      const requested = await request(perp, attacker, false, 100n * UNIT);
      await mineTo(requested.activeFromBlock);
      const due = await perp.getIndex();
      const snapshot = await takeSnapshot();

      // In a market nobody else touches, the requester can let the request sit and execute it
      // in a block it likes better: here, 200 blocks on, after the index has risen 1%.
      await mine(200);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 101n);
      let receipt = await (await perp.connect(attacker).poke(1)).wait();
      let [opened] = eventsOf(perp, receipt, "PositionOpened");
      expect(opened.args.index).to.be.gt((due * 1009n) / 1000n);
      await snapshot.restore();

      // Anyone can take that choice away, and is paid the bounty for it.
      const before = await balance(perp, keeper);
      receipt = await (await perp.connect(keeper).poke(1)).wait();
      [opened] = eventsOf(perp, receipt, "PositionOpened");
      expect(BigInt(receipt.blockNumber)).to.equal(requested.activeFromBlock);
      expect(opened.args.index).to.equal(due);
      expect((await balance(perp, keeper)) - before).to.equal(p.executionBounty);
    });
  });
});

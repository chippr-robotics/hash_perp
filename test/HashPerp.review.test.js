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

// The deployment's parameters with readings unpaid, as every version replayed here had them: a
// reading bounty credits whoever calls first in a bucket, and the figures below are what the
// index, the notice and the queue do to a position, to the wei, with nothing else in them.
// Paid readings have their own tests in HashPerp.readings.test.js.
const ETC = { ...loadParams("etc"), readingBounty: 0n };
const { expectedPath } = require("./etc-difficulty");

// The findings of the adversarial reviews of v0.1.0 and v0.2.0 (docs/security.md), replayed
// against this version with the parameters in scripts/deploy/params/etc.json. Each test sets up
// the attack the review demonstrated and requires that it no longer pays. Where a review measured
// a figure, the test says what it was.

// The reviews of v0.1.0 to v0.3.0 were of an index at one block's difficulty and a notice of
// 6,600 blocks. Their replays keep both, so that what they pin about the queue, the notice and
// liquidation is still what the review saw. The index of v0.4.0 has its own section at the end.
const ONE_BLOCK = { noticeBlocks: 6_600n, readingBlocks: 1n, windowReadings: 1n, minReadings: 1n };

async function market(overrides = {}) {
  const signers = (await ethers.getSigners()).slice(0, 6);
  for (const s of signers) await setBalance(s.address, 10n ** 27n);
  const perp = await deployPerp({ ...ETC, ...ONE_BLOCK, ...overrides });
  return { perp, signers, p: await paramsOf(perp) };
}

const blockNumber = async () => BigInt(await ethers.provider.getBlockNumber());
const balance = (perp, who) => perp.marginBalance(who.address);
const GAS = { gasLimit: 2_000_000n };

/** Sends several transactions and mines them in one block, in the order given. */
async function sameBlock(sends, { mayRevert = false } = {}) {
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
  if (!mayRevert) for (const r of receipts) expect(r.status).to.equal(1);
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

// Mean of ln(difficulty), less its daily mean, by UTC hour, from a month of ETC headers (blocks
// 25,783,750 to 25,983,750): hashrate follows the hour of the day.
const BY_HOUR = [
  0.01817, 0.02226, 0.01916, 0.01733, 0.01145, 0.0099, 0.00965, 0.01148, 0.01078, 0.00735, 0.00525, 0.00293, 0.00114,
  -0.0015, -0.00166, -0.00424, -0.01447, -0.02404, -0.03369, -0.02924, -0.01634, -0.00238, 0.00679, 0.01342,
];
const DAY = 6400; // blocks in 24 hours at the chain's 13.5 s
const atHour = (hour, day) => day * DAY + Math.round((hour * DAY) / 24);
/** Difficulty, as a multiple of the default, `offset` blocks after 00 UTC of day 0. */
function profile(offset) {
  const hours = ((offset % DAY) * 24) / DAY;
  const [a, b] = [BY_HOUR[Math.floor(hours) % 24], BY_HOUR[(Math.floor(hours) + 1) % 24]];
  return Math.exp(a + (b - a) * (hours - Math.floor(hours)));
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
      const notice = ONE_BLOCK.noticeBlocks;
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
// The review of v0.3.0 as first written, in which a liquidation removed a position at once.
describe("HashPerp review findings: v0.3.0", function () {
  this.timeout(600_000);

  // Finding 1. A long and a short of equal size, held by one owner, are no position at all, and
  // the short can be brought next to its maintenance line for nothing by taking margin out while
  // the index is low. When hashrate then fell, the short crossed the line within a hundred
  // blocks, its owner liquidated it, and the pair was a long for the rest of the move without
  // having given notice: 11.5% of a leg's notional on a 20% fall of hashrate, taken from the
  // longs that were there. A liquidation now gives notice and removes nothing.
  describe("a liquidation is not a way out on the day", function () {
    async function run(liquidatedByKeeper) {
      const { perp, signers, p } = await market();
      const [honest, hedger, attacker, second, keeper] = signers;
      const size = 500n * UNIT;
      const long = await openAt(perp, honest, true, size, 300n, keeper);
      await openAt(perp, hedger, false, size, 400n, keeper);
      const entry = await perp.getIndex();
      const notional = (size * entry) / WAD;
      // Both legs become active in one block, so the pair is never a position.
      const margin = (notional * 150n) / 100n + 10n ** 12n;
      const legLong = await request(perp, attacker, true, size, { margin });
      const legShort = await request(perp, attacker, false, size, { margin });
      await mineTo(legShort.activeFromBlock);
      await perp.connect(keeper).poke(5);
      const paidIn = legLong.margin + legShort.margin + 2n * p.executionBounty;
      const equityOf = (id) => perp.previewEquity(id).catch(() => 0n);
      const worth = async () =>
        (await balance(perp, attacker)) +
        (await balance(perp, second)) +
        (await equityOf(legLong.id)) +
        (await equityOf(legShort.id));

      // The index spends a while 25% lower. The short leg has gained, and its owner takes its
      // margin down to 150% of notional there. Back at the old index that is 87.5%.
      await mine(1000);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 4n) / 3n);
      await perp.connect(keeper).poke(0);
      const low = await perp.previewPosition(legShort.id);
      const required = ((low.notional + 1n) * p.initialMarginRatio) / WAD + 2n;
      await perp.connect(attacker).removeMargin(legShort.id, low.equity - required);
      await mine(1000);
      await perp.setDifficulty(DEFAULT_DIFFICULTY);
      await perp.connect(keeper).poke(0);
      expect(await perp.getIndex()).to.equal(entry);
      const armed = await perp.previewPosition(legShort.id);
      expect((armed.equity * 1000n) / armed.notional).to.equal(875n);
      expect(armed.liquidatable).to.equal(false);
      const before = (await worth()) - paidIn;
      expect(before).to.be.closeTo(0n, notional / 500n);
      const honestBefore = await perp.previewEquity(long.id);

      // Hashrate falls 20%, and difficulty follows the expected path of ETC's rule.
      const horizon = Number(p.noticeBlocks) + 600;
      const path = expectedPath(0.8, horizon);
      const t0 = await blockNumber();
      const at = async (target, sends = []) => {
        await mineTo(t0 + BigInt(target));
        return sameBlock([() => perp.setDifficulty(scaled(path[target]), GAS), ...sends]);
      };
      let knock = null;
      for (let i = 5; i < 300 && knock === null; i += 5) {
        await at(i, [() => perp.connect(keeper).poke(0, GAS)]);
        if ((await perp.previewPosition(legShort.id)).liquidatable) {
          // The first block it can be: liquidated, and the long leg asked to close with it.
          await at(i + 1, [
            () => perp.connect(liquidatedByKeeper ? keeper : second).liquidate(legShort.id, GAS),
            () => perp.connect(attacker).requestClose(legLong.id, { value: p.executionBounty, ...GAS }),
          ]);
          knock = i + 1;
        }
      }
      expect(knock, "the short leg crossed its maintenance line").to.be.lt(200);
      const atKnock = await perp.getIndex();
      // The short leg is still there, still exposed, with its close a notice away.
      const leg = await perp.previewPosition(legShort.id);
      expect(leg.position.active).to.equal(true);
      expect(leg.effectiveSize).to.equal(size);
      expect(leg.position.closeFromBlock).to.equal(t0 + BigInt(knock) + p.noticeBlocks);

      for (let i = knock + 200; i < knock + Number(p.noticeBlocks); i += 200) await at(i);
      await at(knock + Number(p.noticeBlocks), [() => perp.connect(keeper).poke(5, GAS)]);
      expect(await perp.positionCount()).to.equal(2);
      const final = await perp.getIndex();
      return {
        notional,
        gain: (await worth()) - paidIn - before,
        honestGain: (await perp.previewEquity(long.id)) - honestBefore,
        move: ((final - entry) * size) / WAD,
        afterKnock: ((final - atKnock) * size) / WAD,
      };
    }

    it("leaves the pair flat when its owner liquidates the short leg as the trend begins", async function () {
      const { notional, gain, honestGain, move, afterKnock } = await run(false);
      // Most of a 25% move was still to come when the short leg crossed its line.
      expect(move).to.be.gt((notional * 24n) / 100n);
      expect(afterKnock).to.be.gt((notional * 22n) / 100n);
      // The pair made nothing of it: the penalty came back to its owner, the bounties did not.
      expect(gain).to.be.lte(0n);
      expect(gain).to.be.gt(-notional / 1000n);
      // And the long that was there was paid for the move, less a day's funding from the
      // heavier side once the pair's long leg had no short leg beside it.
      expect(honestGain).to.be.gt((move * 97n) / 100n);
    });

    it("costs the pair the penalty when anyone else liquidates it first", async function () {
      const { notional, gain } = await run(true);
      expect(gain).to.be.lt((-notional * 5n) / 100n);
      expect(gain).to.be.gt((-notional * 6n) / 100n);
    });
  });

  // Finding of the review of that fix. Giving notice took the penalty and the price of the
  // request out of the position without asking where that left it. A position within the penalty
  // of its close-out margin was below the margin afterwards, so a second call in the same block
  // removed it: two penalties for any liquidator, and for an owner with a second account a way
  // out on the day from 30% of notional and not 25%. The bounty for a notice is now what the
  // position holds above its close-out margin, when that is less than the penalty.
  describe("a notice does not make a position removable", function () {
    for (const multiple of [1.5, 1.93, 1.96, 1.999]) {
      it(`leaves a short given notice at ${multiple} times its entry index at or above its close-out margin`, async function () {
        const { perp, signers, p } = await market();
        const [honest, owner, second, keeper] = signers;
        const size = 500n * UNIT;
        await openAt(perp, honest, true, size, 300n, keeper);
        const short = await openAt(perp, owner, false, size, 150n, keeper);
        await mine(50);
        await perp.setDifficulty(scaled(1 / multiple));
        await perp.connect(keeper).poke(0);

        const view = await perp.previewPosition(short.id);
        const line = (view.notional * p.closeoutMarginRatio) / WAD;
        const penalty = (view.notional * p.liquidationPenaltyRatio) / WAD;
        expect(view.liquidatable).to.equal(true);
        expect(view.closeout).to.equal(false);
        const spare = view.equity - line - p.executionBounty;
        const bounty = spare < penalty ? spare : penalty;
        expect(bounty < penalty).to.equal(multiple > 1.9);

        // Two calls in one block, the second from the owner's other account.
        const before = await balance(perp, keeper);
        const [first, again] = await sameBlock(
          [() => perp.connect(keeper).liquidate(short.id, GAS), () => perp.connect(second).liquidate(short.id, GAS)],
          { mayRevert: true },
        );
        expect(first.status).to.equal(1);
        expect(again.status).to.equal(0);
        expect((await balance(perp, keeper)) - before).to.equal(bounty);
        expect(await balance(perp, second)).to.equal(0n);
        const after = await perp.previewPosition(short.id);
        expect(after.equity).to.equal(view.equity - bounty - p.executionBounty);
        expect(after.equity).to.be.gte(line);
        expect(after.effectiveSize).to.equal(size);
        expect(after.liquidatable).to.equal(false);
        await expect(perp.connect(second).liquidate(short.id)).to.be.revertedWithCustomError(
          perp,
          "CloseAlreadyRequested",
        );
      });
    }
  });
});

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

  // Review of v0.3.0, finding 1. A loss is charged to a side when the position that made it is
  // removed, by size, to whoever is on the side then. Liquidation at maintenance is what keeps
  // losses from outliving their margin, and it is paid; these tests pin what happens without it.
  // What is left of v0.3.0's finding 1. A position is still removed at once below its close-out
  // margin, and for a short at the initial margin that is where the index has doubled. If
  // hashrate collapses far enough for the index to pass that point while difficulty is still
  // catching up, the pair's short leg goes there and the pair is a long for what remains. It needs
  // the index to double from the lowest level at which the short leg held only its initial
  // margin: here hashrate halves in one step after the leg was set at an index 25% lower.
  describe("a collapse of hashrate closes out the short leg of a pair while the index is still moving", function () {
    it("pays the pair a fifth of a leg's notional and more when hashrate halves, out of the longs' gain", async function () {
      const { perp, signers, p } = await market();
      const [honest, hedger, attacker, second, keeper] = signers;
      const size = 500n * UNIT;
      const long = await openAt(perp, honest, true, size, 300n, keeper);
      await openAt(perp, hedger, false, size, 600n, keeper);
      const entry = await perp.getIndex();
      const notional = (size * entry) / WAD;
      const margin = (notional * 150n) / 100n + 10n ** 12n;
      const legLong = await request(perp, attacker, true, size, { margin });
      const legShort = await request(perp, attacker, false, size, { margin });
      await mineTo(legShort.activeFromBlock);
      await perp.connect(keeper).poke(5);
      const paidIn = 2n * margin + 2n * p.executionBounty;
      const equityOf = (id) => perp.previewEquity(id).catch(() => 0n);
      const worth = async () =>
        (await balance(perp, attacker)) +
        (await balance(perp, second)) +
        (await equityOf(legLong.id)) +
        (await equityOf(legShort.id));

      await mine(1000);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 4n) / 3n);
      await perp.connect(keeper).poke(0);
      const low = await perp.previewPosition(legShort.id);
      const required = ((low.notional + 1n) * p.initialMarginRatio) / WAD + 2n;
      await perp.connect(attacker).removeMargin(legShort.id, low.equity - required);
      await mine(1000);
      await perp.setDifficulty(DEFAULT_DIFFICULTY);
      await perp.connect(keeper).poke(0);
      const before = (await worth()) - paidIn;
      const honestBefore = await perp.previewEquity(long.id);

      // Hashrate halves. The owner's other account gives notice for the short leg in the first
      // block it can, so the penalty stays with the owner.
      const horizon = 3000;
      const path = expectedPath(0.5, horizon);
      const t0 = await blockNumber();
      const at = async (target, sends = []) => {
        await mineTo(t0 + BigInt(target));
        return sameBlock([() => perp.setDifficulty(scaled(path[target]), GAS), ...sends]);
      };
      let noticed = null;
      let removed = null;
      let atRemoval = 0n;
      for (let i = 10; i < horizon; i += 10) {
        await at(i, [() => perp.connect(keeper).poke(0, GAS)]);
        if (removed !== null) continue;
        const leg = await perp.previewPosition(legShort.id);
        if (leg.closeout) {
          // The close-out line, about 870 blocks into a notice of 6,600: removed by its owner.
          await at(i + 1, [() => perp.connect(second).liquidate(legShort.id, GAS)]);
          removed = i + 1;
          atRemoval = await perp.getIndex();
        } else if (leg.liquidatable && noticed === null) {
          await at(i + 1, [() => perp.connect(second).liquidate(legShort.id, GAS)]);
          noticed = i + 1;
        }
      }
      const final = await perp.getIndex();
      expect(noticed, "notice was given first").to.be.lt(100);
      expect(removed, "the short leg was closed out").to.be.within(500, 1500);
      expect(removed).to.be.lt(noticed + Number(p.noticeBlocks));
      // The index was 46% up when the leg went, and 88% up 3,000 blocks in, on its way to 100%.
      expect(atRemoval).to.be.gt((entry * 145n) / 100n);
      expect(final).to.be.gt((entry * 185n) / 100n);
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        const pct = (x) => `${(Number((x * 1_000_000n) / notional) / 10_000).toFixed(2)}%`;
        console.log(
          `      notice at block ${noticed}, closed out at ${removed}; pair ${pct((await worth()) - paidIn - before)}, ` +
            `long that was there ${pct((await perp.previewEquity(long.id)) - honestBefore)} of a leg's notional`,
        );
      }
      // The pair, flat until then, shares the rest of the move with the long that was there.
      const gain = (await worth()) - paidIn - before;
      const honestGain = (await perp.previewEquity(long.id)) - honestBefore;
      expect(gain).to.be.gt((notional * 15n) / 100n);
      expect(gain).to.be.lt((notional * 30n) / 100n);
      expect(honestGain).to.be.lt((notional * 80n) / 100n);
    });
  });

  // Found when the model behind the notice was checked against the chain. A month of ETC headers
  // (blocks 25,783,750 to 25,983,750) shows difficulty following the hour of the day: 2.2% above
  // its daily mean at 01 UTC and 3.4% below it at 18 UTC, many standard errors apart. That is
  // known a notice ahead, and a year ahead. A long that asks a day before to open at 01 UTC, and
  // asks at 17 UTC to close a notice later at 18 UTC the next day, holds across the rise of the
  // index and takes it from whoever is matched. This is the index of one block, as v0.3.0 had
  // it; the same trade against the index of v0.4.0 is in the last section.
  describe("difficulty follows the hour of the day, and a notice does not hide the hour", function () {
    async function run(traderSize) {
      const { perp, signers, p } = await market();
      const [standing, hedger, trader, keeper] = signers;
      const size = 500n * UNIT;
      const long = await openAt(perp, standing, true, size, 300n, keeper);
      await openAt(perp, hedger, false, size, 300n, keeper);
      const notice = Number(p.noticeBlocks);
      const opens = atHour(1, 2);
      const closes = atHour(18, 3);
      const asks = { [opens - notice]: "open", [closes - notice]: "close" };
      const marks = new Set([opens, closes, ...Object.keys(asks).map(Number)]);
      for (let offset = 0; offset <= closes; offset += 100) marks.add(offset);

      const t0 = (await blockNumber()) + 1n;
      let id = null;
      let margin = 0n;
      const seen = {};
      for (const offset of [...marks].sort((x, y) => x - y)) {
        await mineTo(t0 + BigInt(offset));
        const sends = [() => perp.setDifficulty(scaled(profile(offset)), GAS)];
        if (traderSize !== 0n && asks[offset] === "open") {
          // Three times the notional now: the trade does not depend on leverage.
          margin = 3n * ((traderSize * (await perp.getIndex())) / WAD);
          sends.push(() =>
            perp.connect(trader).requestOpen(true, traderSize, margin, { value: margin + p.executionBounty, ...GAS }),
          );
          id = await perp.nextPositionId();
        } else if (traderSize !== 0n && asks[offset] === "close") {
          sends.push(() => perp.connect(trader).requestClose(id, { value: p.executionBounty, ...GAS }));
        } else {
          sends.push(() => perp.connect(keeper).poke(5, GAS));
        }
        await sameBlock(sends);
        if (offset === opens || offset === closes) {
          seen[offset] = { index: await perp.getIndex(), long: await perp.previewEquity(long.id) };
        }
      }
      if (traderSize !== 0n) expect(await perp.positionCount()).to.equal(2);
      const entry = seen[opens].index;
      return {
        move: seen[closes].index - entry,
        entry,
        standing: seen[closes].long - seen[opens].long,
        trader: traderSize === 0n ? 0n : (await balance(perp, trader)) - margin,
        notional: (traderSize * entry) / WAD,
        standingNotional: (size * entry) / WAD,
      };
    }

    it("pays a long timed to the hour 5% of its notional in 41 hours, out of the long that was there", async function () {
      const alone = await run(0n);
      const small = await run(50n * UNIT);
      const equal = await run(500n * UNIT);
      const pct = (x, of) => `${(Number((x * 1_000_000n) / of) / 10_000).toFixed(2)}%`;
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        console.log(
          `      index 01 UTC to 18 UTC the next day: +${pct(alone.move, alone.entry)}; trader of 50 units ${pct(small.trader, small.notional)}, ` +
            `of 500 units ${pct(equal.trader, equal.notional)} of its notional; the long that was there ` +
            `${pct(alone.standing, alone.standingNotional)} alone, ${pct(equal.standing, equal.standingNotional)} beside 500 units`,
        );
      }
      // The index rises 5.7% between those hours every day in this profile.
      expect(alone.move).to.be.gt((alone.entry * 55n) / 1000n);
      // A small position collects nearly all of it, less the funding the heavier side pays.
      expect(small.trader).to.be.gt((small.notional * 45n) / 1000n);
      // One as large as the long that was there splits the move with it.
      expect(equal.trader).to.be.gt((equal.notional * 2n) / 100n);
      expect(alone.standing - equal.standing).to.be.gt((equal.standingNotional * 2n) / 100n);
    });
  });

  describe("a position left under water is charged to its side when it goes", function () {
    // A thin short of 1,000 units and a well margined one of 100, against a long of 1,100. A
    // third account has asked for a short of 200. The index then triples and nobody liquidates:
    // the thin short is 500 entry-index units under water, the short pot holds 300.
    async function underWater() {
      const { perp, signers, p } = await market({ fundingK: 0n });
      const [owner, entrant, keeper, other] = signers;
      const start = await perp.getIndex();
      const unit = (UNIT * start) / WAD;
      await openAt(perp, other, true, 1100n * UNIT, 400n, keeper);
      const thin = await openAt(perp, owner, false, 1000n * UNIT, 150n, keeper);
      const fat = await openAt(perp, owner, false, 100n * UNIT, 1000n, keeper);
      const asked = await request(perp, entrant, false, 200n * UNIT, { margin: 400n * unit });
      await mine(100);
      await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
      await perp.connect(keeper).poke(0);
      expect(await perp.previewEquity(thin.id)).to.be.closeTo(-500n * unit, unit);
      expect((await perp.getMarket()).shortPot).to.be.closeTo(300n * unit, unit);
      // The entrant keeps its waiting position at twice its notional at the new index.
      const index = await perp.getIndex();
      const topUp = (200n * UNIT * index * 2n) / WAD - asked.margin;
      await perp.connect(entrant).addMargin(asked.id, topUp, { value: topUp });
      return { perp, p, owner, entrant, keeper, thin, fat, asked, unit, index, margin: asked.margin + topUp };
    }

    it("charges a position that became active after the loss, unless the loss is realised first", async function () {
      const { perp, p, owner, keeper, thin, asked, unit, index, margin } = await underWater();
      const penalty = penaltyOf(1000n * UNIT, index, p);
      const snapshot = await takeSnapshot();
      await mineTo(asked.activeFromBlock);

      // The owner liquidates its own thin short in the block the entrant's request falls due.
      // The call makes the entrant active first. Shortfall and bounty, 650 units, are spread
      // over the 300 units of size left: the entrant carries two thirds of a loss that was
      // complete before it had a position, and the owner is credited the bounty.
      const before = await balance(perp, owner);
      await perp.connect(owner).liquidate(thin.id);
      expect((await balance(perp, owner)) - before).to.equal(penalty + p.executionBounty);
      const charged = margin - (await perp.previewEquity(asked.id));
      expect(charged).to.be.closeTo((650n * unit * 2n) / 3n, unit);
      expect(charged).to.be.gt((margin * 35n) / 100n);
      await snapshot.restore();

      // Anyone who removes the thin short before that block is paid the same bounty, and the
      // entrant then starts with all of its margin. The entrant can do this itself.
      const keeperBefore = await balance(perp, keeper);
      await perp.connect(keeper).liquidate(thin.id);
      expect((await balance(perp, keeper)) - keeperBefore).to.be.gt(0n);
      await mineTo(asked.activeFromBlock);
      await perp.connect(keeper).poke(1);
      expect((await perp.getPosition(asked.id)).active).to.equal(true);
      expect(await perp.previewEquity(asked.id)).to.equal(margin);
    });

    it("pays nobody to remove a position once its side's pot is empty, and still matches it", async function () {
      const { perp, signers } = await market({ fundingK: 0n });
      const [alice, bob, keeper] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 400n, keeper);
      const short = await openAt(perp, bob, false, 100n * UNIT, 150n, keeper);
      const notional = (100n * UNIT * long.index) / WAD;

      // The index rises to 2.6 times: the short has lost all it posted and the short pot is empty.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 260n);
      await perp.connect(keeper).poke(0);
      expect((await perp.getMarket()).shortPot).to.equal(0n);
      expect((await perp.previewPosition(short.id)).liquidatable).to.equal(true);
      expect(await perp.connect(keeper).liquidate.staticCall(short.id)).to.equal(0n);

      // Left in place, it has nothing more to lose and everything to regain: on a round trip to
      // 3.2 times and back the long gains nothing on the way up and pays 60% of its entry
      // notional on the way down.
      const snapshot = await takeSnapshot();
      const before = await perp.previewEquity(long.id);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 320n);
      await perp.connect(keeper).poke(0);
      expect(await perp.previewEquity(long.id)).to.equal(before);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 260n);
      await perp.connect(keeper).poke(0);
      expect(before - (await perp.previewEquity(long.id))).to.be.closeTo((notional * 60n) / 100n, notional / 1000n);
      await snapshot.restore();

      // The long is the one with a reason to remove it, and can: it is then unmatched and the
      // same round trip costs it nothing.
      await perp.connect(alice).liquidate(short.id);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 320n);
      await perp.connect(keeper).poke(0);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 260n);
      await perp.connect(keeper).poke(0);
      expect(await perp.previewEquity(long.id)).to.equal(before);
    });
  });
});

// The index of v0.4.0, at the parameters in scripts/deploy/params/etc.json: the mean of one over
// difficulty across the last 32 buckets of 200 blocks, about a day, with a notice of 13,200.
describe("HashPerp v0.4.0: the index is the mean of a day of readings", function () {
  this.timeout(900_000);

  async function etc() {
    const signers = (await ethers.getSigners()).slice(0, 6);
    for (const s of signers) await setBalance(s.address, 10n ** 27n);
    const perp = await deployPerp(ETC);
    // Offsets are counted from the first block of a bucket, so that every run reads the same
    // blocks of the day.
    const t0 = (((await blockNumber()) + 1n) / 200n + 1n) * 200n;
    return { perp, signers, p: await paramsOf(perp), t0 };
  }

  /**
   * Walks the chain from `from` to `to`, in blocks after `t0`. At every hundredth block, and at
   * every block that has an event, difficulty is set to `difficulty(offset)` and a call is made
   * in the same block: the event, or a keeper's poke. Every bucket of 200 blocks gets its reading.
   */
  async function walk({ perp, t0, keeper }, from, to, difficulty, events = {}, each = null) {
    // An event with no call of its own is a block the keeper calls in.
    const marks = new Set(
      Object.keys(events)
        .map(Number)
        .filter((o) => o >= from && o <= to),
    );
    marks.add(to);
    for (let o = Math.ceil(from / 100) * 100; o <= to; o += 100) marks.add(o);
    for (const o of [...marks].sort((a, b) => a - b)) {
      await mineTo(t0 + BigInt(o));
      const send = events[o] ?? (() => perp.connect(keeper).poke(5, GAS));
      const [, receipt] = await sameBlock([() => perp.setDifficulty(scaled(difficulty(o)), GAS), send]);
      if (each) await each(o, receipt);
    }
  }

  const pct = (x, of, digits = 2) => `${(Number((x * 10_000_000n) / of) / 100_000).toFixed(digits)}%`;

  describe("the hour of the day", function () {
    // The trade of the section above, against this index. A position cannot ask to close before
    // it is active, so it is held a notice at least: opened at 01 UTC, closed at 18 UTC two
    // days later, across the same rise of the block's own index.
    async function run(traderSize) {
      const market = await etc();
      const { perp, signers, p } = market;
      const [standing, hedger, trader, keeper] = signers;
      market.keeper = keeper;
      const notice = Number(p.noticeBlocks);
      const size = 500n * UNIT;

      // A day of readings before anything can be asked.
      await walk(market, 0, DAY, profile);
      expect((await perp.getMarket()).ready).to.equal(true);
      const start = await perp.getIndex();
      const margin = (who) => 3n * ((who * start) / WAD);
      const ask = (who, isLong, amount) => () =>
        perp
          .connect(who)
          .requestOpen(isLong, amount, margin(amount), { value: margin(amount) + p.executionBounty, ...GAS });
      const opens = atHour(1, 4);
      const closes = atHour(18, 6);
      const events = {
        [DAY + 10]: ask(standing, true, size),
        [DAY + 20]: ask(hedger, false, size),
        [opens]: undefined,
        [closes]: undefined,
      };
      if (traderSize !== 0n) {
        events[opens - notice] = ask(trader, true, traderSize);
        events[closes - notice] = () => perp.connect(trader).requestClose(3n, { value: p.executionBounty, ...GAS });
      }
      const seen = {};
      const spot = [];
      await walk(market, DAY + 1, closes, profile, events, async (o) => {
        if (o === opens || o === closes) {
          const view = await perp.getMarket();
          seen[o] = { index: view.index, spot: view.spotIndex, long: await perp.previewEquity(1n) };
        }
        if (o > opens) spot.push((await perp.getMarket()).index);
      });
      expect(closes - notice).to.be.gte(opens);
      expect(await perp.positionCount()).to.equal(2);
      const entry = seen[opens].index;
      const range = spot.reduce((a, x) => (x > a ? x : a), 0n) - spot.reduce((a, x) => (x < a ? x : a), 2n ** 255n);
      return {
        entry,
        move: seen[closes].index - entry,
        spotMove: seen[closes].spot - seen[opens].spot,
        range,
        standing: seen[closes].long - seen[opens].long,
        trader: traderSize === 0n ? 0n : (await balance(perp, trader)) - margin(traderSize),
        notional: (traderSize * entry) / WAD,
        standingNotional: (size * entry) / WAD,
      };
    }

    it("pays a position timed to the hour nothing: it pays funding for having tried", async function () {
      const alone = await run(0n);
      const small = await run(50n * UNIT);
      const equal = await run(500n * UNIT);
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        console.log(
          `      01 UTC to 18 UTC two days later: one block's index +${pct(alone.spotMove, alone.entry)}, the mean ` +
            `${pct(alone.move, alone.entry, 4)} (range over the hold ${pct(alone.range, alone.entry, 4)}); trader of 50 units ` +
            `${pct(small.trader, small.notional)}, of 500 units ${pct(equal.trader, equal.notional)} of its notional; the long ` +
            `that was there ${pct(alone.standing, alone.standingNotional)} alone, ` +
            `${pct(equal.standing, equal.standingNotional)} beside 500 units`,
        );
      }
      // The index of one block still rises 5.7% between those hours.
      expect(alone.spotMove).to.be.gt((alone.entry * 55n) / 1000n);
      // The mean of a day does not move with the hour at all: not between those blocks, and not
      // at any block between them.
      expect(alone.range).to.be.lt(alone.entry / 10_000n);
      // The timed long made its side the heavier one and paid funding for it. In v0.3.0 it took
      // 5.1% of its notional, or 2.5% at this size.
      expect(small.trader).to.be.lt(0n);
      expect(small.trader).to.be.gt(-small.notional / 100n);
      expect(equal.trader).to.be.lt(0n);
      expect(equal.trader).to.be.gt((-equal.notional * 3n) / 100n);
      // The long that was there loses nothing to it but the same funding, which the shorts get.
      expect(alone.standing).to.be.closeTo(0n, alone.standingNotional / 10_000n);
      expect(equal.standing).to.be.gt((-equal.standingNotional * 3n) / 100n);
    });
  });

  describe("the trend of difficulty, and the mean's own lag", function () {
    it("leaves a long that asks after hashrate falls 20% with none of the move", async function () {
      const market = await etc();
      const { perp, signers, p } = market;
      const [victim, counterparty, attacker, keeper] = signers;
      market.keeper = keeper;
      const notice = Number(p.noticeBlocks);
      const size = 100n * UNIT;

      await walk(market, 0, DAY, () => 1);
      const entry = await perp.getIndex();
      const notional = (size * entry) / WAD;
      const margin = 4n * notional;
      const ask = (who, isLong) => () =>
        perp.connect(who).requestOpen(isLong, size, margin, { value: margin + p.executionBounty, ...GAS });

      // Hashrate falls 20% at block `fall`, after the two that hold through are active.
      // Difficulty then follows the expected path of ETC's rule.
      const fall = DAY + 200 + notice;
      const path = expectedPath(0.8, 2 * notice + 400);
      const difficulty = (o) => (o < fall ? 1 : path[o - fall]);
      // 100 blocks in, block times have made the fall plain. The attacker asks for a long, and
      // asks to close as soon as it is active.
      const active = fall + 100 + notice;
      const closing = active + 1 + notice;
      const events = {
        [DAY + 10]: ask(victim, false),
        [DAY + 20]: ask(counterparty, true),
        [fall + 100]: ask(attacker, true),
        [active + 1]: () => perp.connect(attacker).requestClose(3n, { value: p.executionBounty, ...GAS }),
        [closing]: undefined,
      };
      const seen = {};
      await walk(market, DAY + 1, closing, difficulty, events, async (o) => {
        if ([fall + 100, active, closing].includes(o)) {
          const view = await perp.getMarket();
          seen[o] = { index: view.index, spot: view.spotIndex };
        }
      });
      const asked = seen[fall + 100];
      const opened = seen[active];
      const final = seen[closing];
      expect(await perp.positionCount()).to.equal(2);

      // The index rose 25% in all. When the attacker asked, one block's index had started and
      // the mean had not: all of the move was still to come.
      expect(final.index).to.be.gt((entry * 1249n) / 1000n);
      expect(asked.spot).to.be.gt((entry * 1005n) / 1000n);
      expect(asked.index).to.be.lt((entry * 1001n) / 1000n);
      // What was left when its position became active: a twentieth of a percent.
      expect(final.index - opened.index).to.be.lt(entry / 2000n);
      const gain = (await balance(perp, attacker)) - margin;
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        console.log(
          `      index +${pct(final.index - entry, entry)} in all, +${pct(final.index - asked.index, entry)} after the ask, ` +
            `+${pct(final.index - opened.index, entry, 4)} after the position became active; attacker ` +
            `${pct(gain, notional, 3)} of notional`,
        );
      }
      // For that remainder it paid two bounties and a notice of funding from the heavier side.
      expect(gain).to.be.lt(0n);
    });

    it("needs the notice to be longer than the window: with one of 6,600 blocks the long is paid", async function () {
      // The same, with the notice v0.3.0 had. The mean is still a day behind when the position
      // becomes active, and what is left of the move is there to take.
      const signers = (await ethers.getSigners()).slice(0, 6);
      for (const s of signers) await setBalance(s.address, 10n ** 27n);
      const perp = await deployPerp({ ...ETC, noticeBlocks: 6_600n });
      const market = { perp, signers, p: await paramsOf(perp), t0: (await blockNumber()) + 1n, keeper: signers[3] };
      const [victim, counterparty, attacker] = signers;
      const { p } = market;
      const notice = 6_600;
      const size = 100n * UNIT;
      await walk(market, 0, DAY, () => 1);
      const entry = await perp.getIndex();
      const notional = (size * entry) / WAD;
      const margin = 4n * notional;
      const ask = (who, isLong) => () =>
        perp.connect(who).requestOpen(isLong, size, margin, { value: margin + p.executionBounty, ...GAS });
      const fall = DAY + 200 + notice;
      const path = expectedPath(0.8, 4 * notice);
      const active = fall + 100 + notice;
      const closing = active + 1 + notice;
      const events = {
        [DAY + 10]: ask(victim, false),
        [DAY + 20]: ask(counterparty, true),
        [fall + 100]: ask(attacker, true),
        [active + 1]: () => perp.connect(attacker).requestClose(3n, { value: p.executionBounty, ...GAS }),
      };
      await walk(market, DAY + 1, closing, (o) => (o < fall ? 1 : path[o - fall]), events);
      const gain = (await balance(perp, attacker)) - margin;
      if (process.env.HASHPERP_REVIEW_VERBOSE) console.log(`      attacker ${pct(gain, notional)} of notional`);
      expect(gain).to.be.gt(notional / 100n);
    });
  });

  describe("a miner that stops", function () {
    it("moves the mean by two percent where it moves one block's index by eight", async function () {
      const market = await etc();
      const { perp, signers } = market;
      market.keeper = signers[3];
      await walk(market, 0, DAY, () => 1);
      const entry = await perp.getIndex();

      // 30% of hashrate stops for 300 blocks and comes back.
      const stop = DAY + 200;
      const down = expectedPath(0.7, 300);
      const low = down[300];
      const back = expectedPath(1 / low, 3 * DAY);
      const difficulty = (o) => (o < stop ? 1 : o <= stop + 300 ? down[o - stop] : low * back[o - stop - 300]);
      let [mean, spot] = [0n, 0n];
      await walk(market, DAY + 1, stop + 2 * DAY, difficulty, {}, async () => {
        const view = await perp.getMarket();
        if (view.index - entry > mean) mean = view.index - entry;
        if (view.spotIndex - entry > spot) spot = view.spotIndex - entry;
      });
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        console.log(`      most the index rose: one block's ${pct(spot, entry)}, the mean ${pct(mean, entry)}`);
      }
      // Difficulty is back within a day, and so is the mean: the readings taken while it was
      // low stay in the window that long.
      expect(spot).to.be.gt((entry * 8n) / 100n);
      expect(mean).to.be.gt((entry * 15n) / 1000n);
      expect(mean).to.be.lt((entry * 25n) / 1000n);
    });
  });

  describe("who takes the readings", function () {
    // The mean is of the readings that were taken. With one party calling, that party chooses
    // which buckets have one, down to the 24 of 32 an index needs.
    async function meanOf(reads) {
      const market = await etc();
      const { perp, signers } = market;
      market.keeper = signers[3];
      const [, , attacker] = signers;
      let taken = 0;
      let refused = 0;
      const { t0 } = market;
      for (let o = 0; o <= 3 * DAY; o += 100) {
        const first = (t0 + BigInt(o)) % 200n < 100n;
        const hour = ((o % DAY) * 24) / DAY;
        const who = reads(first, hour);
        if (!who) continue;
        await mineTo(t0 + BigInt(o));
        const [, receipt] = await sameBlock([
          () => perp.setDifficulty(scaled(profile(o)), GAS),
          () => perp.connect(who === "attacker" ? attacker : market.keeper).poke(0, GAS),
        ]);
        const read = eventsOf(perp, receipt, "DifficultyRead").length;
        if (who === "attacker") refused += 1 - read;
        taken += read;
      }
      const view = await perp.getMarket();
      return { index: view.index, readings: view.readings, ready: view.ready, taken, refused };
    }

    it("lets a market's only caller lean the mean by half a percent, and nobody once another calls first", async function () {
      const all = await meanOf((first) => (first ? "keeper" : null));
      expect(all.readings).to.equal(32n);
      // The only caller leaves out the six hours in which difficulty is highest.
      const leaning = await meanOf((first, hour) => (first && !(hour >= 22 || hour < 4) ? "attacker" : null));
      expect(leaning.ready).to.equal(true);
      expect(leaning.readings).to.be.gte(24n);
      const lean = leaning.index - all.index;
      // With a keeper calling in the first half of every bucket, the same caller changes nothing
      // by calling in the second half, whenever it likes.
      const kept = await meanOf((first, hour) => (first ? "keeper" : hour >= 22 || hour < 4 ? null : "attacker"));
      if (process.env.HASHPERP_REVIEW_VERBOSE) {
        console.log(
          `      mean with ${leaning.readings} of 32 readings chosen: +${pct(lean, all.index, 3)}; ` +
            `beside a keeper: ${kept.refused} of the same caller's calls took no reading`,
        );
      }
      expect(lean).to.be.gt((all.index * 3n) / 1000n);
      expect(lean).to.be.lt((all.index * 12n) / 1000n);
      expect(kept.index).to.equal(all.index);
      expect(kept.refused).to.be.gt(50);
    });
  });
});

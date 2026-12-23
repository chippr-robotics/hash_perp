const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { setBalance, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  MAX_UINT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  open,
  paramsOf,
  penaltyOf,
  entryFee,
  mine,
} = require("./helpers");
const { loadParams } = require("../scripts/deploy/create2");
const { expectedPath } = require("./etc-difficulty");

async function market(overrides = {}) {
  const signers = (await ethers.getSigners()).slice(0, 5);
  for (const s of signers) await setBalance(s.address, 10n ** 27n);
  const perp = await deployPerp({ ...loadParams("etc"), ...overrides });
  return { perp, signers, p: await paramsOf(perp) };
}

const blockNumber = async () => BigInt(await ethers.provider.getBlockNumber());
const balance = (perp, who) => perp.marginBalance(who.address);
/** A sample may stand for any gap: for tests that move the average in one call. */
const UNCAPPED = { emaSampleCapBlocks: 2n ** 32n };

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
  return receipts;
}

/** Sets this block's difficulty and touches the contract, in one block: one step of a keeper. */
async function step(perp, keeper, difficulty) {
  await sameBlock([() => perp.connect(keeper).setDifficulty(difficulty), () => perp.connect(keeper).poke()]);
}

/** A multiple of the default difficulty. */
const scaled = (multiple) => (DEFAULT_DIFFICULTY * BigInt(Math.round(multiple * 1e12))) / 10n ** 12n;

function eventOf(perp, receipt, name) {
  return receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l && l.name === name).args;
}

// Regression tests for the findings of the adversarial review of v0.1.0 (docs/security.md). Each
// replays the attack the review demonstrated, with the parameters in scripts/deploy/params/etc.json,
// and requires that it no longer pays.
describe("HashPerp review findings: v0.1.0", function () {
  this.timeout(300_000);

  /** Opens with `percent` of notional as margin. */
  async function openAt(perp, who, isLong, size, percent = 150n) {
    const index = await perp.getIndex();
    return open(perp, who, isLong, size, { margin: (((size * index) / WAD) * percent) / 100n + 10n ** 12n });
  }
  /** Moves difficulty in equal steps, touching the contract in every block. */
  async function ramp(perp, keeper, from, to, steps) {
    for (let i = 1; i <= steps; i++) {
      await perp.setDifficulty(from + ((to - from) * BigInt(i)) / BigInt(steps));
      await perp.connect(keeper).poke();
    }
  }
  /** What an account ends up with after a round trip, against what it put in. */
  async function roundTrip(perp, who, position) {
    const before = await balance(perp, who);
    await perp.connect(who).closePosition(position.id, 0);
    return (await balance(perp, who)) - before - position.margin - position.fee;
  }

  describe("1. trading against the lagging average", function () {
    it("costs an entrant on the winning side more than the average has left to give", async function () {
      const { perp, signers, p } = await market();
      const [miner, opportunist, keeper] = signers;
      const hedge = await openAt(perp, miner, false, 100n * UNIT, 200n);

      // Difficulty drifts down 2% over 40 blocks. The average has barely started to follow, so
      // the index is known to be about to rise.
      const low = (DEFAULT_DIFFICULTY * 98n) / 100n;
      await ramp(perp, keeper, DEFAULT_DIFFICULTY, low, 40);
      const ema = await perp.emaDifficulty();
      expect(((ema - low) * 10_000n) / low).to.be.gt(150n); // more than 1.5% behind

      // The opportunist takes the other side now, and only now.
      const long = await openAt(perp, opportunist, true, 100n * UNIT, 160n);
      // It paid the flat fee and the whole of the gap, and the hedger received it.
      const gap = (long.notional * (ema - low)) / low;
      expect(long.fee).to.be.gte(entryFee(100n * UNIT, long.index, p) + (gap * 99n) / 100n);
      expect(await perp.previewEquity(hedge.id)).to.be.closeTo(hedge.margin + long.fee, 10n);

      for (let i = 0; i < 270; i++) await perp.connect(keeper).poke();
      const net = await roundTrip(perp, opportunist, long);
      expect(net).to.be.lt(0n);
      // The hedger lost the leg, as before, and is still ahead of where it started.
      expect(await perp.previewEquity(hedge.id)).to.be.gt(hedge.margin);
    });

    it("pays the side an entrant joins when the entrant only takes a share of its gain", async function () {
      const { perp, signers } = await market();
      const [alice, miner, opportunist, keeper] = signers;
      const passive = await openAt(perp, alice, true, 100n * UNIT, 200n);
      await openAt(perp, miner, false, 100n * UNIT, 200n);
      const low = (DEFAULT_DIFFICULTY * 98n) / 100n;
      await ramp(perp, keeper, DEFAULT_DIFFICULTY, low, 40);
      const before = await perp.previewEquity(passive.id);

      // Join the side that is about to win with 25 units: longs are now 125 against 100.
      const long = await openAt(perp, opportunist, true, 25n * UNIT, 160n);
      // The longs were level with the shorts, so the whole fee is the passive long's. The rest
      // of what it gained in that block is the index catching up.
      expect(long.feeToLongs).to.equal(long.fee);
      const after = await perp.previewEquity(passive.id);
      expect(after).to.be.gte(before + long.fee - 10n);
      expect(after).to.be.lt(before + long.fee + passive.notional / 1000n);
      for (let i = 0; i < 270; i++) await perp.connect(keeper).poke();
      expect(await roundTrip(perp, opportunist, long)).to.be.lt(0n);
    });

    it("charges nothing extra to an entrant on the side the average is moving against", async function () {
      const { perp, signers, p } = await market();
      const [miner, hedger, keeper] = signers;
      await openAt(perp, miner, true, 100n * UNIT, 200n);
      await ramp(perp, keeper, DEFAULT_DIFFICULTY, (DEFAULT_DIFFICULTY * 98n) / 100n, 40);
      // A short opened now is on the wrong side of the catch-up: it pays the flat fee only.
      const short = await openAt(perp, hedger, false, 100n * UNIT, 160n);
      expect(short.fee).to.equal((short.notional * p.feeRatio + WAD - 1n) / WAD);
    });
  });

  describe("2. the era boundary", function () {
    it("pays a short opened in the last block of an era nothing for the step", async function () {
      const boundary = (await blockNumber()) + 60n;
      const { perp, signers, p } = await market({ eraLength: boundary });
      const [alice, miner, attacker] = signers;
      const long = await openAt(perp, alice, true, 100n * UNIT, 300n);
      const hedge = await openAt(perp, miner, false, 100n * UNIT);
      const index = hedge.index;

      // Last block of era 0: the attacker opens 99 times the miner's size beside it.
      await mine(boundary - (await blockNumber()) - 1n);
      const hedgeBefore = await perp.previewEquity(hedge.id);
      const snipe = await openAt(perp, attacker, false, 9_900n * UNIT);
      expect(BigInt(snipe.receipt.blockNumber)).to.equal(boundary);
      const longBefore = await perp.previewEquity(long.id);

      // First block of era 1: the index has stepped down, and the attacker closes.
      const net = await roundTrip(perp, attacker, snipe);
      expect(await blockNumber()).to.equal(boundary + 1n);
      expect(await perp.getIndex()).to.equal((index * 4n) / 5n);

      // The attacker took 99 of the miner's 100 units of the match and paid the miner for them,
      // and paid again, at the new index, to hand them back. It is out both fees and a block of
      // funding. The step moved nothing.
      expect(snipe.fee).to.equal(entryFee(99n * UNIT, snipe.index, p));
      const back = entryFee(99n * UNIT, (index * 4n) / 5n, p);
      expect(net).to.be.lt(-snipe.fee - back + 10n);
      expect(net).to.be.gt(-snipe.fee - back - hedge.notional / 10n ** 5n);
      expect(snipe.feeToShorts).to.equal(snipe.fee);
      expect(await perp.previewEquity(hedge.id)).to.be.closeTo(
        hedgeBefore + snipe.fee + back,
        hedge.notional / 10n ** 6n,
      );
      expect(await perp.previewEquity(long.id)).to.be.gte(longBefore);
    });
  });

  describe("3. margin left behind by a rising index", function () {
    it("holds an unmatched long to the margin its size asks for at the index now", async function () {
      const { perp, signers, p } = await market(UNCAPPED);
      const [sybil, keeper] = signers;
      const sleeper = await openAt(perp, sybil, true, 26n * UNIT);

      // Difficulty falls 45%: the index is 1.8 times what it was, and the long's margin is 83% of
      // its notional now. In v0.1.0 it stayed safe at any multiple.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 55n) / 100n);
      await mine(3_000);
      await perp.connect(keeper).poke();
      const index = await perp.getIndex();
      expect(index).to.be.gt((sleeper.index * 18n) / 10n);
      const view = await perp.previewPosition(sleeper.id);
      expect(view.equity).to.equal(sleeper.margin);
      expect(view.liquidatable).to.equal(true);

      // Whoever removes it is paid 5% of its notional at the index now.
      await perp.connect(keeper).liquidate(sleeper.id);
      expect(await balance(perp, keeper)).to.equal(penaltyOf(26n * UNIT, await perp.lastIndex(), p));
    });

    it("leaves an honest long whole when a thin long beside it is matched across an era boundary", async function () {
      const boundary = (await blockNumber()) + 3_100n;
      const { perp, signers } = await market({ eraLength: boundary, ...UNCAPPED });
      const [victim, attacker, sybil, keeper] = signers;
      // The thinnest long the rules still allow: just above maintenance after a 1.7x rise.
      const sleeper = await openAt(perp, sybil, true, 26n * UNIT);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 170n);
      await mine(2_900);
      await perp.connect(keeper).poke();
      expect((await perp.previewPosition(sleeper.id)).liquidatable).to.equal(false);

      const honest = await openAt(perp, victim, true, 1n * UNIT);
      await mine(boundary - (await blockNumber()) - 1n);
      const honestBefore = await perp.previewEquity(honest.id);
      const short = await openAt(perp, attacker, false, 27n * UNIT);
      expect(BigInt(short.receipt.blockNumber)).to.equal(boundary);
      const net = await roundTrip(perp, attacker, short);

      // The step is not settled, so there is no shortfall to push onto the honest long.
      expect(net).to.be.lt(0n);
      expect(await perp.previewEquity(sleeper.id)).to.be.gte(sleeper.margin);
      const view = await perp.previewPosition(honest.id);
      expect(view.equity).to.be.gte(honestBefore);
      expect(view.closeValue).to.equal(view.equity);
    });
  });

  describe("4. a shortfall waiting to be charged", function () {
    // Two shorts, one thin and one well margined, and a long. The index triples in one accrual,
    // which leaves the thin short under water.
    async function underwater() {
      const { perp, signers, p } = await market({ fundingK: 0n, emaWindowBlocks: 1n });
      const [thinOwner, fatOwner, longOwner, keeper] = signers;
      const thin = await openAt(perp, thinOwner, false, 1000n * UNIT);
      const fat = await openAt(perp, fatOwner, false, 100n * UNIT, 6_000n);
      await openAt(perp, longOwner, true, 1100n * UNIT, 1_000n);
      await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
      await perp.poke();
      expect(await perp.previewEquity(thin.id)).to.be.lt(0n);
      return { perp, p, thin, fat, fatOwner, keeper };
    }

    it("pays a keeper to remove a position that has nothing left", async function () {
      const { perp, p, thin, keeper } = await underwater();
      await perp.connect(keeper).liquidate(thin.id);
      expect(await balance(perp, keeper)).to.equal(penaltyOf(1000n * UNIT, await perp.getIndex(), p));
    });

    it("lets a position refuse to close for less than it is worth", async function () {
      const { perp, fat, fatOwner } = await underwater();
      const view = await perp.previewPosition(fat.id);
      expect(view.closeValue).to.be.lt(view.equity);
      await expect(perp.connect(fatOwner).closePosition(fat.id, view.equity)).to.be.revertedWithCustomError(
        perp,
        "PaidBelowMinimum",
      );
    });
  });

  describe("5. the caller's choice of sample", function () {
    it("gives one call after a quiet window less of the average than calls in every block", async function () {
      const high = (DEFAULT_DIFFICULTY * 105n) / 100n;
      const once = await market();
      const every = await market();
      for (const { perp } of [once, every]) await perp.setDifficulty(high);
      const together = async () => {
        await network.provider.send("evm_setAutomine", [false]);
        await once.perp.poke();
        await every.perp.poke();
        await network.provider.send("evm_setAutomine", [true]);
        await mine(1);
      };
      // Both start the window from the same block.
      await together();
      const gap = async ({ perp }) => high - (await perp.emaDifficulty());
      const [startOnce, startEvery] = [await gap(once), await gap(every)];

      // One market is touched in every block for a window, the other only at the end of it.
      for (let i = 0; i < 269; i++) await every.perp.poke();
      await together();

      // In v0.1.0 the single call closed the whole gap and the others 63% of it. Now the single
      // call stands for 32 blocks, not 270.
      const [leftOnce, leftEvery] = [await gap(once), await gap(every)];
      expect((leftEvery * 1000n) / startEvery).to.equal(367n); // (1 - 1/270)^270
      expect((leftOnce * 1000n) / startOnce).to.equal(888n); // (1 - 1/270)^32
    });
  });
});

// Regression tests for the findings of the independent review of v0.2.0 that were fixed. Its
// proofs of concept are replayed here, with the parameters in scripts/deploy/params/etc.json and,
// where the review used one, the expected path of difficulty under ETC's rule after a change in
// hashrate. Findings that remain open are in docs/security.md, not here.
describe("HashPerp review findings: v0.2.0", function () {
  this.timeout(600_000);

  async function openAt(perp, who, isLong, size, percent = 150n) {
    const index = await perp.getIndex();
    return open(perp, who, isLong, size, { margin: (((size * index) / WAD) * percent) / 100n + 10n ** 12n });
  }

  describe("a fee collected without the exposure it pays for", function () {
    it("pays nothing to dust planted on an empty side", async function () {
      const { perp, signers, p } = await market();
      const [attacker, miner, keeper] = signers;
      const index = await perp.getIndex();
      const dust = await openAt(perp, attacker, false, (p.minNotional * WAD) / index + 1n);

      // Hashrate rises 30%; 100 blocks on, difficulty is still climbing and a short would pay a
      // lead. A miner opens the hedge it came for. There is no long: it costs nobody anything.
      const up = expectedPath(1.3, 100);
      for (let i = 1; i <= 100; i++) await step(perp, keeper, scaled(up[i]));
      expect(await perp.previewEntryFee(false, 1000n * UNIT)).to.deep.equal([0n, 0n]);
      const hedge = await openAt(perp, miner, false, 1000n * UNIT, 200n);
      expect(hedge.fee).to.equal(0n);

      const before = await balance(perp, attacker);
      await perp.connect(attacker).closePosition(dust.id, 0);
      expect((await balance(perp, attacker)) - before).to.equal(dust.margin);
    });

    it("pays nothing to a counterparty that is there for one block", async function () {
      const { perp, signers, p } = await market();
      const [attacker, miner] = signers;
      const size = 1000n * UNIT;
      const index = await perp.getIndex();
      const notional = (size * index) / WAD;
      const minerMargin = notional * 2n;
      const attackerMargin = (notional * 151n) / 100n;
      const fee = entryFee(size, index, p);

      const receipts = await sameBlock([
        // In front: a long the size of the hedge.
        () =>
          perp.connect(attacker).openPosition(true, size, attackerMargin, 0n, MAX_UINT, 0n, { value: attackerMargin }),
        // The miner's hedge is matched by it and pays it for the exposure.
        () =>
          perp
            .connect(miner)
            .openPosition(false, size, minerMargin, 0n, MAX_UINT, MAX_UINT, { value: minerMargin + fee }),
        // Behind: the long leaves, in the same block, and pays for the exposure it takes away.
        () => perp.connect(attacker).closePosition(1n, 0n),
      ]);
      const hedge = eventOf(perp, receipts[1], "PositionOpened");
      const exit = eventOf(perp, receipts[2], "PositionClosed");
      expect(hedge.feeToLongs).to.equal(fee);
      expect(exit.feeToShorts).to.equal(fee);
      // The attacker ends with what it brought, and the miner has its fee back.
      expect(await balance(perp, attacker)).to.equal(attackerMargin);
      expect(await perp.previewEquity(hedge.id)).to.equal(minerMargin + fee);
    });

    it("takes back a lead from a counterparty that leaves before the move it was paid for", async function () {
      const run = async (leaves) => {
        const { perp, signers } = await market();
        const [incumbent, entrant, keeper] = signers;
        const short = await openAt(perp, incumbent, false, 100n * UNIT, 200n);
        // Hashrate falls 30%; 100 blocks on, difficulty is 2.9% down and the average has barely
        // followed. A long pays the rise of the index up front. Difficulty then stays there.
        const down = expectedPath(0.7, 100);
        for (let i = 1; i <= 100; i++) await step(perp, keeper, scaled(down[i]));
        const low = scaled(down[100]);
        const long = await openAt(perp, entrant, true, 100n * UNIT, 160n);

        let kept = 0n;
        if (leaves) {
          const before = await balance(perp, incumbent);
          await sameBlock([
            () => perp.connect(keeper).setDifficulty(low),
            () => perp.connect(incumbent).closePosition(short.id, 0, { gasLimit: 900_000n }),
          ]);
          kept = (await balance(perp, incumbent)) - before - short.margin;
        }
        for (let i = 0; i < 540; i++) await step(perp, keeper, low);
        const entrantNet = (await perp.previewEquity(long.id)) - long.margin - long.fee;
        const shortNet = leaves ? kept : (await perp.previewEquity(short.id)) - short.margin;
        return { long, entrantNet, shortNet };
      };

      const stays = await run(false);
      const leaves = await run(true);
      const n = stays.long.notional;
      expect(stays.long.fee).to.be.gt((n * 2n) / 100n);
      // If the short stays, the long gets back in the move most of the lead it paid.
      expect(stays.entrantNet).to.be.gt(-(n * 15n) / 1000n);
      // If the short leaves it keeps nothing: it pays the flat fee and returns the lead.
      expect(leaves.shortNet).to.be.lt(0n);
      expect(leaves.shortNet).to.be.gt(-(n * 6n) / 1000n);
      // And the long is no worse off than if it had stayed.
      expect(leaves.entrantNet).to.be.gte(stays.entrantNet);
    });

    it("pays the positions an entry dilutes the same whatever is opened and closed around it", async function () {
      const run = async (attack) => {
        const { perp, signers } = await market();
        const [maker, incumbent, miner] = signers;
        // The maker was the first long. An honest short faces it, level.
        const first = await openAt(perp, maker, true, 100n * UNIT, 160n);
        const short = await openAt(perp, incumbent, false, 100n * UNIT, 200n);
        const size = 50n * UNIT;
        const notional = (size * (await perp.getIndex())) / WAD;
        const margin = notional * 2n;
        const makerMargin = (notional * 151n) / 100n;
        const makerBefore = (await perp.previewEquity(first.id)) + (await balance(perp, maker));
        const shortBefore = await perp.previewEquity(short.id);

        // A second short arrives and takes a third of the first short's match.
        const sends = [
          () => perp.connect(miner).openPosition(false, size, margin, 0n, MAX_UINT, MAX_UINT, { value: margin * 2n }),
        ];
        if (attack) {
          // The maker adds a long in front and removes it behind.
          sends.unshift(() =>
            perp
              .connect(maker)
              .openPosition(true, size, makerMargin, 0n, MAX_UINT, MAX_UINT, { value: makerMargin * 2n }),
          );
          sends.push(() => perp.connect(maker).closePosition(3n, 0n));
        }
        const receipts = await sameBlock(sends);
        const entry = eventOf(perp, receipts[attack ? 1 : 0], "PositionOpened");
        const makerAfter = (await perp.previewEquity(first.id)) + (await balance(perp, maker));
        const makerGain = makerAfter - makerBefore - (attack ? makerMargin * 2n : 0n);
        const shortGain = (await perp.previewEquity(short.id)) - shortBefore;
        const minerCost = margin * 2n - (await perp.previewEquity(entry.id)) - (await balance(perp, miner));
        return { makerGain, shortGain, minerCost };
      };
      const honest = await run(false);
      const attacked = await run(true);
      expect(honest.shortGain).to.be.gt(0n);
      expect(honest.makerGain).to.equal(0n);
      // The maker gains nothing by it, the diluted short is paid the same and the entrant pays
      // the same, to within the rounding of the fees.
      expect(attacked.makerGain).to.be.lte(0n);
      expect(attacked.makerGain).to.be.gte(-10n);
      expect(attacked.shortGain).to.be.closeTo(honest.shortGain, 10n);
      expect(attacked.minerCost).to.be.closeTo(honest.minerCost, 10n);
    });
  });

  describe("one call after a gap choosing the sample", function () {
    it("does not liquidate a short that a market touched in every block would have left alone", async function () {
      const { perp, signers } = await market();
      const [miner, counterparty, keeper, liquidator] = signers;
      const hedge = await openAt(perp, miner, false, 100n * UNIT, 150n);
      await openAt(perp, counterparty, true, 100n * UNIT, 300n);

      // Hashrate leaves over the following weeks and the index rises 34%: the hedge is 0.75% of
      // index away from its maintenance margin.
      const base = (DEFAULT_DIFFICULTY * 7455n) / 10_000n;
      for (let i = 0; i < 150; i++) {
        await perp.setDifficulty(base);
        await mine(31);
        await perp.connect(keeper).poke();
      }
      const start = await perp.previewPosition(hedge.id);
      expect(start.liquidatable).to.equal(false);
      expect(start.equity).to.be.lt((start.notional * 87n) / 100n);
      const indexBefore = await perp.getIndex();

      // Difficulty dips 1.5% over the last 100 blocks of a quiet two-window stretch.
      const QUIET = 440;
      const DIP = 100;
      const bottom = (base * 985n) / 1000n;
      const dipAt = (i) => base - ((base - bottom) * BigInt(i)) / BigInt(DIP);
      const snapshot = await takeSnapshot();

      // Touched in every block, the hedge is never liquidatable.
      for (let i = 0; i < QUIET; i++) await step(perp, keeper, base);
      for (let i = 1; i <= DIP; i++) {
        await step(perp, keeper, dipAt(i));
        expect((await perp.previewPosition(hedge.id)).liquidatable).to.equal(false);
      }
      const movedEvery = (await perp.getIndex()) - indexBefore;

      // Touched once, by a liquidator in the block of its choosing, it is not either: the
      // liquidator's block stands for 32 blocks of the gap and moves the index less.
      await snapshot.restore();
      await mine(QUIET + DIP - 1);
      const [, attempt] = await sameBlock([
        () => perp.connect(keeper).setDifficulty(bottom),
        () => perp.connect(liquidator).liquidate(hedge.id, { gasLimit: 900_000n }),
      ]);
      expect(attempt.status).to.equal(0);
      await perp.connect(keeper).setDifficulty(bottom);
      await perp.connect(keeper).poke();
      const movedOnce = (await perp.getIndex()) - indexBefore;
      expect(movedOnce).to.be.gt(0n);
      expect(movedOnce).to.be.lt(movedEvery);
      expect(await balance(perp, liquidator)).to.equal(0n);
      expect((await perp.previewPosition(hedge.id)).liquidatable).to.equal(false);
    });
  });

  // Open findings are pinned here as they stand, so that a change which closes one, or makes it
  // worse, shows up as a failing test. See docs/security.md.
  describe("open: fees are paid to whoever is there when they fall due", function () {
    it("pays an account that opens beside two positions leaving opposite sides in one block", async function () {
      const { perp, signers, p } = await market();
      const [miner, taker, attacker] = signers;
      const PENDING = { blockTag: "pending" };
      const GAS = { gasLimit: 900_000n };
      const short = await openAt(perp, miner, false, 3000n * UNIT, 200n);
      const long = await openAt(perp, taker, true, 1000n * UNIT, 200n);
      await mine(20);

      const index = await perp.getIndex(PENDING);
      const flat = entryFee(1000n * UNIT, index, p);
      const quote = async (id) => {
        const v = await perp.previewPosition(id, PENDING);
        return v.closeValue - v.exitFee;
      };
      const quoted = { short: await quote(short.id), long: await quote(long.id) };
      const margin = (((1000n * UNIT * index) / WAD) * 151n) / 100n;
      await perp.connect(attacker).deposit({ value: margin + flat });
      const id = await perp.nextPositionId();

      const [, shortOut, longOut, attackerOut] = await sameBlock([
        // In front: a short beside the miner's. It takes a quarter of the match and pays for it.
        () => perp.connect(attacker).openPosition(false, 1000n * UNIT, margin, 0n, MAX_UINT, flat, GAS),
        // The miner leaves. Its exposure passes to the attacker, which is paid for taking it on.
        () => perp.connect(miner).closePosition(short.id, quoted.short, GAS),
        // The long leaves. The attacker is paid again, for losing the exposure it was just paid for.
        () => perp.connect(taker).closePosition(long.id, quoted.long, GAS),
        // Unmatched, it leaves for nothing and accepts no loss.
        () => perp.connect(attacker).closePosition(id, margin, GAS),
      ]);
      for (const receipt of [shortOut, longOut, attackerOut]) expect(receipt.status).to.equal(1);

      // Nobody is paid less than they were quoted: the two would have paid each other.
      expect(eventOf(perp, shortOut, "PositionClosed").paid).to.be.gte(quoted.short);
      expect(eventOf(perp, longOut, "PositionClosed").paid).to.be.gte(quoted.long);
      const exit = eventOf(perp, attackerOut, "PositionClosed");
      expect(exit.feeToLongs + exit.feeToShorts).to.equal(0n);
      // It paid a quarter of a flat fee at the door, was paid three quarters by the miner and one
      // by the long, and ends a block later with one and a half: 0.75% of the long's notional.
      const gain = (await balance(perp, attacker)) - margin - flat;
      expect(gain).to.be.closeTo((flat * 3n) / 2n, flat / 100n);
      expect(await perp.openPositionCount()).to.equal(0n);
    });
  });
});

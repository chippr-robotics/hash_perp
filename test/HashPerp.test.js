const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  MAX_UINT,
  params,
  deployPerp,
  mulDiv,
  mulDivUp,
  blockReward,
  hashprice,
  fundingRateOf,
  fundingOwed,
  notionalOf,
  initialMargin,
  maintenanceMargin,
  penaltyOf,
  entryFee,
  nextEma,
  open,
  paramsOf,
  balanceOf,
  mine,
} = require("./helpers");

const ETHER = WAD;
// Rounding tolerance for a single position: a couple of wei.
const DUST = 3n;

async function fixture(overrides = {}) {
  const [alice, bob, carol, keeper] = await ethers.getSigners();
  const perp = await deployPerp(overrides);
  return { perp, alice, bob, carol, keeper, p: await paramsOf(perp) };
}

const base = () => fixture();
const noFunding = () => fixture({ fundingK: 0n });

/** Sets difficulty so the index becomes `numerator / denominator` of what it is at the default. */
async function scaleIndex(perp, numerator, denominator) {
  await perp.setDifficulty((DEFAULT_DIFFICULTY * denominator) / numerator);
}

async function solvency(perp) {
  const m = await perp.getMarket();
  const held = await balanceOf(await perp.getAddress());
  return { held, accounted: m.totalMarginBalance + m.longPot + m.shortPot, m };
}

describe("HashPerp", function () {
  describe("deployment", function () {
    it("stores the parameters and starts at the current index", async function () {
      const { perp, p } = await loadFixture(base);
      expect(await paramsOf(perp)).to.deep.equal(params());
      const block = BigInt(await ethers.provider.getBlockNumber());
      const expected = hashprice(blockReward(block, p.eraLength), DEFAULT_DIFFICULTY, p.unitHashrate);
      expect(await perp.lastIndex()).to.equal(expected);
      expect(await perp.getIndex()).to.equal(expected);
      expect(await perp.emaDifficulty()).to.equal(DEFAULT_DIFFICULTY);
      expect(await perp.nextPositionId()).to.equal(1);
      expect(await perp.MIN_SIZE()).to.equal(10n ** 12n);
      expect(await perp.MAX_OPEN_INTEREST()).to.equal(10n ** 30n);
    });

    const invalid = {
      "zero era length": { eraLength: 0n },
      "zero unit": { unitHashrate: 0n },
      "unit above 1e18": { unitHashrate: 10n ** 18n + 1n },
      "zero average window": { emaWindowBlocks: 0n },
      "a sample that stands for no block": { emaSampleCapBlocks: 0n },
      "average window above 1e6": { emaWindowBlocks: 1_000_001n },
      "zero funding interval": { fundingIntervalBlocks: 0n },
      "funding interval above 1e6": { fundingIntervalBlocks: 1_000_001n },
      "zero maintenance margin": { maintenanceMarginRatio: 0n },
      "maintenance margin above 100%": { maintenanceMarginRatio: WAD + 1n },
      "initial margin not above maintenance": { initialMarginRatio: (WAD * 85n) / 100n },
      "initial margin above 100x": { initialMarginRatio: 100n * WAD + 1n },
      "penalty above maintenance": { liquidationPenaltyRatio: (WAD * 86n) / 100n },
      "fee above 10%": { feeRatio: WAD / 10n + 1n },
      "open interest cap below the smallest position": { maxOpenInterest: 10n ** 12n - 1n },
      "open interest cap above 1e30": { maxOpenInterest: 10n ** 30n + 1n },
      "premium scale of 100%": { premiumScale: WAD },
      "funding K above 1000": { fundingK: 1000n * WAD + 1n },
      "funding cap above 100%": { fundingCap: WAD + 1n },
    };
    for (const [name, override] of Object.entries(invalid)) {
      it(`rejects ${name}`, async function () {
        const Factory = await ethers.getContractFactory("HashPerpHarness");
        await expect(Factory.deploy(params(override))).to.be.revertedWithCustomError(Factory, "InvalidParams");
      });
    }

    it("accepts the boundary values", async function () {
      const perp = await deployPerp({
        unitHashrate: 10n ** 18n,
        emaWindowBlocks: 1_000_000n,
        fundingIntervalBlocks: 1_000_000n,
        initialMarginRatio: 100n * WAD,
        maintenanceMarginRatio: WAD,
        liquidationPenaltyRatio: WAD,
        premiumScale: WAD - 1n,
        fundingK: 1000n * WAD,
        fundingCap: WAD,
        minNotional: 0n,
        feeRatio: WAD / 10n,
        maxOpenInterest: 10n ** 12n,
      });
      expect(await perp.getIndex()).to.be.gt(0);
    });
  });

  describe("deposit and withdraw", function () {
    it("credits deposits and plain transfers to the sender", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      await expect(perp.connect(alice).deposit({ value: ETHER }))
        .to.emit(perp, "Credited")
        .withArgs(alice.address, ETHER);
      await expect(bob.sendTransaction({ to: await perp.getAddress(), value: 2n * ETHER }))
        .to.emit(perp, "Credited")
        .withArgs(bob.address, 2n * ETHER);
      expect(await perp.getMarginBalance(alice.address)).to.equal(ETHER);
      expect(await perp.marginBalance(bob.address)).to.equal(2n * ETHER);
      expect(await perp.totalMarginBalance()).to.equal(3n * ETHER);
      expect(await balanceOf(await perp.getAddress())).to.equal(3n * ETHER);
    });

    it("pays withdrawals out of the caller's balance only", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      await perp.connect(alice).deposit({ value: ETHER });
      await perp.connect(bob).deposit({ value: ETHER });
      await expect(perp.connect(alice).withdraw(ETHER / 4n)).to.changeEtherBalances(
        [alice, perp],
        [ETHER / 4n, -ETHER / 4n],
      );
      await expect(perp.connect(alice).withdraw(ETHER))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs((ETHER * 3n) / 4n, ETHER);
      await expect(perp.connect(alice).withdraw((ETHER * 3n) / 4n))
        .to.emit(perp, "Withdrawn")
        .withArgs(alice.address, (ETHER * 3n) / 4n);
      expect(await perp.totalMarginBalance()).to.equal(ETHER);
    });

    it("rejects zero amounts", async function () {
      const { perp, alice } = await loadFixture(base);
      await expect(perp.connect(alice).deposit()).to.be.revertedWithCustomError(perp, "ZeroAmount");
      await expect(perp.connect(alice).withdraw(0)).to.be.revertedWithCustomError(perp, "ZeroAmount");
    });

    it("blocks re-entry into every state-changing function", async function () {
      const { perp } = await loadFixture(base);
      const actor = await (await ethers.getContractFactory("ReentrantDepositor")).deploy(await perp.getAddress());
      await actor.deposit({ value: ETHER });
      const calls = {
        poke: [],
        deposit: [],
        withdraw: [1n],
        openPosition: [true, UNIT, ETHER / 2n, 0n, MAX_UINT, MAX_UINT],
        closePosition: [1n, 0n],
        addMargin: [1n, 1n],
        removeMargin: [1n, 1n],
        liquidate: [1n],
      };
      // The guard's own error, not a failure the call would have had anyway.
      const guard = perp.interface.getError("ReentrancyGuardReentrantCall").selector;
      for (const [name, args] of Object.entries(calls)) {
        await actor.configure(perp.interface.encodeFunctionData(name, args), false);
        await actor.withdraw(1000n);
        expect(await actor.reentered(), name).to.equal(true);
        expect(await actor.reentrySucceeded(), name).to.equal(false);
        expect(await actor.reentryResult(), name).to.equal(guard);
      }
      expect(await perp.marginBalance(await actor.getAddress())).to.equal(ETHER - 8000n);
      expect(await perp.openPositionCount()).to.equal(0);
    });

    it("reverts a withdrawal the receiver refuses and keeps the balance", async function () {
      const { perp } = await loadFixture(base);
      const actor = await (await ethers.getContractFactory("ReentrantDepositor")).deploy(await perp.getAddress());
      await actor.deposit({ value: ETHER });
      await actor.configure("0x", true);
      await expect(actor.withdraw(ETHER / 2n)).to.be.revertedWithCustomError(perp, "TransferFailed");
      expect(await perp.marginBalance(await actor.getAddress())).to.equal(ETHER);
    });

    it("treats coin forced into the contract as unowned surplus", async function () {
      const { perp, alice } = await loadFixture(base);
      await perp.connect(alice).deposit({ value: ETHER });
      await (await ethers.getContractFactory("ForceSend")).deploy(await perp.getAddress(), { value: ETHER });
      const { held, accounted } = await solvency(perp);
      expect(held - accounted).to.equal(ETHER);
      await expect(perp.connect(alice).withdraw(ETHER + 1n)).to.be.revertedWithCustomError(perp, "InsufficientBalance");
      await perp.connect(alice).withdraw(ETHER);
    });
  });

  describe("openPosition", function () {
    it("locks the margin, records the position and lists it", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const size = 10n * UNIT;
      const index = await perp.getIndex();
      const notional = notionalOf(size, index);
      const margin = initialMargin(size, index, p);

      await expect(
        perp.connect(alice).openPosition(true, size, margin, 0, MAX_UINT, MAX_UINT, { value: margin + ETHER }),
      )
        .to.emit(perp, "PositionOpened")
        .withArgs(1, alice.address, true, size, margin, index, notional, 0, 0);

      const stored = await perp.getPosition(1);
      expect(stored.owner).to.equal(alice.address);
      expect(stored.isLong).to.equal(true);
      expect(stored.size).to.equal(size);
      expect(stored.margin).to.equal(margin);
      expect(stored.entryNotional).to.equal(notional);
      expect(stored.openedAtBlock).to.equal(await ethers.provider.getBlockNumber());
      expect(await perp.marginBalance(alice.address)).to.equal(ETHER);
      expect(await perp.openPositionCount()).to.equal(1);
      expect(await perp.nextPositionId()).to.equal(2);

      const m = await perp.getMarket();
      expect(m.longOpenInterest).to.equal(size);
      expect(m.longPot).to.equal(margin);
      expect(m.shortOpenInterest).to.equal(0);
    });

    it("draws margin from the existing balance when no value is sent", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const size = UNIT;
      const margin = initialMargin(size, await perp.getIndex(), p);
      await perp.connect(alice).deposit({ value: margin });
      await perp.connect(alice).openPosition(false, size, margin, 0, MAX_UINT, MAX_UINT);
      expect(await perp.marginBalance(alice.address)).to.equal(0);
      expect((await perp.getMarket()).shortPot).to.equal(margin);
    });

    it("requires the initial margin, rounded up", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const size = 3n * UNIT + 7n;
      const required = initialMargin(size, await perp.getIndex(), p);
      await expect(
        perp.connect(alice).openPosition(true, size, required - 1n, 0, MAX_UINT, MAX_UINT, { value: required }),
      )
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(required - 1n, required);
      await perp.connect(alice).openPosition(true, size, required, 0, MAX_UINT, MAX_UINT, { value: required });
    });

    it("reverts when the caller's balance does not cover the margin", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await expect(perp.connect(alice).openPosition(true, UNIT, margin, 0, MAX_UINT, MAX_UINT, { value: margin - 1n }))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(margin - 1n, margin);
    });

    it("enforces the index band for both sides", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const index = await perp.getIndex();
      const margin = initialMargin(UNIT, index, p);
      for (const isLong of [true, false]) {
        await expect(perp.connect(alice).openPosition(isLong, UNIT, margin, 0, index - 1n, MAX_UINT, { value: margin }))
          .to.be.revertedWithCustomError(perp, "IndexOutOfRange")
          .withArgs(index, 0, index - 1n);
        await expect(
          perp.connect(alice).openPosition(isLong, UNIT, margin, index + 1n, MAX_UINT, MAX_UINT, { value: margin }),
        )
          .to.be.revertedWithCustomError(perp, "IndexOutOfRange")
          .withArgs(index, index + 1n, MAX_UINT);
        await perp.connect(alice).openPosition(isLong, UNIT, margin, index, index, MAX_UINT, { value: margin });
      }
    });

    it("never asks for more margin than the top of the band implies", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const index = await perp.getIndex();
      const maxIndex = (index * 101n) / 100n;
      const margin = initialMargin(UNIT, maxIndex, p);
      // The index rises 0.9% before the order is mined: still inside the band, still covered.
      await scaleIndex(perp, 1009n, 1000n);
      await perp
        .connect(alice)
        .openPosition(false, UNIT, margin, (index * 99n) / 100n, maxIndex, MAX_UINT, { value: margin });
      expect(await perp.getIndex()).to.be.gt(index);
    });

    it("rejects sizes below the minimum and notionals below the floor", async function () {
      const { perp, alice } = await loadFixture(base);
      await expect(
        perp.connect(alice).openPosition(true, 10n ** 12n - 1n, ETHER, 0, MAX_UINT, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "SizeTooSmall");
      await expect(
        perp.connect(alice).openPosition(true, 10n ** 12n, ETHER, 0, MAX_UINT, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "NotionalTooSmall");
    });

    it("caps open interest per side", async function () {
      // One hash per second per unit makes the index 216 wei, so the cap is affordable in a test.
      const { perp, alice, bob } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      const cap = await perp.MAX_OPEN_INTEREST();
      await open(perp, alice, true, cap);
      await expect(
        perp.connect(bob).openPosition(true, 10n ** 12n, ETHER, 0, MAX_UINT, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      await open(perp, bob, false, cap);
      await mine(1000);
      await perp.poke();
    });

    it("refuses to open while the index rounds to zero", async function () {
      const { perp, alice } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      await perp.setDifficulty(10n ** 30n);
      await expect(
        perp.connect(alice).openPosition(true, UNIT, ETHER, 0, MAX_UINT, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "IndexUnavailable");
    });
  });

  describe("profit and loss", function () {
    it("moves index changes one for one between a matched long and short", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;

      await scaleIndex(perp, 9n, 10n); // index falls 10%
      await perp.poke();
      const index = await perp.getIndex();
      const move = entry - index;
      // Difficulty is an integer, so the move is 10% to within a few parts in 1e15.
      expect(move).to.be.closeTo(entry / 10n, entry / 10n ** 12n);

      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin - move, DUST);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin + move, DUST);

      const m = await perp.getMarket();
      expect(m.longPot).to.equal(long.margin - move);
      expect(m.shortPot).to.equal(short.margin + move);
    });

    it("emits the transfer when it accrues", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      await open(perp, alice, true, 2n * UNIT);
      const short = await open(perp, bob, false, 2n * UNIT);
      await scaleIndex(perp, 11n, 10n);
      const index = hashprice(5n * WAD, (DEFAULT_DIFFICULTY * 10n) / 11n, 10n ** 9n);
      const gain = 2n * (index - short.index);
      const block = (await ethers.provider.getBlockNumber()) + 1;
      await expect(perp.poke())
        .to.emit(perp, "Accrued")
        .withArgs(block, index, (DEFAULT_DIFFICULTY * 10n) / 11n, gain, false);
    });

    it("scales the heavier side down to the matched size", async function () {
      const { perp, alice, bob, carol } = await loadFixture(noFunding);
      const a = await open(perp, alice, true, 3n * UNIT);
      const c = await open(perp, carol, true, UNIT);
      const b = await open(perp, bob, false, UNIT);
      const entry = b.index;

      await scaleIndex(perp, 12n, 10n); // +20%
      await perp.poke();
      const move = (await perp.getIndex()) - entry;

      // One unit is matched. Longs hold four, so each long unit carries a quarter of the move.
      expect(await perp.previewEquity(b.id)).to.be.closeTo(b.margin - move, DUST);
      expect(await perp.previewEquity(a.id)).to.be.closeTo(a.margin + (move * 3n) / 4n, DUST);
      expect(await perp.previewEquity(c.id)).to.be.closeTo(c.margin + move / 4n, DUST);

      const view = await perp.previewPosition(a.id);
      expect(view.effectiveSize).to.equal((3n * UNIT) / 4n);
      expect((await perp.previewPosition(b.id)).effectiveSize).to.equal(UNIT);
    });

    it("accrues nothing while one side is empty", async function () {
      const { perp, alice } = await loadFixture(base);
      const long = await open(perp, alice, true, 5n * UNIT);
      await scaleIndex(perp, 1n, 2n);
      await mine(500);
      await perp.poke();
      expect(await perp.previewEquity(long.id)).to.equal(long.margin);
      expect((await perp.previewPosition(long.id)).effectiveSize).to.equal(0);
    });

    it("gives a late entrant no share of moves before it opened", async function () {
      const { perp, alice, bob, carol } = await loadFixture(noFunding);
      const a = await open(perp, alice, true, UNIT);
      const b = await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 12n, 10n);
      const c = await open(perp, carol, true, UNIT, { margin: ETHER });
      const first = c.index - b.index;
      expect(await perp.previewEquity(c.id)).to.equal(c.margin);
      expect(await perp.previewEquity(a.id)).to.be.closeTo(a.margin + first, DUST);

      await scaleIndex(perp, 15n, 10n);
      await perp.poke();
      const second = (await perp.getIndex()) - c.index;
      // Two long units now share one matched unit.
      expect(await perp.previewEquity(c.id)).to.be.closeTo(c.margin + second / 2n, DUST);
      expect(await perp.previewEquity(a.id)).to.be.closeTo(a.margin + first + second / 2n, DUST);
      expect(await perp.previewEquity(b.id)).to.be.closeTo(b.margin - first - second, DUST);
    });

    it("steps the index down 20% at an era boundary and moves nothing between the sides", async function () {
      // Era 0 ends 20 blocks from now.
      const boundary = BigInt(await ethers.provider.getBlockNumber()) + 20n;
      const { perp, alice, bob } = await fixture({ eraLength: boundary, fundingK: 0n });
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;
      await mine(boundary - BigInt(await ethers.provider.getBlockNumber()) - 1n);
      await perp.poke();
      expect(await ethers.provider.getBlockNumber()).to.equal(boundary);
      expect(await perp.getIndex()).to.equal(entry);
      const pots = await solvency(perp);

      // Block boundary + 1 is the first block of era 1.
      await expect(perp.poke())
        .to.emit(perp, "Accrued")
        .withArgs(boundary + 1n, (entry * 4n) / 5n, DEFAULT_DIFFICULTY, 0, false);
      expect(await perp.getIndex()).to.equal((entry * 4n) / 5n);
      expect(await perp.previewEquity(short.id)).to.equal(short.margin);
      expect(await perp.previewEquity(long.id)).to.equal(long.margin);
      const after = await solvency(perp);
      expect(after.m.longPot).to.equal(pots.m.longPot);
      expect(after.m.shortPot).to.equal(pots.m.shortPot);
      // The requirement follows the index down.
      const view = await perp.previewPosition(long.id);
      expect(view.notional).to.equal((UNIT * ((entry * 4n) / 5n)) / WAD);
    });

    it("settles only the change in difficulty when an accrual spans an era boundary", async function () {
      const boundary = BigInt(await ethers.provider.getBlockNumber()) + 20n;
      const { perp, alice, bob, p } = await fixture({ eraLength: boundary, fundingK: 0n });
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      // Difficulty falls 10% and the era changes before the contract is touched again.
      const difficulty = (DEFAULT_DIFFICULTY * 9n) / 10n;
      await perp.setDifficulty(difficulty);
      await mine(boundary - BigInt(await ethers.provider.getBlockNumber()) + 5n);
      await perp.poke();

      const reward = blockReward(boundary + 1n, p.eraLength);
      expect(reward).to.equal(4n * WAD);
      const index = hashprice(reward, difficulty, p.unitHashrate);
      expect(await perp.getIndex()).to.equal(index);
      // The gain is measured from the old difficulty at the new reward, not from the old index.
      const gain = index - hashprice(reward, DEFAULT_DIFFICULTY, p.unitHashrate);
      expect(gain).to.be.gt(0n);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + gain, DUST);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin - gain, DUST);
    });
  });

  describe("difficulty average", function () {
    it("moves by 1 - (1 - 1/window)^elapsed towards the current difficulty", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 100n });
      const start = await perp.emaDifficulty();
      await perp.setDifficulty(start * 2n);
      const last = await perp.lastAccrualBlock();
      await mine(23);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      const ema = await perp.emaDifficulty();
      expect(ema).to.equal(nextEma(start, start * 2n, elapsed, 100n));
      // 25 blocks at a window of 100: a little over a fifth of the way.
      expect(ema - start).to.be.closeTo((start * 222n) / 1000n, start / 1000n);

      await perp.setDifficulty(start / 2n);
      await perp.poke();
      expect(await perp.emaDifficulty()).to.equal(nextEma(ema, start / 2n, 2n, 100n));
    });

    it("never hands one block the whole average, however long the gap", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 100n });
      await perp.setDifficulty(DEFAULT_DIFFICULTY * 3n);
      const last = await perp.lastAccrualBlock();
      await mine(250);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      const ema = await perp.emaDifficulty();
      expect(ema).to.equal(nextEma(DEFAULT_DIFFICULTY, DEFAULT_DIFFICULTY * 3n, elapsed, 100n));
      // Two and a half windows: 92% of the way, not all of it.
      expect(ema).to.be.lt(DEFAULT_DIFFICULTY * 3n);
      expect(ema - DEFAULT_DIFFICULTY).to.be.closeTo((DEFAULT_DIFFICULTY * 2n * 92n) / 100n, DEFAULT_DIFFICULTY / 50n);
    });

    it("lets one sample stand for no more blocks than the deployment allows", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 100n, emaSampleCapBlocks: 8n });
      expect(await perp.EMA_SAMPLE_CAP_BLOCKS()).to.equal(8n);
      const high = DEFAULT_DIFFICULTY * 3n;
      await perp.setDifficulty(high);
      const last = await perp.lastAccrualBlock();

      // Up to the cap, a gap counts in full.
      await mine(6);
      await perp.poke();
      const first = await perp.emaDifficulty();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      expect(elapsed).to.equal(8n);
      expect(first).to.equal(nextEma(DEFAULT_DIFFICULTY, high, 8n, 100n));

      // Beyond it, the call's block stands for eight blocks, whether nine have passed or 250.
      await mine(8);
      expect((await perp.getMarket()).emaDifficulty).to.equal(nextEma(first, high, 8n, 100n));
      await mine(241);
      expect((await perp.getMarket()).emaDifficulty).to.equal(nextEma(first, high, 8n, 100n));
      await perp.poke();
      const second = await perp.emaDifficulty();
      expect(second).to.equal(nextEma(first, high, 8n, 100n));
      // The average is left behind rather than handed to that block. The next calls bring it on.
      expect(high - second).to.be.gt(((high - DEFAULT_DIFFICULTY) * 8n) / 10n);
      await perp.poke();
      expect(await perp.emaDifficulty()).to.equal(nextEma(second, high, 1n, 100n));
    });

    it("reaches the same average whether it is sampled every block or once", async function () {
      const once = await fixture({ emaWindowBlocks: 100n });
      await once.perp.setDifficulty(DEFAULT_DIFFICULTY * 2n);
      const start = await once.perp.lastAccrualBlock();
      await mine(60);
      await once.perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - start;

      const every = await fixture({ emaWindowBlocks: 100n });
      await every.perp.setDifficulty(DEFAULT_DIFFICULTY * 2n); // one block after deployment
      for (let i = 1n; i < elapsed; i++) await every.perp.poke();
      // Rounding differs by a few parts in 1e18 per step.
      const a = await once.perp.emaDifficulty();
      const b = await every.perp.emaDifficulty();
      expect(a).to.be.closeTo(b, DEFAULT_DIFFICULTY / 10n ** 12n);
    });

    it("updates once per block and reports the pending value in views", async function () {
      const { perp, p } = await fixture({ emaWindowBlocks: 10n });
      await perp.setDifficulty(DEFAULT_DIFFICULTY * 2n);
      const last = await perp.lastAccrualBlock();
      // A view runs in the latest block: one block has passed since deployment.
      const emaAt = (block) => nextEma(DEFAULT_DIFFICULTY, DEFAULT_DIFFICULTY * 2n, block - last, 10n);
      const latest = BigInt(await ethers.provider.getBlockNumber());
      expect(await perp.getIndex()).to.equal(hashprice(5n * WAD, emaAt(latest), p.unitHashrate));
      expect((await perp.getMarket()).emaDifficulty).to.equal(emaAt(latest));
      expect(await perp.emaDifficulty()).to.equal(DEFAULT_DIFFICULTY);

      // Two calls in one block: the second leaves the average alone.
      await network.provider.send("evm_setAutomine", [false]);
      const tx1 = await perp.poke();
      const tx2 = await perp.poke();
      await network.provider.send("evm_mine");
      await network.provider.send("evm_setAutomine", [true]);
      const [r1, r2] = await Promise.all([tx1.wait(), tx2.wait()]);
      expect(r1.blockNumber).to.equal(r2.blockNumber);
      expect(r1.logs.length).to.equal(1);
      expect(r2.logs.length).to.equal(0);
      expect(await perp.emaDifficulty()).to.equal(emaAt(latest + 1n));
    });

    it("stays put while difficulty is unchanged", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 10n });
      const before = await perp.emaDifficulty();
      const index = await perp.getIndex();
      await mine(37);
      await perp.poke();
      expect(await perp.emaDifficulty()).to.equal(before);
      expect(await perp.getIndex()).to.equal(index);
    });
  });

  describe("funding", function () {
    it("charges the heavier side on the matched size and pays it to the lighter side", async function () {
      const { perp, alice, bob, p } = await loadFixture(base);
      const long = await open(perp, alice, true, 3n * UNIT);
      const short = await open(perp, bob, false, UNIT);
      const index = short.index;

      const rate = fundingRateOf(3n * UNIT, UNIT, p);
      // skew 0.5, premium 5%, K 0.125: 0.625% per interval.
      expect(rate).to.equal((WAD * 625n) / 100_000n);
      expect(await perp.getFundingRate()).to.equal(rate);
      expect(await perp.getMark()).to.equal(index + index / 20n);

      const last = await perp.lastAccrualBlock();
      await mine(99);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      expect(elapsed).to.equal(100n);

      // One unit is matched: 0.625% of one unit's notional changes hands, whatever the long's size.
      const paid = fundingOwed(UNIT, rate, elapsed, index, p);
      expect(paid).to.equal((index * 625n) / 100_000n);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin - paid, DUST);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin + paid, DUST);
    });

    it("pays longs when shorts are heavier", async function () {
      const { perp, alice, bob, p } = await loadFixture(base);
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, 4n * UNIT);
      const rate = fundingRateOf(UNIT, 4n * UNIT, p);
      expect(rate).to.be.lt(0);
      expect(await perp.getFundingRate()).to.equal(rate);
      expect(await perp.getMark()).to.be.lt(short.index);

      const last = await perp.lastAccrualBlock();
      await mine(49);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      const paid = fundingOwed(UNIT, -rate, elapsed, short.index, p);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + paid, DUST);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin - paid, DUST);
    });

    it("caps the rate", async function () {
      const { perp, alice, bob, p } = await loadFixture(base);
      await open(perp, alice, true, 99n * UNIT);
      await open(perp, bob, false, UNIT);
      expect(await perp.getFundingRate()).to.equal(p.fundingCap);
    });

    it("is zero at balance and with no open interest", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      expect(await perp.getFundingRate()).to.equal(0);
      expect((await perp.getMarket()).skew).to.equal(0);
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      expect(await perp.getFundingRate()).to.equal(0);
      expect(await perp.getMark()).to.equal(await perp.getIndex());
      await mine(1000);
      await perp.poke();
      expect(await perp.previewEquity(long.id)).to.equal(long.margin);
      expect(await perp.previewEquity(short.id)).to.equal(short.margin);
    });

    it("nets funding against profit in one transfer", async function () {
      const { perp, alice, bob, p } = await loadFixture(base);
      const long = await open(perp, alice, true, 2n * UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;
      const last = await perp.lastAccrualBlock();
      await scaleIndex(perp, 11n, 10n);
      await mine(8);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      const index = await perp.getIndex();
      const rate = fundingRateOf(2n * UNIT, UNIT, p);
      const net = index - entry - fundingOwed(UNIT, rate, elapsed, index, p);
      expect(net).to.be.gt(0);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + net, DUST);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin - net, DUST);
    });
  });

  describe("margin", function () {
    it("adds margin from the balance and from value sent with the call", async function () {
      const { perp, alice } = await loadFixture(base);
      const pos = await open(perp, alice, true, UNIT);
      await perp.connect(alice).deposit({ value: ETHER });
      await expect(perp.connect(alice).addMargin(pos.id, ETHER / 2n))
        .to.emit(perp, "MarginAdded")
        .withArgs(pos.id, ETHER / 2n);
      await perp.connect(alice).addMargin(pos.id, ETHER, { value: ETHER / 2n });
      const balance = await perp.marginBalance(alice.address);
      expect((await perp.getPosition(pos.id)).margin).to.equal(pos.margin + (ETHER * 3n) / 2n);
      expect((await perp.getMarket()).longPot).to.equal(pos.margin + (ETHER * 3n) / 2n);
      await expect(perp.connect(alice).addMargin(pos.id, balance + 1n)).to.be.revertedWithCustomError(
        perp,
        "InsufficientBalance",
      );
      await expect(perp.connect(alice).addMargin(pos.id, 0)).to.be.revertedWithCustomError(perp, "ZeroAmount");
    });

    it("removes margin down to the initial requirement and no further", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const index = await perp.getIndex();
      const required = initialMargin(UNIT, index, p);
      const pos = await open(perp, alice, true, UNIT, { margin: required + ETHER });
      const before = await perp.marginBalance(alice.address);

      await expect(perp.connect(alice).removeMargin(pos.id, ETHER + 1n))
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(required - 1n, required);
      await expect(perp.connect(alice).removeMargin(pos.id, ETHER))
        .to.emit(perp, "MarginRemoved")
        .withArgs(pos.id, ETHER);
      expect(await perp.marginBalance(alice.address)).to.equal(before + ETHER);
      expect((await perp.getPosition(pos.id)).margin).to.equal(required);
      expect((await perp.getMarket()).longPot).to.equal(required);
      await expect(perp.connect(alice).removeMargin(pos.id, 0)).to.be.revertedWithCustomError(perp, "ZeroAmount");
      await expect(perp.connect(alice).removeMargin(pos.id, required + 1n))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(required, required + 1n);
    });

    it("counts losses against the requirement and reports zero equity when underwater", async function () {
      const { perp, alice, bob, carol, p } = await loadFixture(noFunding);
      const fat = await open(perp, carol, false, UNIT, { margin: 5n * ETHER });
      const thin = await open(perp, alice, false, UNIT);
      await open(perp, bob, true, 2n * UNIT, { margin: 5n * ETHER });
      await scaleIndex(perp, 3n, 1n); // the index triples: each short unit loses twice its entry notional
      await perp.poke();
      expect(await perp.previewEquity(thin.id)).to.be.lt(0);
      // The requirement is 150% of notional at the index now, three times what it was at entry.
      const required = initialMargin(UNIT, await perp.getIndex(), p);
      expect(required).to.be.closeTo(3n * mulDivUp(thin.notional, (WAD * 150n) / 100n, WAD), thin.notional / 10n ** 9n);
      await expect(perp.connect(alice).removeMargin(thin.id, 1n))
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(0, required);
      // The well-margined short can still take margin out.
      await perp.connect(carol).removeMargin(fat.id, ETHER);
    });

    it("only lets the owner change margin", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      const pos = await open(perp, alice, true, UNIT, { margin: ETHER });
      await expect(perp.connect(bob).addMargin(pos.id, 1n, { value: 1n })).to.be.revertedWithCustomError(
        perp,
        "NotPositionOwner",
      );
      await expect(perp.connect(bob).removeMargin(pos.id, 1n)).to.be.revertedWithCustomError(perp, "NotPositionOwner");
      await expect(perp.connect(bob).closePosition(pos.id, 0)).to.be.revertedWithCustomError(perp, "NotPositionOwner");
    });

    it("reverts for positions that do not exist", async function () {
      const { perp, alice } = await loadFixture(base);
      for (const call of [
        () => perp.connect(alice).closePosition(7, 0),
        () => perp.connect(alice).addMargin(7, 1n, { value: 1n }),
        () => perp.connect(alice).removeMargin(7, 1n),
        () => perp.connect(alice).liquidate(7),
        () => perp.getPosition(7),
        () => perp.previewEquity(7),
        () => perp.previewPosition(7),
      ]) {
        await expect(call()).to.be.revertedWithCustomError(perp, "UnknownPosition").withArgs(7);
      }
    });
  });

  describe("closePosition", function () {
    it("pays equity to the owner's balance and removes the position", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 11n, 10n);
      await perp.poke();
      const index = await perp.getIndex();
      const equity = await perp.previewEquity(long.id);
      expect(equity).to.be.closeTo(long.margin + (index - short.index), DUST);
      const before = await perp.marginBalance(alice.address);

      expect(await perp.connect(alice).closePosition.staticCall(long.id, 0)).to.equal(equity);
      await expect(perp.connect(alice).closePosition(long.id, 0))
        .to.emit(perp, "PositionClosed")
        .withArgs(long.id, alice.address, equity, equity, index, 0, 0);

      expect(await perp.marginBalance(alice.address)).to.equal(before + equity);
      expect(await perp.openPositionCount()).to.equal(1);
      await expect(perp.getPosition(long.id)).to.be.revertedWithCustomError(perp, "UnknownPosition");
      const m = await perp.getMarket();
      expect(m.longOpenInterest).to.equal(0);
      // What is left in the long pot is rounding dust.
      expect(m.longPot).to.be.lte(DUST);
      // The short now has no counterparty and stops moving.
      const shortEquity = await perp.previewEquity(short.id);
      await scaleIndex(perp, 2n, 1n);
      await perp.poke();
      expect(await perp.previewEquity(short.id)).to.equal(shortEquity);
    });

    it("keeps the open list consistent when positions close out of order", async function () {
      const { perp, alice, bob, carol } = await loadFixture(base);
      const ids = [];
      for (const [signer, isLong] of [
        [alice, true],
        [bob, false],
        [carol, true],
        [alice, false],
        [bob, true],
      ]) {
        ids.push((await open(perp, signer, isLong, UNIT)).id);
      }
      await perp.connect(bob).closePosition(ids[1], 0);
      await perp.connect(bob).closePosition(ids[4], 0);
      await perp.connect(alice).closePosition(ids[0], 0);

      const page = await perp.getOpenPositions(0, 10);
      expect(page.map((v) => v.id).sort()).to.deep.equal([ids[2], ids[3]].sort());
      for (const v of page) {
        expect((await perp.getPosition(v.id)).listIndex).to.equal(page.findIndex((x) => x.id === v.id));
      }
      await perp.connect(carol).closePosition(ids[2], 0);
      await perp.connect(alice).closePosition(ids[3], 0);
      expect(await perp.openPositionCount()).to.equal(0);
      expect(await perp.getOpenPositions(0, 10)).to.deep.equal([]);
    });
  });

  describe("liquidate", function () {
    it("rejects healthy positions", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 7n, 10n); // -30%: equity 1.2x entry notional, 1.71x notional now
      await perp.poke();
      const equity = await perp.previewEquity(long.id);
      const maintenance = maintenanceMargin(UNIT, await perp.getIndex(), p);
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(false);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.be.revertedWithCustomError(perp, "NotLiquidatable")
        .withArgs(equity, maintenance);
    });

    it("never makes a matched long liquidatable by a fall in the index", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT, { margin: 5n * ETHER });
      // A long cannot lose more than its notional: what it has left always covers what is left
      // to lose.
      for (const [numerator, denominator] of [
        [1n, 2n],
        [1n, 10n],
        [1n, 1000n],
      ]) {
        await scaleIndex(perp, numerator, denominator);
        await perp.poke();
        const view = await perp.previewPosition(long.id);
        expect(view.equity).to.be.gte(view.notional);
        expect(view.liquidatable).to.equal(false);
      }
      await expect(perp.connect(keeper).liquidate(long.id)).to.be.revertedWithCustomError(perp, "NotLiquidatable");
    });

    it("closes a long whose margin fell behind a rising index, pays the bounty and returns the rest", async function () {
      const { perp, alice, keeper, p } = await loadFixture(noFunding);
      // Alone on its side, the long gains nothing as the index doubles, while what it could lose
      // once matched doubles: 150% of entry notional is 75% of notional now.
      const long = await open(perp, alice, true, UNIT);
      await scaleIndex(perp, 2n, 1n);
      await perp.poke();
      const index = await perp.getIndex();

      const view = await perp.previewPosition(long.id);
      expect(view.equity).to.equal(long.margin);
      expect(view.notional).to.equal((UNIT * index) / WAD);
      expect(view.maintenanceMargin).to.equal(maintenanceMargin(UNIT, index, p));
      expect(view.liquidatable).to.equal(true);
      const bounty = penaltyOf(UNIT, index, p);
      const before = await perp.marginBalance(alice.address);

      expect(await perp.connect(keeper).liquidate.staticCall(long.id)).to.equal(bounty);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "PositionLiquidated")
        .withArgs(long.id, alice.address, keeper.address, view.equity, bounty, view.equity - bounty, index, 0, 0);

      expect(await perp.marginBalance(keeper.address)).to.equal(bounty);
      expect(await perp.marginBalance(alice.address)).to.equal(before + view.equity - bounty);
      expect(await perp.openPositionCount()).to.equal(0);
    });

    it("closes a short below maintenance after the index rises", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(noFunding);
      await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 14n, 10n);
      await perp.poke();
      expect((await perp.previewPosition(short.id)).liquidatable).to.equal(true);
      await perp.connect(keeper).liquidate(short.id);
      expect(await perp.marginBalance(keeper.address)).to.be.gt(0);
    });

    it("lets funding alone push a position into liquidation", async function () {
      // Premium at full scale and a high K put the rate at the 10% cap per block whenever the
      // sides are unequal.
      const { perp, alice, bob, keeper } = await fixture({
        fundingIntervalBlocks: 1n,
        premiumScale: WAD / 2n,
        fundingK: 100n * WAD,
        fundingCap: WAD / 10n,
      });
      const long = await open(perp, alice, true, (UNIT * 11n) / 10n);
      await open(perp, bob, false, UNIT, { margin: 10n * ETHER });
      expect(await perp.getFundingRate()).to.equal(WAD / 10n);
      // The long pays 10% of the matched notional per block: the 65% of its notional that stands
      // between 150% and 85% takes 8 blocks.
      await mine(3);
      await perp.poke();
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(false);
      await mine(5);
      await perp.poke();
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(true);
      await perp.connect(keeper).liquidate(long.id);
    });

    it("pays the last position on a side no more than it is worth", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(noFunding);
      // Sizes that do not divide evenly, so that rounding leaves the pot a wei of dust.
      const short = await open(perp, alice, false, UNIT + 333n);
      await open(perp, bob, true, 3n * UNIT + 7n, { margin: 20n * ETHER });
      // +148% leaves the short about 2% of entry notional, under the bounty.
      await scaleIndex(perp, 248n, 100n);
      await perp.poke();
      const equity = await perp.previewEquity(short.id);
      expect(equity).to.be.gt(0);
      expect(equity).to.be.lt(mulDiv(short.notional, (WAD * 5n) / 100n, WAD));
      const pot = (await perp.getMarket()).shortPot;
      expect(pot).to.be.gt(equity);
      const tx = await perp.connect(keeper).liquidate(short.id);
      // Nobody is left on the side to charge: the keeper gets the position and the pot's dust.
      const names = (await tx.wait()).logs.map((l) => perp.interface.parseLog(l)?.name);
      expect(names).to.not.include("Mutualised");
      expect(await perp.marginBalance(keeper.address)).to.equal(pot);
      expect(pot - equity).to.be.lte(DUST);
      expect((await perp.getMarket()).shortPot).to.equal(0);
    });

    it("pays the full bounty from the side's pot when the position cannot", async function () {
      const { perp, alice, bob, carol, keeper, p } = await loadFixture(noFunding);
      const thin = await open(perp, alice, false, UNIT);
      const fat = await open(perp, carol, false, UNIT, { margin: 5n * ETHER });
      await open(perp, bob, true, 2n * UNIT, { margin: 5n * ETHER });
      await scaleIndex(perp, 248n, 100n);
      await perp.poke();
      const index = await perp.getIndex();
      const equity = await perp.previewEquity(thin.id);
      const penalty = penaltyOf(UNIT, index, p);
      expect(equity).to.be.gt(0);
      expect(equity).to.be.lt(penalty);
      const fatBefore = await perp.previewEquity(fat.id);
      const potBefore = (await perp.getMarket()).shortPot;
      const aliceBefore = await perp.marginBalance(alice.address);

      await expect(perp.connect(keeper).liquidate(thin.id))
        .to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, equity - penalty)
        .and.to.emit(perp, "PositionLiquidated")
        .withArgs(thin.id, alice.address, keeper.address, equity, penalty, 0, index, 0, 0);

      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect(await perp.marginBalance(alice.address)).to.equal(aliceBefore);
      expect((await perp.getMarket()).shortPot).to.equal(potBefore - penalty);
      // The rest of the side paid the difference.
      expect(await perp.previewEquity(fat.id)).to.be.closeTo(fatBefore - (penalty - equity), DUST);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });
  });

  describe("pots and mutualisation", function () {
    it("caps a transfer at the losing pot, so winners are paid only what losers hold", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(noFunding);
      const short = await open(perp, alice, false, UNIT);
      const long = await open(perp, bob, true, UNIT);
      await scaleIndex(perp, 3n, 1n); // the short owes twice its notional but posted 1.5x
      const index = hashprice(5n * WAD, DEFAULT_DIFFICULTY / 3n, 10n ** 9n);
      const block = (await ethers.provider.getBlockNumber()) + 1;
      await expect(perp.poke())
        .to.emit(perp, "Accrued")
        .withArgs(block, index, DEFAULT_DIFFICULTY / 3n, short.margin, true);

      const m = await perp.getMarket();
      expect(m.shortPot).to.equal(0);
      expect(m.longPot).to.equal(long.margin + short.margin);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + short.margin, DUST);
      const shortView = await perp.previewPosition(short.id);
      expect(shortView.equity).to.be.closeTo(0n, DUST);
      expect(shortView.closeValue).to.equal(0);

      await perp.connect(keeper).liquidate(short.id);
      expect(await perp.marginBalance(keeper.address)).to.equal(0);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });

    // Two shorts: `thin` at the minimum margin and `fat` with plenty. The index triples, so thin's
    // loss exceeds its margin while the short pot as a whole is still positive.
    async function underwater() {
      const f = await fixture({ fundingK: 0n });
      const { perp, alice, bob, carol } = f;
      const thin = await open(perp, alice, false, 10n * UNIT);
      const fatMargin = 30n * thin.notional;
      const fat = await open(perp, carol, false, UNIT, { margin: fatMargin });
      const long = await open(perp, bob, true, 11n * UNIT, { margin: 40n * thin.notional });
      await scaleIndex(perp, 3n, 1n);
      await perp.poke();
      return { ...f, thin, fat, long };
    }

    it("charges a liquidated position's shortfall, and its bounty, to its own side", async function () {
      const { perp, keeper, thin, fat, long, p } = await loadFixture(underwater);
      const shortfall = await perp.previewEquity(thin.id);
      expect(shortfall).to.be.lt(0);
      const fatBefore = await perp.previewEquity(fat.id);
      const longBefore = await perp.previewEquity(long.id);
      const penalty = penaltyOf(10n * UNIT, await perp.getIndex(), p);

      await expect(perp.connect(keeper).liquidate(thin.id))
        .to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, shortfall)
        .and.to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, -penalty);

      // A position with nothing left is still worth removing.
      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect(await perp.previewEquity(fat.id)).to.be.closeTo(fatBefore + shortfall - penalty, DUST);
      // The opposite side is untouched.
      expect(await perp.previewEquity(long.id)).to.equal(longBefore);
      const m = await perp.getMarket();
      expect(await perp.previewEquity(fat.id)).to.be.closeTo(m.shortPot, DUST);
    });

    it("pays a leaving position at most the pot and credits the remainder to those who stay", async function () {
      const { perp, carol, thin, fat } = await loadFixture(underwater);
      const thinBefore = await perp.previewEquity(thin.id);
      const fatView = await perp.previewPosition(fat.id);
      const pot = (await perp.getMarket()).shortPot;
      // fat's equity exceeds the pot by exactly thin's shortfall.
      expect(fatView.equity).to.be.gt(pot);
      expect(fatView.closeValue).to.equal(pot);
      expect(fatView.equity - pot).to.be.closeTo(-thinBefore, DUST);

      await expect(perp.connect(carol).closePosition(fat.id, 0))
        .to.emit(perp, "Mutualised")
        .withArgs(fat.id, false, fatView.equity - pot);
      expect(await perp.marginBalance(carol.address)).to.equal(pot);
      expect((await perp.getMarket()).shortPot).to.equal(0);
      // thin's shortfall has been covered by what fat left behind.
      expect(await perp.previewEquity(thin.id)).to.be.closeTo(0n, DUST);
    });

    it("refuses a margin withdrawal the pot cannot cover", async function () {
      const { perp, carol, fat } = await loadFixture(underwater);
      const pot = (await perp.getMarket()).shortPot;
      await expect(perp.connect(carol).removeMargin(fat.id, pot + 1n))
        .to.be.revertedWithCustomError(perp, "SidePotTooSmall")
        .withArgs(pot, pot + 1n);
      await perp.connect(carol).removeMargin(fat.id, pot);
    });

    it("leaves the last position on a side with nothing to mutualise", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      const short = await open(perp, alice, false, UNIT);
      await open(perp, bob, true, UNIT);
      await scaleIndex(perp, 3n, 1n);
      await perp.poke();
      const tx = await perp.connect(alice).closePosition(short.id, 0);
      const receipt = await tx.wait();
      const names = receipt.logs.map((l) => perp.interface.parseLog(l)?.name);
      expect(names).to.not.include("Mutualised");
      expect(await perp.marginBalance(alice.address)).to.be.lte(10n ** 12n);
    });
  });

  describe("fees", function () {
    const withFee = () => fixture({ feeRatio: WAD / 100n, fundingK: 0n });
    const withFeeAndLag = () => fixture({ feeRatio: WAD / 100n, fundingK: 0n, emaWindowBlocks: 270n });
    /** Opens with the exact margin and fee in msg.value, and returns what the event reports. */
    async function openExact(perp, who, isLong, size, fee) {
      const index = await perp.getIndex();
      const margin = initialMargin(size, index, await paramsOf(perp));
      const tx = perp.connect(who).openPosition(isLong, size, margin, 0, MAX_UINT, fee, { value: margin + fee });
      return { tx, index, margin };
    }

    describe("on entry", function () {
      it("is nothing when there is no position the entry is at the expense of", async function () {
        const { perp, alice, bob } = await loadFixture(withFee);
        const first = await open(perp, alice, true, UNIT);
        expect(first.fee).to.equal(0n);
        // A second long finds nobody on the other side: there is no exposure to take from the first.
        expect(await perp.previewEntryFee(true, 5n * UNIT)).to.deep.equal([0n, 0n]);
        const second = await open(perp, bob, true, 5n * UNIT);
        expect(second.fee).to.equal(0n);
        expect(await perp.previewEquity(first.id)).to.equal(first.margin);
        expect((await perp.getMarket()).longPot).to.equal(first.margin + second.margin);
      });

      it("pays the other side for the exposure the entry adds to the match", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        const a = await open(perp, alice, true, 2n * UNIT);
        const b = await open(perp, bob, true, UNIT);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        expect(fee).to.equal(mulDivUp(notionalOf(UNIT, index), WAD / 100n, WAD));
        const before = await perp.marginBalance(carol.address);
        expect(await perp.previewEntryFee(false, UNIT)).to.deep.equal([fee, 0n]);

        // Longs are waiting for a counterparty. The short that arrives pays them.
        const { tx, margin } = await openExact(perp, carol, false, UNIT, fee);
        await expect(tx)
          .to.emit(perp, "PositionOpened")
          .withArgs(3, carol.address, false, UNIT, margin, index, notionalOf(UNIT, index), fee, 0);
        expect(await perp.marginBalance(carol.address)).to.equal(before);

        const m = await perp.getMarket();
        expect(m.shortPot).to.equal(margin);
        expect(m.longPot).to.equal(a.margin + b.margin + fee);
        // Shared by size among the longs already there.
        expect(await perp.previewEquity(a.id)).to.be.closeTo(a.margin + (fee * 2n) / 3n, DUST);
        expect(await perp.previewEquity(b.id)).to.be.closeTo(b.margin + fee / 3n, DUST);
        expect(await perp.previewEquity(3)).to.equal(margin);
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      });

      it("pays the entrant's own side for the share of the match it takes from them", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT);
        const short = await open(perp, bob, false, UNIT); // pays the long for the unit it brings
        expect(short.feeToLongs).to.equal(short.fee);
        const longBefore = await perp.previewEquity(long.id);
        const index = await perp.getIndex();
        // The sides are level, so another long of three adds nothing to the match and takes three
        // quarters of the first long's unit of it.
        const fee = entryFee((3n * UNIT) / 4n, index, p);
        expect(await perp.previewEntryFee(true, 3n * UNIT)).to.deep.equal([fee, 0n]);
        const { tx, margin } = await openExact(perp, carol, true, 3n * UNIT, fee);
        await expect(tx)
          .to.emit(perp, "PositionOpened")
          .withArgs(3, carol.address, true, 3n * UNIT, margin, index, notionalOf(3n * UNIT, index), fee, 0);

        expect(await perp.previewEquity(long.id)).to.be.closeTo(longBefore + fee, DUST);
        // The entrant has no share in its own fee, and the short side none at all.
        expect(await perp.previewEquity(3)).to.equal(margin);
        expect(await perp.previewEquity(short.id)).to.equal(short.margin);
        expect((await perp.previewPosition(long.id)).effectiveSize).to.equal(UNIT / 4n);
      });

      it("charges a short that joins the heavier short side for the same thing", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        await open(perp, alice, true, UNIT);
        const short = await open(perp, bob, false, 2n * UNIT);
        const index = await perp.getIndex();
        // The short of two held the whole unit of match and keeps two thirds of it, rounded down.
        const taken = UNIT - (UNIT * 2n) / 3n;
        const fee = entryFee(taken, index, p);
        const { tx, margin } = await openExact(perp, carol, false, UNIT, fee);
        await expect(tx)
          .to.emit(perp, "PositionOpened")
          .withArgs(3, carol.address, false, UNIT, margin, index, notionalOf(UNIT, index), 0, fee);
        // What the first short paid on its own way in went to the long.
        expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin + fee, DUST);
      });

      for (const isLong of [true, false]) {
        it(`splits the fee of a ${isLong ? "long" : "short"} that crosses the book between the sides it costs`, async function () {
          const { perp, alice, bob, carol, p } = await loadFixture(withFee);
          // One unit on the entrant's side, three on the other.
          const own = await open(perp, alice, isLong, UNIT);
          const other = await open(perp, bob, !isLong, 3n * UNIT);
          const [ownBefore, otherBefore] = [await perp.previewEquity(own.id), await perp.previewEquity(other.id)];
          const index = await perp.getIndex();
          // Five units: the match grows from one to three, and the unit already there keeps a
          // sixth of that, half a unit.
          const toOther = entryFee(2n * UNIT, index, p);
          const toOwn = entryFee(UNIT / 2n, index, p);
          const [toLongs, toShorts] = isLong ? [toOwn, toOther] : [toOther, toOwn];
          expect(await perp.previewEntryFee(isLong, 5n * UNIT)).to.deep.equal([toLongs, toShorts]);

          const entry = await open(perp, carol, isLong, 5n * UNIT);
          expect([entry.feeToLongs, entry.feeToShorts]).to.deep.equal([toLongs, toShorts]);
          expect(await perp.previewEquity(own.id)).to.be.closeTo(ownBefore + toOwn, DUST);
          expect(await perp.previewEquity(other.id)).to.be.closeTo(otherBefore + toOther, DUST);
          expect(await perp.previewEquity(entry.id)).to.equal(entry.margin);
          expect((await perp.previewPosition(own.id)).effectiveSize).to.equal(UNIT / 2n);
          const { held, accounted } = await solvency(perp);
          expect(held).to.equal(accounted);
        });
      }

      it("takes nothing from its own side when it exactly closes the gap, and a wei's worth one wei beyond", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        await open(perp, alice, true, UNIT);
        await open(perp, bob, false, 3n * UNIT);
        const index = await perp.getIndex();
        expect(await perp.previewEntryFee(true, 2n * UNIT)).to.deep.equal([0n, entryFee(2n * UNIT, index, p)]);
        expect(await perp.previewEntryFee(true, 2n * UNIT + 1n)).to.deep.equal([
          entryFee(1n, index, p),
          entryFee(2n * UNIT, index, p),
        ]);
        // On the heavier side there is no gap: a short of one takes a quarter of the three's unit.
        expect(await perp.previewEntryFee(false, UNIT)).to.deep.equal([0n, entryFee(UNIT / 4n, index, p)]);
      });

      it("does not let a dust position collect a fee for exposure nobody gets", async function () {
        const { perp, alice, bob } = await loadFixture(withFee);
        // A speck on an empty side, opened for nothing, in the way of the first real entrant.
        const dust = await open(perp, alice, false, UNIT / 100n);
        expect(await perp.previewEntryFee(false, 1000n * UNIT)).to.deep.equal([0n, 0n]);
        const real = await open(perp, bob, false, 1000n * UNIT);
        expect(real.fee).to.equal(0n);
        expect(await perp.previewEquity(dust.id)).to.equal(dust.margin);
      });

      it("adds the lead when the index is about to move the entrant's way", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFeeAndLag);
        await open(perp, alice, true, UNIT, { margin: 5n * WAD });
        await open(perp, bob, false, UNIT, { margin: 5n * WAD });
        // Difficulty falls 10%. The index has hardly moved; at this difficulty it would be a ninth higher.
        const low = (DEFAULT_DIFFICULTY * 9n) / 10n;
        await perp.setDifficulty(low);
        const index = await perp.getIndex();
        const spot = hashprice(blockReward(1n, p.eraLength), low, p.unitHashrate);
        expect(spot).to.be.gt(index);
        // Either entrant would take half the unit of match from the position beside it.
        const flat = entryFee(UNIT / 2n, index, p);
        const lead = mulDivUp(UNIT / 2n, spot - index, WAD);
        // A long would gain the difference as the average catches up, and pays it now. A short
        // would lose it, and pays the flat fee alone.
        expect(await perp.previewEntryFee(true, UNIT)).to.deep.equal([flat + lead, 0n]);
        expect(await perp.previewEntryFee(false, UNIT)).to.deep.equal([0n, flat]);

        // The other way round once difficulty is above the average.
        await perp.setDifficulty(DEFAULT_DIFFICULTY * 2n);
        const now = await perp.getIndex();
        const below = hashprice(blockReward(1n, p.eraLength), DEFAULT_DIFFICULTY * 2n, p.unitHashrate);
        expect(await perp.previewEntryFee(false, UNIT)).to.deep.equal([
          0n,
          entryFee(UNIT / 2n, now, p) + mulDivUp(UNIT / 2n, now - below, WAD),
        ]);
        expect(await perp.previewEntryFee(true, UNIT)).to.deep.equal([entryFee(UNIT / 2n, now, p), 0n]);

        // The fee charged is the fee for the block the entry is mined in.
        await mine(1);
        const before = await perp.marginBalance(carol.address);
        const margin = 5n * WAD;
        await perp.connect(carol).deposit({ value: 10n * WAD });
        await perp.connect(carol).openPosition(false, UNIT, margin, 0, MAX_UINT, MAX_UINT);
        const charged = before + 10n * WAD - margin - (await perp.marginBalance(carol.address));
        const at = await perp.lastIndex();
        expect(charged).to.equal(entryFee(UNIT / 2n, at, p) + mulDivUp(UNIT / 2n, at - below, WAD));
      });

      it("refuses an entry whose fee is above the caller's maximum", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        await open(perp, alice, true, UNIT);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        const margin = initialMargin(UNIT, index, p);
        await expect(
          perp.connect(bob).openPosition(false, UNIT, margin, 0, MAX_UINT, fee - 1n, { value: margin + fee }),
        )
          .to.be.revertedWithCustomError(perp, "FeeAboveMaximum")
          .withArgs(fee, fee - 1n);
        await perp.connect(bob).openPosition(false, UNIT, margin, 0, MAX_UINT, fee, { value: margin + fee });
        expect(await perp.marginBalance(bob.address)).to.equal(0n);
      });

      it("needs the fee in the balance on top of the margin", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        await open(perp, alice, true, UNIT);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        const margin = initialMargin(UNIT, index, p);
        await expect(
          perp.connect(bob).openPosition(false, UNIT, margin, 0, MAX_UINT, MAX_UINT, { value: margin + fee - 1n }),
        )
          .to.be.revertedWithCustomError(perp, "InsufficientBalance")
          .withArgs(margin + fee - 1n, margin + fee);
        await perp.connect(bob).openPosition(false, UNIT, margin, 0, MAX_UINT, MAX_UINT, { value: margin + fee });
        expect(await perp.marginBalance(bob.address)).to.equal(0n);
      });
    });

    describe("on exit", function () {
      it("pays the other side for the exposure the exit removes from the match", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT);
        const short = await open(perp, bob, false, UNIT);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        const longBefore = await perp.previewEquity(long.id);
        const view = await perp.previewPosition(short.id);
        expect(view.closeValue).to.equal(short.margin);
        expect(view.exitFee).to.equal(fee);

        const before = await perp.marginBalance(bob.address);
        expect(await perp.connect(bob).closePosition.staticCall(short.id, 0)).to.equal(short.margin - fee);
        await expect(perp.connect(bob).closePosition(short.id, short.margin - fee))
          .to.emit(perp, "PositionClosed")
          .withArgs(short.id, bob.address, short.margin, short.margin - fee, index, fee, 0);
        expect(await perp.marginBalance(bob.address)).to.equal(before + short.margin - fee);
        // The long was paid on the way in and is paid again for losing its counterparty.
        expect(await perp.previewEquity(long.id)).to.equal(longBefore + fee);
        const m = await perp.getMarket();
        expect(m.longPot).to.equal(longBefore + fee);
        expect(m.shortPot).to.equal(0n);
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      });

      it("goes to the leaver's own side for the exposure they inherit", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT);
        const big = await open(perp, bob, false, 2n * UNIT);
        const small = await open(perp, carol, false, UNIT);
        const longBefore = await perp.previewEquity(long.id);
        const smallBefore = await perp.previewEquity(small.id);
        const index = await perp.getIndex();
        // Three shorts face one long. The short of two can go and the long is still fully
        // matched: the two thirds of a unit it carried pass to the short that stays. It was paid
        // for carrying them, and pays the one that carries them now.
        const fee = entryFee((2n * UNIT) / 3n, index, p);
        expect((await perp.previewPosition(big.id)).exitFee).to.equal(fee);
        const worth = await perp.previewEquity(big.id);
        await expect(perp.connect(bob).closePosition(big.id, worth - fee))
          .to.emit(perp, "PositionClosed")
          .withArgs(big.id, bob.address, worth, worth - fee, index, 0, fee);
        expect(await perp.previewEquity(long.id)).to.equal(longBefore);
        expect(await perp.previewEquity(small.id)).to.be.closeTo(smallBefore + fee, DUST);
        expect((await perp.previewPosition(small.id)).effectiveSize).to.equal(UNIT);
      });

      it("is split when an exit both takes the match down and passes exposure on", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, 2n * UNIT);
        const big = await open(perp, bob, false, 2n * UNIT);
        const small = await open(perp, carol, false, UNIT);
        const index = await perp.getIndex();
        // Shorts of three face longs of two, and the short of two carries four thirds of a unit.
        // When it goes, one unit is left facing the longs: the match falls by one, and the other
        // third of a unit passes to the short that stays.
        const toLongs = entryFee(UNIT, index, p);
        const toShorts = entryFee((4n * UNIT) / 3n - UNIT, index, p);
        expect((await perp.previewPosition(big.id)).exitFee).to.equal(toLongs + toShorts);
        const longBefore = await perp.previewEquity(long.id);
        const smallBefore = await perp.previewEquity(small.id);
        const worth = await perp.previewEquity(big.id);
        await expect(perp.connect(bob).closePosition(big.id, 0))
          .to.emit(perp, "PositionClosed")
          .withArgs(big.id, bob.address, worth, worth - toLongs - toShorts, index, toLongs, toShorts);
        expect(await perp.previewEquity(long.id)).to.be.closeTo(longBefore + toLongs, DUST);
        expect(await perp.previewEquity(small.id)).to.be.closeTo(smallBefore + toShorts, DUST);
      });

      it("leaves nothing to an account that is paid for exposure and hands it to its neighbours", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFee);
        // A miner's short rests unmatched. An account parks nine times its size beside it: free
        // to open, with nothing matched, and free to hold.
        const miner = await open(perp, alice, false, UNIT);
        const parked = await open(perp, bob, false, 9n * UNIT);
        expect(parked.fee).to.equal(0n);
        // A long arrives and pays the shorts for the exposure. Nine tenths goes to the parked size.
        const taker = await open(perp, carol, true, UNIT);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        expect(taker.feeToShorts).to.equal(fee);
        expect(await perp.previewEquity(parked.id)).to.be.closeTo(parked.margin + (fee * 9n) / 10n, DUST);

        // It leaves. The nine tenths of a unit it carried pass to the miner, and so does the fee.
        const view = await perp.previewPosition(parked.id);
        expect(view.exitFee).to.equal(entryFee((9n * UNIT) / 10n, index, p));
        const before = await perp.marginBalance(bob.address);
        await perp.connect(bob).closePosition(parked.id, 0);
        expect((await perp.marginBalance(bob.address)) - before).to.be.lte(parked.margin);
        expect(await perp.previewEquity(miner.id)).to.be.closeTo(miner.margin + fee, DUST);
        expect((await perp.previewPosition(miner.id)).effectiveSize).to.equal(UNIT);
      });

      it("is not charged to a position with no exposure", async function () {
        const { perp, alice } = await loadFixture(withFee);
        const lone = await open(perp, alice, true, UNIT);
        expect((await perp.previewPosition(lone.id)).exitFee).to.equal(0n);
        await perp.connect(alice).closePosition(lone.id, lone.margin);
        expect(await perp.marginBalance(alice.address)).to.be.gte(lone.margin);
      });

      it("adds the lead when the position is leaving ahead of a move against it", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFeeAndLag);
        const long = await open(perp, alice, true, UNIT, { margin: 5n * WAD });
        const short = await open(perp, bob, false, UNIT, { margin: 5n * WAD });
        // Difficulty doubles: the index is about to fall, which a long would rather not be there for.
        const high = DEFAULT_DIFFICULTY * 2n;
        await perp.setDifficulty(high);
        const index = await perp.getIndex();
        const spot = hashprice(blockReward(1n, p.eraLength), high, p.unitHashrate);
        const flat = entryFee(UNIT, index, p);
        const lead = mulDivUp(UNIT, index - spot, WAD);
        expect((await perp.previewPosition(long.id)).exitFee).to.equal(flat + lead);
        // The short is leaving a move in its favour, and pays the flat fee alone.
        expect((await perp.previewPosition(short.id)).exitFee).to.equal(flat);

        const shortBefore = await perp.previewEquity(short.id);
        const receipt = await (await perp.connect(alice).closePosition(long.id, 0)).wait();
        const closed = receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l?.name === "PositionClosed");
        const at = closed.args.index;
        const charged = entryFee(UNIT, at, p) + mulDivUp(UNIT, at - spot, WAD);
        expect([closed.args.feeToLongs, closed.args.feeToShorts]).to.deep.equal([0n, charged]);
        expect(closed.args.paid).to.equal(closed.args.equity - charged);
        // The short keeps what it would have made from the fall the long escaped.
        expect(await perp.previewEquity(short.id)).to.be.gte(shortBefore + charged);
      });

      it("adds the lead to what the leaver's own side is paid for the exposure it leaves them", async function () {
        const { perp, alice, bob, carol, p } = await loadFixture(withFeeAndLag);
        const first = await open(perp, alice, true, UNIT, { margin: 5n * WAD });
        const second = await open(perp, bob, true, UNIT, { margin: 5n * WAD });
        await open(perp, carol, false, UNIT, { margin: 5n * WAD });
        await perp.setDifficulty(DEFAULT_DIFFICULTY * 2n);
        const spot = hashprice(blockReward(1n, p.eraLength), DEFAULT_DIFFICULTY * 2n, p.unitHashrate);
        // Two longs share one unit of match. If the first leaves, the short is still fully
        // matched and the second long carries the first's half unit into the fall: the fee on
        // half a unit, lead included, to the second long.
        const secondBefore = await perp.previewEquity(second.id);
        const receipt = await (await perp.connect(alice).closePosition(first.id, 0)).wait();
        const closed = receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l?.name === "PositionClosed");
        const lead = entryFee(UNIT / 2n, closed.args.index, p) + mulDivUp(UNIT / 2n, closed.args.index - spot, WAD);
        expect(lead).to.be.gt(notionalOf(UNIT, closed.args.index) / 5n);
        expect([closed.args.feeToLongs, closed.args.feeToShorts]).to.deep.equal([lead, 0n]);
        expect(closed.args.paid).to.equal(closed.args.equity - lead);
        // One block of the fall on half a unit is the second long's own; the rest is the lead.
        const after = await perp.previewEquity(second.id);
        expect(after).to.be.closeTo(secondBefore + lead, lead / 100n);
        expect((await perp.previewPosition(second.id)).effectiveSize).to.equal(UNIT);
      });

      it("takes no more than the position is paid", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT, { margin: 10n * WAD });
        const short = await open(perp, bob, false, UNIT);
        // The index rises until the short has less left than the fee on its notional.
        await scaleIndex(perp, 249n, 100n);
        await perp.poke();
        const index = await perp.getIndex();
        const view = await perp.previewPosition(short.id);
        expect(view.closeValue).to.be.gt(0n);
        expect(view.closeValue).to.be.lt(entryFee(UNIT, index, p));
        expect(view.exitFee).to.equal(view.closeValue);
        const longBefore = await perp.previewEquity(long.id);
        await expect(perp.connect(bob).closePosition(short.id, 0))
          .to.emit(perp, "PositionClosed")
          .withArgs(short.id, bob.address, view.equity, 0, index, view.closeValue, 0);
        expect(await perp.previewEquity(long.id)).to.equal(longBefore + view.closeValue);
      });

      it("takes no more than the position is paid when the lead is owed to its own side", async function () {
        // A leveraged market, so that a position can be worth less than the lead on its exposure.
        const { perp, alice, bob, carol } = await fixture({
          feeRatio: WAD / 100n,
          fundingK: 0n,
          emaWindowBlocks: 270n,
          initialMarginRatio: WAD / 5n,
          maintenanceMarginRatio: WAD / 10n,
          liquidationPenaltyRatio: WAD / 50n,
        });
        const first = await open(perp, alice, true, UNIT);
        const second = await open(perp, bob, true, UNIT, { margin: 5n * WAD });
        await open(perp, carol, false, UNIT, { margin: 5n * WAD });
        // Difficulty triples: the index is about to lose two thirds. The first long would pass
        // half a unit of that to the second, a lead of a third of its notional, with a fifth held.
        await perp.setDifficulty(DEFAULT_DIFFICULTY * 3n);
        const view = await perp.previewPosition(first.id);
        expect(view.closeValue).to.be.gt(0n);
        expect(view.exitFee).to.equal(view.closeValue);
        const secondBefore = await perp.previewEquity(second.id);

        const receipt = await (await perp.connect(alice).closePosition(first.id, 0)).wait();
        const closed = receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l?.name === "PositionClosed");
        expect(closed.args.paid).to.equal(0n);
        expect(closed.args.equity).to.be.gt(0n);
        expect([closed.args.feeToLongs, closed.args.feeToShorts]).to.deep.equal([closed.args.equity, 0n]);
        // The second long has all of it, and a block of the fall on its own half unit.
        expect(await perp.previewEquity(second.id)).to.be.closeTo(
          secondBefore + closed.args.equity,
          first.notional / 100n,
        );
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      });

      it("counts the caller's minimum after the fee", async function () {
        const { perp, alice, bob, p } = await loadFixture(withFee);
        await open(perp, alice, true, UNIT);
        const short = await open(perp, bob, false, UNIT);
        const fee = entryFee(UNIT, await perp.getIndex(), p);
        await expect(perp.connect(bob).closePosition(short.id, short.margin - fee + 1n))
          .to.be.revertedWithCustomError(perp, "PaidBelowMinimum")
          .withArgs(short.margin - fee, short.margin - fee + 1n);
        await perp.connect(bob).closePosition(short.id, short.margin - fee);
      });

      it("is charged on a liquidation too, after the bounty", async function () {
        const { perp, alice, bob, keeper, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT, { margin: 10n * WAD });
        const short = await open(perp, bob, false, UNIT);
        await scaleIndex(perp, 15n, 10n);
        await perp.poke();
        const view = await perp.previewPosition(short.id);
        expect(view.liquidatable).to.equal(true);
        const index = await perp.getIndex();
        const fee = entryFee(UNIT, index, p);
        const penalty = penaltyOf(UNIT, index, p);
        expect(view.exitFee).to.equal(fee);
        const longBefore = await perp.previewEquity(long.id);
        const before = await perp.marginBalance(bob.address);

        // Being liquidated is not a cheaper way out than closing: the long is paid for losing
        // its counterparty either way.
        await expect(perp.connect(keeper).liquidate(short.id))
          .to.emit(perp, "PositionLiquidated")
          .withArgs(
            short.id,
            bob.address,
            keeper.address,
            view.equity,
            penalty,
            view.equity - penalty - fee,
            index,
            fee,
            0,
          );
        expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
        expect(await perp.marginBalance(bob.address)).to.equal(before + view.closeValue - penalty - fee);
        expect(await perp.previewEquity(long.id)).to.equal(longBefore + fee);
      });

      it("leaves the bounty whole when a liquidated position cannot pay both", async function () {
        const { perp, alice, bob, keeper, p } = await loadFixture(withFee);
        const long = await open(perp, alice, true, UNIT, { margin: 10n * WAD });
        const short = await open(perp, bob, false, UNIT);
        // +137.5%: the short is left about 5.3% of its notional, more than the bounty of 5% and
        // less than the bounty and the fee of 1%.
        await scaleIndex(perp, 2375n, 1000n);
        await perp.poke();
        const view = await perp.previewPosition(short.id);
        const index = await perp.getIndex();
        const penalty = penaltyOf(UNIT, index, p);
        expect(view.equity).to.be.gt(penalty);
        expect(view.equity).to.be.lt(penalty + entryFee(UNIT, index, p));
        const longBefore = await perp.previewEquity(long.id);
        const before = await perp.marginBalance(bob.address);

        await expect(perp.connect(keeper).liquidate(short.id))
          .to.emit(perp, "PositionLiquidated")
          .withArgs(short.id, bob.address, keeper.address, view.equity, penalty, 0, index, view.equity - penalty, 0);
        expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
        expect(await perp.marginBalance(bob.address)).to.equal(before);
        expect(await perp.previewEquity(long.id)).to.equal(longBefore + view.equity - penalty);
      });
    });
  });

  describe("limits", function () {
    it("caps open interest on each side at the deployment's limit", async function () {
      const { perp, alice, bob } = await fixture({ maxOpenInterest: 5n * UNIT });
      expect(await perp.MAX_OPEN_INTEREST()).to.equal(5n * UNIT);
      await open(perp, alice, true, 3n * UNIT);
      await open(perp, alice, true, 2n * UNIT); // exactly at the limit
      const margin = 10n * ETHER;
      await expect(
        perp.connect(alice).openPosition(true, 10n ** 12n, margin, 0, MAX_UINT, MAX_UINT, { value: margin }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      // The other side has its own allowance.
      await open(perp, bob, false, 5n * UNIT);
      await expect(
        perp.connect(bob).openPosition(false, 10n ** 12n, margin, 0, MAX_UINT, MAX_UINT, { value: margin }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
    });

    it("refuses to close for less than the caller's minimum", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 9n, 10n);
      await perp.poke();
      const worth = (await perp.previewPosition(long.id)).closeValue;
      await expect(perp.connect(alice).closePosition(long.id, worth + 1n))
        .to.be.revertedWithCustomError(perp, "PaidBelowMinimum")
        .withArgs(worth, worth + 1n);
      expect(await perp.connect(alice).closePosition.staticCall(long.id, worth)).to.equal(worth);
      await perp.connect(alice).closePosition(long.id, worth);
      expect(await perp.marginBalance(alice.address)).to.be.gte(worth);
    });

    it("protects a closing position from a pot that cannot pay it", async function () {
      const { perp, alice, bob, carol } = await loadFixture(noFunding);
      const thin = await open(perp, alice, false, 10n * UNIT);
      const fat = await open(perp, carol, false, UNIT, { margin: 30n * thin.notional });
      await open(perp, bob, true, 11n * UNIT, { margin: 40n * thin.notional });
      await scaleIndex(perp, 3n, 1n);
      await perp.poke();
      // The thin short is under water, so the pot holds less than the fat one's equity.
      const view = await perp.previewPosition(fat.id);
      expect(view.closeValue).to.be.lt(view.equity);
      await expect(perp.connect(carol).closePosition(fat.id, view.equity))
        .to.be.revertedWithCustomError(perp, "PaidBelowMinimum")
        .withArgs(view.closeValue, view.equity);
    });
  });

  describe("views", function () {
    it("reports the market as of the latest block, including accrual not yet stored", async function () {
      const { perp, alice, bob, p } = await loadFixture(base);
      const long = await open(perp, alice, true, 3n * UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;
      await scaleIndex(perp, 5n, 4n);
      await mine(10);

      const latest = BigInt(await ethers.provider.getBlockNumber());
      const last = await perp.lastAccrualBlock();
      const difficulty = (DEFAULT_DIFFICULTY * 4n) / 5n;
      const index = hashprice(5n * WAD, difficulty, p.unitHashrate);
      const rate = fundingRateOf(3n * UNIT, UNIT, p);
      const net = index - entry - fundingOwed(UNIT, rate, latest - last, index, p);

      const m = await perp.getMarket();
      expect(m.blockNumber).to.equal(latest);
      expect(m.index).to.equal(index);
      expect(m.mark).to.equal(index + index / 20n);
      expect(m.fundingRate).to.equal(rate);
      expect(m.skew).to.equal(WAD / 2n);
      expect(m.spotDifficulty).to.equal(difficulty);
      expect(m.emaDifficulty).to.equal(difficulty);
      expect(m.blockReward).to.equal(5n * WAD);
      expect(m.longOpenInterest).to.equal(3n * UNIT);
      expect(m.shortOpenInterest).to.equal(UNIT);
      expect(m.longPot).to.equal(long.margin + net);
      expect(m.shortPot).to.equal(short.margin - net);
      expect(m.openPositionCount).to.equal(2);
      expect(m.lastAccrualBlock).to.equal(last);
      expect(m.totalMarginBalance).to.equal(await perp.totalMarginBalance());
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + net, DUST);
      // Storage still holds the state as of the last accrual.
      expect((await perp.longSide()).pot).to.equal(long.margin);
      expect(await perp.lastIndex()).to.equal(entry);

      // Once written, views and storage agree exactly.
      await perp.poke();
      const after = await perp.getMarket();
      expect((await perp.longSide()).pot).to.equal(after.longPot);
      expect((await perp.shortSide()).pot).to.equal(after.shortPot);
      expect((await perp.longSide()).openInterest).to.equal(after.longOpenInterest);
      expect(await perp.lastIndex()).to.equal(after.index);
      expect(await perp.emaDifficulty()).to.equal(after.emaDifficulty);
      const page = await perp.getOpenPositions(0, 10);
      expect(page[0].equity).to.equal(await perp.previewEquity(long.id));
      expect(page[1].equity).to.equal((await perp.previewPosition(short.id)).equity);
      expect(page[0].position.owner).to.equal(alice.address);
    });

    it("pages through open positions", async function () {
      const { perp, alice } = await loadFixture(base);
      for (let i = 0; i < 5; i++) await open(perp, alice, i % 2 === 0, UNIT);
      expect((await perp.getOpenPositions(0, 2)).map((v) => v.id)).to.deep.equal([1n, 2n]);
      expect((await perp.getOpenPositions(2, 2)).map((v) => v.id)).to.deep.equal([3n, 4n]);
      expect((await perp.getOpenPositions(4, 2)).map((v) => v.id)).to.deep.equal([5n]);
      expect(await perp.getOpenPositions(5, 2)).to.deep.equal([]);
      expect((await perp.getOpenPositions(0, 0)).length).to.equal(0);
    });
  });

  describe("liveness", function () {
    it("accrues after a very long silence without reverting", async function () {
      // An era length far beyond the test keeps the reward constant across the gap; the funding
      // parameters put the rate at its 10% per block cap.
      const { perp, alice, bob } = await fixture({
        eraLength: 10n ** 12n,
        fundingIntervalBlocks: 1n,
        premiumScale: WAD / 2n,
        fundingK: 100n * WAD,
        fundingCap: WAD / 10n,
      });
      const long = await open(perp, alice, true, 2n * UNIT);
      const short = await open(perp, bob, false, UNIT);
      await mine(50_000_000);
      await perp.poke();
      // Fifty million blocks of capped funding is far more than the long pot holds: the transfer
      // is capped at the pot, not reverted.
      const m = await perp.getMarket();
      expect(m.longPot).to.equal(0);
      expect(m.shortPot).to.equal(long.margin + short.margin);
      await perp.connect(alice).closePosition(long.id, 0);
      await perp.connect(bob).closePosition(short.id, 0);
      const balance = await perp.marginBalance(bob.address);
      expect(balance).to.be.closeTo(long.margin + short.margin, 10n ** 12n + DUST);
      await perp.connect(bob).withdraw(balance);
    });

    it("survives the extremes of difficulty", async function () {
      const { perp, alice, bob } = await fixture({ unitHashrate: 10n ** 18n, minNotional: 0n });
      // One exahash per unit: the smallest size already has a notional of 216 coins.
      await open(perp, alice, true, 10n ** 12n);
      await open(perp, bob, false, 10n ** 12n);
      for (const difficulty of [1n, 2n ** 128n - 1n, 2n ** 255n, MAX_UINT, 1n, DEFAULT_DIFFICULTY]) {
        await perp.setDifficulty(difficulty);
        await perp.poke();
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      }
    });
  });
});

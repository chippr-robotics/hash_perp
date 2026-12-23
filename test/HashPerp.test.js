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
      "average window above 1e6": { emaWindowBlocks: 1_000_001n },
      "zero funding interval": { fundingIntervalBlocks: 0n },
      "funding interval above 1e6": { fundingIntervalBlocks: 1_000_001n },
      "zero maintenance margin": { maintenanceMarginRatio: 0n },
      "initial margin not above maintenance": { initialMarginRatio: (WAD * 115n) / 100n },
      "initial margin above 100x": { initialMarginRatio: 100n * WAD + 1n },
      "penalty above maintenance": { liquidationPenaltyRatio: (WAD * 116n) / 100n },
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
        liquidationPenaltyRatio: (WAD * 115n) / 100n,
        premiumScale: WAD - 1n,
        fundingK: 1000n * WAD,
        fundingCap: WAD,
        minNotional: 0n,
      });
      expect(await perp.getIndex()).to.be.gt(0);
    });
  });

  describe("deposit and withdraw", function () {
    it("credits deposits and plain transfers to the sender", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      await expect(perp.connect(alice).deposit({ value: ETHER }))
        .to.emit(perp, "Deposited")
        .withArgs(alice.address, ETHER);
      await expect(bob.sendTransaction({ to: await perp.getAddress(), value: 2n * ETHER }))
        .to.emit(perp, "Deposited")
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
        openPosition: [true, UNIT, ETHER / 2n, 0n, MAX_UINT],
        closePosition: [1n],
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

      await expect(perp.connect(alice).openPosition(true, size, margin, 0, MAX_UINT, { value: margin + ETHER }))
        .to.emit(perp, "PositionOpened")
        .withArgs(1, alice.address, true, size, margin, index, notional);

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
      await perp.connect(alice).openPosition(false, size, margin, 0, MAX_UINT);
      expect(await perp.marginBalance(alice.address)).to.equal(0);
      expect((await perp.getMarket()).shortPot).to.equal(margin);
    });

    it("requires the initial margin, rounded up", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const size = 3n * UNIT + 7n;
      const required = initialMargin(size, await perp.getIndex(), p);
      await expect(perp.connect(alice).openPosition(true, size, required - 1n, 0, MAX_UINT, { value: required }))
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(required - 1n, required);
      await perp.connect(alice).openPosition(true, size, required, 0, MAX_UINT, { value: required });
    });

    it("reverts when the caller's balance does not cover the margin", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await expect(perp.connect(alice).openPosition(true, UNIT, margin, 0, MAX_UINT, { value: margin - 1n }))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(margin - 1n, margin);
    });

    it("enforces the index band for both sides", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const index = await perp.getIndex();
      const margin = initialMargin(UNIT, index, p);
      for (const isLong of [true, false]) {
        await expect(perp.connect(alice).openPosition(isLong, UNIT, margin, 0, index - 1n, { value: margin }))
          .to.be.revertedWithCustomError(perp, "IndexOutOfRange")
          .withArgs(index, 0, index - 1n);
        await expect(perp.connect(alice).openPosition(isLong, UNIT, margin, index + 1n, MAX_UINT, { value: margin }))
          .to.be.revertedWithCustomError(perp, "IndexOutOfRange")
          .withArgs(index, index + 1n, MAX_UINT);
        await perp.connect(alice).openPosition(isLong, UNIT, margin, index, index, { value: margin });
      }
    });

    it("never asks for more margin than the top of the band implies", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const index = await perp.getIndex();
      const maxIndex = (index * 101n) / 100n;
      const margin = initialMargin(UNIT, maxIndex, p);
      // The index rises 0.9% before the order is mined: still inside the band, still covered.
      await scaleIndex(perp, 1009n, 1000n);
      await perp.connect(alice).openPosition(false, UNIT, margin, (index * 99n) / 100n, maxIndex, { value: margin });
      expect(await perp.getIndex()).to.be.gt(index);
    });

    it("rejects sizes below the minimum and notionals below the floor", async function () {
      const { perp, alice } = await loadFixture(base);
      await expect(
        perp.connect(alice).openPosition(true, 10n ** 12n - 1n, ETHER, 0, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "SizeTooSmall");
      await expect(
        perp.connect(alice).openPosition(true, 10n ** 12n, ETHER, 0, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "NotionalTooSmall");
    });

    it("caps open interest per side", async function () {
      // One hash per second per unit makes the index 216 wei, so the cap is affordable in a test.
      const { perp, alice, bob } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      const cap = await perp.MAX_OPEN_INTEREST();
      await open(perp, alice, true, cap);
      await expect(
        perp.connect(bob).openPosition(true, 10n ** 12n, ETHER, 0, MAX_UINT, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      await open(perp, bob, false, cap);
      await mine(1000);
      await perp.poke();
    });

    it("refuses to open while the index rounds to zero", async function () {
      const { perp, alice } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      await perp.setDifficulty(10n ** 30n);
      await expect(
        perp.connect(alice).openPosition(true, UNIT, ETHER, 0, MAX_UINT, { value: ETHER }),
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

    it("steps the index down 20% at an era boundary and pays shorts", async function () {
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
      await perp.poke(); // block boundary + 1 is the first block of era 1
      const index = await perp.getIndex();
      expect(index).to.equal((entry * 4n) / 5n);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(short.margin + entry / 5n, DUST);
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin - entry / 5n, DUST);
    });
  });

  describe("difficulty average", function () {
    it("moves by elapsed/window towards the current difficulty", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 100n });
      const start = await perp.emaDifficulty();
      await perp.setDifficulty(start * 2n);
      const last = await perp.lastAccrualBlock();
      await mine(23);
      await perp.poke();
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      expect(await perp.emaDifficulty()).to.equal(start + (start * elapsed) / 100n);

      const ema = await perp.emaDifficulty();
      await perp.setDifficulty(start / 2n);
      await perp.poke();
      expect(await perp.emaDifficulty()).to.equal(ema - ((ema - start / 2n) * 2n) / 100n);
    });

    it("snaps to the current difficulty once a full window has passed", async function () {
      const { perp } = await fixture({ emaWindowBlocks: 100n });
      await perp.setDifficulty(DEFAULT_DIFFICULTY * 3n);
      await mine(250);
      await perp.poke();
      expect(await perp.emaDifficulty()).to.equal(DEFAULT_DIFFICULTY * 3n);
    });

    it("updates once per block and reports the pending value in views", async function () {
      const { perp, p } = await fixture({ emaWindowBlocks: 10n });
      await perp.setDifficulty(DEFAULT_DIFFICULTY * 2n);
      const last = await perp.lastAccrualBlock();
      // A view runs in the latest block: one block has passed since deployment.
      const emaAt = (block) => DEFAULT_DIFFICULTY + (DEFAULT_DIFFICULTY * (block - last)) / 10n;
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
      const { perp, alice, bob, carol } = await loadFixture(noFunding);
      const fat = await open(perp, carol, false, UNIT, { margin: 5n * ETHER });
      const thin = await open(perp, alice, false, UNIT);
      await open(perp, bob, true, 2n * UNIT, { margin: 5n * ETHER });
      await scaleIndex(perp, 3n, 1n); // the index triples: each short unit loses twice its entry notional
      await perp.poke();
      expect(await perp.previewEquity(thin.id)).to.be.lt(0);
      await expect(perp.connect(alice).removeMargin(thin.id, 1n))
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(0, mulDivUp(thin.notional, (WAD * 150n) / 100n, WAD));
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
      await expect(perp.connect(bob).closePosition(pos.id)).to.be.revertedWithCustomError(perp, "NotPositionOwner");
    });

    it("reverts for positions that do not exist", async function () {
      const { perp, alice } = await loadFixture(base);
      for (const call of [
        () => perp.connect(alice).closePosition(7),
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

      expect(await perp.connect(alice).closePosition.staticCall(long.id)).to.equal(equity);
      await expect(perp.connect(alice).closePosition(long.id))
        .to.emit(perp, "PositionClosed")
        .withArgs(long.id, alice.address, equity, equity, index);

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
      await perp.connect(bob).closePosition(ids[1]);
      await perp.connect(bob).closePosition(ids[4]);
      await perp.connect(alice).closePosition(ids[0]);

      const page = await perp.getOpenPositions(0, 10);
      expect(page.map((v) => v.id).sort()).to.deep.equal([ids[2], ids[3]].sort());
      for (const v of page) {
        expect((await perp.getPosition(v.id)).listIndex).to.equal(page.findIndex((x) => x.id === v.id));
      }
      await perp.connect(carol).closePosition(ids[2]);
      await perp.connect(alice).closePosition(ids[3]);
      expect(await perp.openPositionCount()).to.equal(0);
      expect(await perp.getOpenPositions(0, 10)).to.deep.equal([]);
    });
  });

  describe("liquidate", function () {
    it("rejects healthy positions", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 7n, 10n); // -30%: equity 1.2x notional, above 1.15x
      await perp.poke();
      const equity = await perp.previewEquity(long.id);
      const maintenance = mulDiv(long.notional, p.maintenanceMarginRatio, WAD);
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(false);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.be.revertedWithCustomError(perp, "NotLiquidatable")
        .withArgs(equity, maintenance);
    });

    it("closes a long below maintenance, pays the bounty and returns the rest", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 6n, 10n); // -40%: equity about 1.1x notional
      await perp.poke();

      const view = await perp.previewPosition(long.id);
      expect(view.liquidatable).to.equal(true);
      expect(view.maintenanceMargin).to.equal(mulDiv(long.notional, p.maintenanceMarginRatio, WAD));
      const bounty = mulDiv(long.notional, p.liquidationPenaltyRatio, WAD);
      const before = await perp.marginBalance(alice.address);

      expect(await perp.connect(keeper).liquidate.staticCall(long.id)).to.equal(bounty);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "PositionLiquidated")
        .withArgs(
          long.id,
          alice.address,
          keeper.address,
          view.equity,
          bounty,
          view.equity - bounty,
          await perp.getIndex(),
        );

      expect(await perp.marginBalance(keeper.address)).to.equal(bounty);
      expect(await perp.marginBalance(alice.address)).to.equal(before + view.equity - bounty);
      expect(await perp.openPositionCount()).to.equal(1);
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
      // The long pays 10% of the matched notional per block: 35% of its notional takes 4 blocks.
      await mine(5);
      await perp.poke();
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(true);
      await perp.connect(keeper).liquidate(long.id);
    });

    it("pays no more than the position is worth when equity is below the bounty", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(noFunding);
      const short = await open(perp, alice, false, UNIT);
      await open(perp, bob, true, UNIT);
      // +148% leaves the short about 2% of entry notional, under the 5% bounty.
      await scaleIndex(perp, 248n, 100n);
      await perp.poke();
      const equity = await perp.previewEquity(short.id);
      expect(equity).to.be.gt(0);
      expect(equity).to.be.lt(mulDiv(short.notional, (WAD * 5n) / 100n, WAD));
      await perp.connect(keeper).liquidate(short.id);
      expect(await perp.marginBalance(keeper.address)).to.equal(equity);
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

    it("charges a liquidated position's shortfall to its own side", async function () {
      const { perp, keeper, thin, fat, long } = await loadFixture(underwater);
      const shortfall = await perp.previewEquity(thin.id);
      expect(shortfall).to.be.lt(0);
      const fatBefore = await perp.previewEquity(fat.id);
      const longBefore = await perp.previewEquity(long.id);

      await expect(perp.connect(keeper).liquidate(thin.id))
        .to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, shortfall);

      expect(await perp.marginBalance(keeper.address)).to.equal(0);
      expect(await perp.previewEquity(fat.id)).to.be.closeTo(fatBefore + shortfall, DUST);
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

      await expect(perp.connect(carol).closePosition(fat.id))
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
      const tx = await perp.connect(alice).closePosition(short.id);
      const receipt = await tx.wait();
      const names = receipt.logs.map((l) => perp.interface.parseLog(l)?.name);
      expect(names).to.not.include("Mutualised");
      expect(await perp.marginBalance(alice.address)).to.be.lte(10n ** 12n);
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
      await perp.connect(alice).closePosition(long.id);
      await perp.connect(bob).closePosition(short.id);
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

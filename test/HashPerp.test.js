const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  MAX_UINT,
  params,
  deployPerp,
  mulDiv,
  blockReward,
  hashprice,
  fundingRateOf,
  fundingOwed,
  notionalOf,
  initialMargin,
  maintenanceMargin,
  penaltyOf,
  eventsOf,
  request,
  mineToDue,
  settleQueue,
  open,
  close,
  paramsOf,
  balanceOf,
  mine,
  inverseOf,
} = require("./helpers");

const ETHER = WAD;
// Rounding tolerance for a single position: a couple of wei.
const DUST = 3n;
const BOUNTY = 10n ** 15n;

async function fixture(overrides = {}) {
  const [alice, bob, carol, keeper] = await ethers.getSigners();
  const perp = await deployPerp(overrides);
  return { perp, alice, bob, carol, keeper, p: await paramsOf(perp) };
}

const base = () => fixture();
const noFunding = () => fixture({ fundingK: 0n });
const withBounty = () => fixture({ fundingK: 0n, executionBounty: BOUNTY });

/** Sets difficulty so the index becomes `numerator / denominator` of what it is at the default. */
async function scaleIndex(perp, numerator, denominator) {
  await perp.setDifficulty((DEFAULT_DIFFICULTY * denominator) / numerator);
}

const latest = async () => BigInt(await ethers.provider.getBlockNumber());

/** What the contract holds, and what it owes: balances, pots, margin not yet on a side, bounties. */
async function solvency(perp) {
  const m = await perp.getMarket();
  const held = await balanceOf(await perp.getAddress());
  const escrow = m.queuedRequests * (await perp.EXECUTION_BOUNTY());
  return { held, accounted: m.totalMarginBalance + m.longPot + m.shortPot + m.pendingMargin + escrow, m };
}

describe("HashPerp", function () {
  describe("deployment", function () {
    it("stores the parameters and starts at the current index", async function () {
      const { perp, p } = await loadFixture(base);
      expect(await paramsOf(perp)).to.deep.equal(params());
      const block = await latest();
      const expected = hashprice(blockReward(block, p.eraLength), DEFAULT_DIFFICULTY, p.unitHashrate);
      expect(await perp.lastIndex()).to.equal(expected);
      expect(await perp.getIndex()).to.equal(expected);
      expect(await perp.lastInverse()).to.equal(inverseOf(DEFAULT_DIFFICULTY));
      expect(await perp.nextPositionId()).to.equal(1);
      expect(await perp.MIN_SIZE()).to.equal(10n ** 12n);
      expect(await perp.MAX_OPEN_INTEREST()).to.equal(10n ** 30n);
      expect(await perp.NOTICE_BLOCKS()).to.equal(5);
      expect(await perp.EXECUTION_BOUNTY()).to.equal(0);
      expect(await perp.REQUESTS_PER_CALL()).to.equal(2);
    });

    const invalid = {
      "zero era length": { eraLength: 0n },
      "zero unit": { unitHashrate: 0n },
      "unit above 1e18": { unitHashrate: 10n ** 18n + 1n },
      "no notice": { noticeBlocks: 0n },
      "notice above 1e6 blocks": { noticeBlocks: 1_000_001n },
      "zero funding interval": { fundingIntervalBlocks: 0n },
      "funding interval above 1e6": { fundingIntervalBlocks: 1_000_001n },
      "zero maintenance margin": { maintenanceMarginRatio: 0n },
      "maintenance margin above 100%": { maintenanceMarginRatio: WAD + 1n },
      "initial margin not above maintenance": { initialMarginRatio: (WAD * 85n) / 100n },
      "initial margin above 100x": { initialMarginRatio: 100n * WAD + 1n },
      "close-out margin not below maintenance": { closeoutMarginRatio: (WAD * 85n) / 100n },
      "penalty above the close-out margin": { liquidationPenaltyRatio: WAD / 4n + 1n },
      "open interest cap below the smallest position": { maxOpenInterest: 10n ** 12n - 1n },
      "open interest cap above 1e30": { maxOpenInterest: 10n ** 30n + 1n },
      "premium scale of 100%": { premiumScale: WAD },
      "funding K above 1000": { fundingK: 1000n * WAD + 1n },
      "funding cap above 100%": { fundingCap: WAD + 1n },
      "a bounty above one coin": { executionBounty: WAD + 1n },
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
        noticeBlocks: 1_000_000n,
        fundingIntervalBlocks: 1_000_000n,
        initialMarginRatio: 100n * WAD,
        maintenanceMarginRatio: WAD,
        closeoutMarginRatio: WAD - 1n,
        liquidationPenaltyRatio: WAD - 1n,
        premiumScale: WAD - 1n,
        fundingK: 1000n * WAD,
        fundingCap: WAD,
        minNotional: 0n,
        maxOpenInterest: 10n ** 12n,
        executionBounty: WAD,
      });
      expect(await perp.getIndex()).to.be.gt(0);
      const shortest = await deployPerp({ noticeBlocks: 1n });
      expect(await shortest.NOTICE_BLOCKS()).to.equal(1);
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
        poke: [1n],
        deposit: [],
        fundReadings: [],
        withdraw: [1n],
        requestOpen: [true, UNIT, ETHER / 2n],
        requestClose: [1n],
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
      expect(await perp.marginBalance(await actor.getAddress())).to.equal(ETHER - 9000n);
      expect(await perp.positionCount()).to.equal(0);
    });

    it("reverts a withdrawal the receiver refuses and keeps the balance", async function () {
      const { perp } = await loadFixture(base);
      const actor = await (await ethers.getContractFactory("ReentrantDepositor")).deploy(await perp.getAddress());
      await actor.deposit({ value: ETHER });
      await actor.configure("0x", true);
      await expect(actor.withdraw(ETHER / 2n)).to.be.revertedWithCustomError(perp, "TransferFailed");
      expect(await perp.marginBalance(await actor.getAddress())).to.equal(ETHER);
    });

    it("does not execute requests on a deposit or a withdrawal", async function () {
      const { perp, alice, bob } = await loadFixture(withBounty);
      await request(perp, alice, true, UNIT);
      await mine(10);
      await perp.connect(bob).deposit({ value: ETHER });
      await perp.connect(bob).withdraw(ETHER);
      expect(await perp.queuedRequests()).to.equal(1);
      expect(await perp.marginBalance(bob.address)).to.equal(0);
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

  describe("requestOpen", function () {
    it("locks the margin and the bounty, and records a position that is not yet active", async function () {
      const { perp, alice, p } = await loadFixture(withBounty);
      const size = 10n * UNIT;
      const index = await perp.getIndex();
      const margin = initialMargin(size, index, p);
      const block = (await latest()) + 1n;

      await expect(perp.connect(alice).requestOpen(true, size, margin, { value: margin + BOUNTY + ETHER }))
        .to.emit(perp, "PositionRequested")
        .withArgs(1, alice.address, true, size, margin, block + p.noticeBlocks);

      const stored = await perp.getPosition(1);
      expect(stored.owner).to.equal(alice.address);
      expect(stored.isLong).to.equal(true);
      expect(stored.active).to.equal(false);
      expect(stored.size).to.equal(size);
      expect(stored.margin).to.equal(margin);
      expect(stored.activeFromBlock).to.equal(block + p.noticeBlocks);
      expect(stored.closeFromBlock).to.equal(0);
      expect(await perp.marginBalance(alice.address)).to.equal(ETHER);
      expect(await perp.positionCount()).to.equal(1);
      expect(await perp.nextPositionId()).to.equal(2);
      expect(await perp.pendingMargin()).to.equal(margin);
      expect(await perp.queuedRequests()).to.equal(1);

      // On no side yet: no open interest, nothing in a pot.
      const m = await perp.getMarket();
      expect(m.longOpenInterest).to.equal(0);
      expect(m.longPending).to.equal(size);
      expect(m.shortPending).to.equal(0);
      expect(m.longPot).to.equal(0);
      expect(m.pendingMargin).to.equal(margin);
      expect(m.queuedRequests).to.equal(1);
      expect(m.nextExecutableFromBlock).to.equal(block + p.noticeBlocks);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
      expect(held).to.equal(margin + BOUNTY + ETHER);
    });

    it("draws the margin and the bounty from the existing balance when no value is sent", async function () {
      const { perp, alice, p } = await loadFixture(withBounty);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await perp.connect(alice).deposit({ value: margin + BOUNTY });
      await perp.connect(alice).requestOpen(false, UNIT, margin);
      expect(await perp.marginBalance(alice.address)).to.equal(0);
      expect((await perp.getMarket()).shortPending).to.equal(UNIT);
    });

    it("requires the initial margin at the index now, rounded up", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const size = 3n * UNIT + 7n;
      const required = initialMargin(size, await perp.getIndex(), p);
      await expect(perp.connect(alice).requestOpen(true, size, required - 1n, { value: required }))
        .to.be.revertedWithCustomError(perp, "InsufficientMargin")
        .withArgs(required - 1n, required);
      await perp.connect(alice).requestOpen(true, size, required, { value: required });
    });

    it("reverts when the caller's balance does not cover the margin and the bounty", async function () {
      const { perp, alice, p } = await loadFixture(withBounty);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await expect(perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + BOUNTY - 1n }))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(margin + BOUNTY - 1n, margin + BOUNTY);
      await perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + BOUNTY });
    });

    it("rejects sizes below the minimum and notionals below the floor", async function () {
      const { perp, alice } = await loadFixture(base);
      await expect(
        perp.connect(alice).requestOpen(true, 10n ** 12n - 1n, ETHER, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "SizeTooSmall");
      await expect(
        perp.connect(alice).requestOpen(true, 10n ** 12n, ETHER, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "NotionalTooSmall");
    });

    it("caps open interest per side", async function () {
      // One hash per second per unit makes the index 216 wei, so the cap is affordable in a test.
      const { perp, alice, bob } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      const cap = await perp.MAX_OPEN_INTEREST();
      await open(perp, alice, true, cap);
      await expect(
        perp.connect(bob).requestOpen(true, 10n ** 12n, ETHER, { value: ETHER }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      await open(perp, bob, false, cap);
      await mine(1000);
      await perp.poke(0);
    });

    it("counts positions that are waiting against the cap", async function () {
      const { perp, alice, bob } = await fixture({ maxOpenInterest: 5n * UNIT });
      expect(await perp.MAX_OPEN_INTEREST()).to.equal(5n * UNIT);
      await open(perp, alice, true, 3n * UNIT);
      await request(perp, alice, true, 2n * UNIT); // waiting, and exactly at the limit
      const margin = 10n * ETHER;
      await expect(
        perp.connect(alice).requestOpen(true, 10n ** 12n, margin, { value: margin }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      // The other side has its own allowance.
      await request(perp, bob, false, 5n * UNIT);
      await expect(
        perp.connect(bob).requestOpen(false, 10n ** 12n, margin, { value: margin }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
      // A close frees its size.
      await close(perp, alice, 1n);
      await perp.connect(alice).requestOpen(true, 3n * UNIT, margin, { value: margin });
      await expect(
        perp.connect(alice).requestOpen(true, 10n ** 12n, margin, { value: margin }),
      ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
    });

    it("refuses a request while the index rounds to zero", async function () {
      const { perp, alice } = await fixture({ unitHashrate: 1n, minNotional: 0n });
      await perp.setDifficulty(10n ** 30n);
      await expect(perp.connect(alice).requestOpen(true, UNIT, ETHER, { value: ETHER })).to.be.revertedWithCustomError(
        perp,
        "IndexUnavailable",
      );
    });

    it("gives a waiting position no exposure, no funding and nothing to liquidate", async function () {
      const { perp, alice, bob, carol, keeper } = await fixture({ noticeBlocks: 50n });
      const long = await open(perp, alice, true, 2n * UNIT);
      const short = await open(perp, bob, false, UNIT);
      const waiting = await request(perp, carol, false, UNIT);
      const before = await perp.getMarket();
      await scaleIndex(perp, 3n, 1n);
      await mine(20);
      await perp.poke(0);

      const view = await perp.previewPosition(waiting.id);
      expect(view.equity).to.equal(waiting.margin);
      expect(view.closeValue).to.equal(waiting.margin);
      expect(view.effectiveSize).to.equal(0);
      // Its margin is under the maintenance level of the new index, and it still cannot be
      // liquidated: it has nothing at stake yet.
      expect(view.equity).to.be.lt(view.maintenanceMargin);
      expect(view.liquidatable).to.equal(false);
      expect(await perp.previewEquity(waiting.id)).to.equal(waiting.margin);
      await expect(perp.connect(keeper).liquidate(waiting.id))
        .to.be.revertedWithCustomError(perp, "NotActive")
        .withArgs(waiting.id);

      // The market is as skewed as it was: the waiting short does not count.
      const m = await perp.getMarket();
      expect(m.skew).to.equal(before.skew);
      expect(m.shortOpenInterest).to.equal(UNIT);
      expect((await perp.previewPosition(long.id)).effectiveSize).to.equal(UNIT);
      expect(await perp.previewEquity(short.id)).to.be.lt(short.margin);
    });

    it("lets the owner add to a waiting position's margin, and nobody take from it", async function () {
      const { perp, alice, bob } = await loadFixture(base);
      const waiting = await request(perp, alice, true, UNIT, { margin: 5n * ETHER });
      await expect(perp.connect(alice).addMargin(waiting.id, ETHER, { value: ETHER }))
        .to.emit(perp, "MarginAdded")
        .withArgs(waiting.id, ETHER);
      expect(await perp.pendingMargin()).to.equal(6n * ETHER);
      expect((await perp.getMarket()).longPot).to.equal(0);
      await expect(perp.connect(alice).removeMargin(waiting.id, 1n))
        .to.be.revertedWithCustomError(perp, "NotActive")
        .withArgs(waiting.id);
      await expect(perp.connect(alice).requestClose(waiting.id))
        .to.be.revertedWithCustomError(perp, "NotActive")
        .withArgs(waiting.id);
      await expect(perp.connect(bob).addMargin(waiting.id, 1n, { value: 1n })).to.be.revertedWithCustomError(
        perp,
        "NotPositionOwner",
      );
      // The whole of it goes onto the side when the position becomes active.
      await mineToDue(perp);
      await perp.poke(1);
      expect((await perp.getMarket()).longPot).to.equal(6n * ETHER);
      expect(await perp.pendingMargin()).to.equal(0);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });
  });

  describe("notice", function () {
    it("makes a position active at the index of the block that executes the request", async function () {
      const { perp, alice, keeper, p } = await loadFixture(withBounty);
      const requested = await request(perp, alice, true, UNIT);
      const asked = await perp.getIndex();

      // The index moves while the request waits: the index it gets is the one of the block that
      // executes it.
      await mine(p.noticeBlocks - 3n);
      await scaleIndex(perp, 11n, 10n);
      const index = hashprice(5n * WAD, (DEFAULT_DIFFICULTY * 10n) / 11n, p.unitHashrate);
      expect(index).to.be.gt(asked);

      // Not before the notice has run out, whoever asks and for however many.
      await expect(perp.connect(keeper).poke(5)).to.not.emit(perp, "RequestExecuted");
      expect(await latest()).to.equal(requested.activeFromBlock - 1n);
      expect(await perp.marginBalance(keeper.address)).to.equal(0);
      expect((await perp.getPosition(requested.id)).active).to.equal(false);

      await expect(perp.connect(keeper).poke(5))
        .to.emit(perp, "PositionOpened")
        .withArgs(requested.id, alice.address, true, UNIT, index)
        .and.to.emit(perp, "RequestExecuted")
        .withArgs(requested.id, false, keeper.address);
      expect(await latest()).to.equal(requested.activeFromBlock);

      const stored = await perp.getPosition(requested.id);
      expect(stored.active).to.equal(true);
      expect(stored.margin).to.equal(requested.margin);
      const m = await perp.getMarket();
      expect(m.longOpenInterest).to.equal(UNIT);
      expect(m.longPending).to.equal(0);
      expect(m.longPot).to.equal(requested.margin);
      expect(m.pendingMargin).to.equal(0);
      expect(m.queuedRequests).to.equal(0);
      expect(m.nextExecutableFromBlock).to.equal(0);
      // The executor is paid what the requester put up for it.
      expect(await perp.marginBalance(keeper.address)).to.equal(BOUNTY);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });

    it("does not ask again for margin when the index has moved during the notice", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(noFunding);
      const short = await request(perp, alice, false, UNIT);
      const long = await request(perp, bob, true, UNIT);
      // The index doubles while they wait: what was 150% of notional is 75% of it.
      await scaleIndex(perp, 2n, 1n);
      await settleQueue(perp, keeper);
      const index = await perp.getIndex();
      for (const requested of [short, long]) {
        const view = await perp.previewPosition(requested.id);
        expect(view.position.active).to.equal(true);
        expect(view.equity).to.equal(requested.margin);
        expect(view.maintenanceMargin).to.equal(maintenanceMargin(UNIT, index, p));
        // Active, and under maintenance from its first block.
        expect(view.liquidatable).to.equal(true);
      }
      // The owner can bring it back above the line before anyone liquidates it.
      await perp.connect(alice).addMargin(short.id, ETHER, { value: ETHER });
      expect((await perp.previewPosition(short.id)).liquidatable).to.equal(false);
      // Otherwise anyone can give notice for it, and is paid out of it.
      const bounty = penaltyOf(UNIT, index, p);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "LiquidationNotice")
        .withArgs(long.id, bob.address, keeper.address, long.margin, bounty, index);
    });

    it("executes requests in the order they were made, each only once", async function () {
      const { perp, alice, bob, carol, keeper } = await loadFixture(withBounty);
      const first = await request(perp, alice, true, UNIT);
      const second = await request(perp, bob, false, UNIT);
      const third = await request(perp, carol, true, UNIT);
      await mine(20);

      const one = await (await perp.connect(keeper).poke(1)).wait();
      expect(eventsOf(perp, one, "RequestExecuted").map((e) => e.args.id)).to.deep.equal([first.id]);
      expect(await perp.nextRequest()).to.equal(1);
      expect((await perp.getRequests(0, 10)).map((r) => r.positionId)).to.deep.equal([second.id, third.id]);

      const rest = await (await perp.connect(keeper).poke(10)).wait();
      expect(eventsOf(perp, rest, "RequestExecuted").map((e) => e.args.id)).to.deep.equal([second.id, third.id]);
      expect(await perp.marginBalance(keeper.address)).to.equal(3n * BOUNTY);
      expect(await perp.queuedRequests()).to.equal(0);
      await expect(perp.connect(keeper).poke(10)).to.not.emit(perp, "RequestExecuted");
      expect(await perp.marginBalance(keeper.address)).to.equal(3n * BOUNTY);
    });

    it("stops at the first request that is not yet due", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(withBounty);
      const first = await request(perp, alice, true, UNIT);
      await mine(2);
      const second = await request(perp, bob, false, UNIT);
      expect(second.activeFromBlock).to.equal(first.activeFromBlock + 3n);
      await mine(first.activeFromBlock - (await latest()));
      expect(await perp.connect(keeper).poke.staticCall(10)).to.deep.equal([await perp.getIndex(), 1n]);
      await perp.connect(keeper).poke(10);
      expect((await perp.getPosition(first.id)).active).to.equal(true);
      expect((await perp.getPosition(second.id)).active).to.equal(false);
      expect((await perp.getMarket()).nextExecutableFromBlock).to.equal(second.activeFromBlock);
      expect(p.noticeBlocks).to.equal(5n);
    });

    it("has every call that touches the market execute up to two requests before it acts", async function () {
      const { perp, alice, bob, carol, keeper, p } = await loadFixture(withBounty);
      // A long and a short for the calls to act on, and a balance for the keeper.
      const long = await open(perp, alice, true, UNIT, { margin: 10n * ETHER, executor: carol });
      const short = await open(perp, bob, false, UNIT, { margin: 10n * ETHER, executor: carol });
      await perp.connect(keeper).deposit({ value: 100n * ETHER });
      const margin = initialMargin(UNIT, await perp.getIndex(), p);

      const calls = {
        requestOpen: () => perp.connect(keeper).requestOpen(true, UNIT, margin),
        requestClose: () => perp.connect(alice).requestClose(long.id, { value: BOUNTY }),
        addMargin: () => perp.connect(bob).addMargin(short.id, 1n, { value: 1n }),
        removeMargin: () => perp.connect(bob).removeMargin(short.id, 1n),
        liquidate: () => perp.connect(keeper).liquidate(short.id),
      };
      for (const [name, call] of Object.entries(calls)) {
        // Three requests fall due; the call executes the two oldest and is paid for them.
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push((await request(perp, carol, i % 2 === 0, UNIT)).id);
        await mine(10);
        const signer = name === "requestClose" ? alice : name === "addMargin" || name === "removeMargin" ? bob : keeper;
        const before = await perp.marginBalance(signer.address);
        const cost = {
          requestOpen: margin + BOUNTY,
          requestClose: 0n,
          addMargin: 0n,
          removeMargin: -1n,
          liquidate: 0n,
        };

        if (name === "liquidate") {
          // The call fails for its own reasons, and what it executed on the way is undone with it.
          await expect(call()).to.be.revertedWithCustomError(perp, "NotLiquidatable");
          expect(await perp.queuedRequests(), name).to.equal(3);
          await settleQueue(perp, keeper);
          continue;
        }
        const receipt = await (await call()).wait();
        expect(
          eventsOf(perp, receipt, "RequestExecuted").map((e) => [e.args.id, e.args.executor]),
          name,
        ).to.deep.equal(ids.slice(0, 2).map((id) => [id, signer.address]));
        expect(await perp.marginBalance(signer.address), name).to.equal(before + 2n * BOUNTY - cost[name]);
        expect((await perp.getPosition(ids[2])).active, name).to.equal(false);
        await settleQueue(perp, keeper);
      }
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });

    it("lets a request made in a call use the bounties the call has just earned", async function () {
      const { perp, alice, bob, p } = await loadFixture(withBounty);
      await request(perp, alice, true, UNIT);
      await request(perp, alice, false, UNIT);
      await mine(10);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      // Two bounties in, one out: the caller sends the margin less one bounty.
      await perp.connect(bob).requestOpen(true, UNIT, margin, { value: margin - BOUNTY });
      expect(await perp.marginBalance(bob.address)).to.equal(0);
    });

    it("closes a position whose close is due before a liquidation aimed at it in the same call", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(withBounty);
      await open(perp, alice, true, UNIT, { margin: 10n * ETHER, executor: keeper });
      const short = await open(perp, bob, false, UNIT, { executor: keeper });
      await perp.connect(bob).requestClose(short.id, { value: BOUNTY });
      // More than double: the short is below its close-out margin and could be removed at once.
      await scaleIndex(perp, 21n, 10n);
      await mineToDue(perp);
      await mine(1);
      expect((await perp.previewPosition(short.id)).closeout).to.equal(true);
      expect((await perp.previewPosition(short.id)).liquidatable).to.equal(true);
      expect(await perp.dueRequests()).to.equal(1);
      // The call executes the close on its way and finds nothing left to liquidate. It reverts,
      // and the close with it: the position is still there for whoever executes the request.
      await expect(perp.connect(keeper).liquidate(short.id))
        .to.be.revertedWithCustomError(perp, "UnknownPosition")
        .withArgs(short.id);
      const before = await perp.marginBalance(bob.address);
      const worth = (await perp.previewPosition(short.id)).closeValue;
      await perp.connect(keeper).poke(1);
      // The owner asked a notice ago and leaves by the close, with no penalty.
      expect(await perp.marginBalance(bob.address)).to.equal(before + worth);
    });

    it("accounts for every bounty until it is paid", async function () {
      const { perp, alice, bob, keeper } = await loadFixture(withBounty);
      const long = await request(perp, alice, true, UNIT);
      const short = await request(perp, bob, false, UNIT);
      let state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);
      expect(state.held).to.equal(long.margin + short.margin + 2n * BOUNTY);
      await mineToDue(perp);
      await perp.connect(keeper).poke(1);
      state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);
      expect(state.m.totalMarginBalance).to.equal(BOUNTY);
      expect(state.m.longPot).to.equal(long.margin);
      expect(state.m.pendingMargin).to.equal(short.margin);
      await perp.connect(keeper).poke(1);
      await perp.connect(keeper).withdraw(2n * BOUNTY);
      state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);
      expect(state.held).to.equal(long.margin + short.margin);
    });
  });

  describe("requestClose", function () {
    it("closes the position a notice later, at the index of that block, and pays the owner's balance", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(withBounty);
      const long = await open(perp, alice, true, UNIT, { executor: keeper });
      const short = await open(perp, bob, false, UNIT, { executor: keeper });
      const entry = short.index;
      const block = (await latest()) + 1n;

      await expect(perp.connect(alice).requestClose(long.id, { value: BOUNTY }))
        .to.emit(perp, "CloseRequested")
        .withArgs(long.id, alice.address, block + p.noticeBlocks);
      expect((await perp.getPosition(long.id)).closeFromBlock).to.equal(block + p.noticeBlocks);
      expect((await perp.getPosition(long.id)).active).to.equal(true);
      expect(await perp.marginBalance(alice.address)).to.equal(0);
      expect(await perp.queuedRequests()).to.equal(1);

      // The position keeps its exposure while it waits: this move is the owner's.
      await scaleIndex(perp, 11n, 10n);
      await mineToDue(perp);
      const index = hashprice(5n * WAD, (DEFAULT_DIFFICULTY * 10n) / 11n, p.unitHashrate);
      const equity = long.margin + (index - entry);
      const before = await perp.marginBalance(keeper.address);
      await expect(perp.connect(keeper).poke(1))
        .to.emit(perp, "PositionClosed")
        .withArgs(long.id, alice.address, equity, equity, index)
        .and.to.emit(perp, "RequestExecuted")
        .withArgs(long.id, true, keeper.address);

      expect(await perp.marginBalance(alice.address)).to.equal(equity);
      expect(await perp.marginBalance(keeper.address)).to.equal(before + BOUNTY);
      expect(await perp.positionCount()).to.equal(1);
      await expect(perp.getPosition(long.id)).to.be.revertedWithCustomError(perp, "UnknownPosition");
      const m = await perp.getMarket();
      expect(m.longOpenInterest).to.equal(0);
      // What is left in the long pot is rounding dust.
      expect(m.longPot).to.be.lte(DUST);
      // The short now has no counterparty and stops moving.
      const shortEquity = await perp.previewEquity(short.id);
      await scaleIndex(perp, 2n, 1n);
      await perp.poke(0);
      expect(await perp.previewEquity(short.id)).to.equal(shortEquity);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });

    it("is binding: it cannot be made twice or taken back", async function () {
      const { perp, alice, bob } = await loadFixture(withBounty);
      const long = await open(perp, alice, true, UNIT);
      await perp.connect(alice).requestClose(long.id, { value: BOUNTY });
      await expect(perp.connect(alice).requestClose(long.id, { value: BOUNTY }))
        .to.be.revertedWithCustomError(perp, "CloseAlreadyRequested")
        .withArgs(long.id);
      await expect(perp.connect(bob).requestClose(long.id, { value: BOUNTY })).to.be.revertedWithCustomError(
        perp,
        "NotPositionOwner",
      );
      expect(await perp.queuedRequests()).to.equal(1);
    });

    it("needs the bounty in the caller's balance", async function () {
      const { perp, alice } = await loadFixture(withBounty);
      const long = await open(perp, alice, true, UNIT);
      await expect(perp.connect(alice).requestClose(long.id, { value: BOUNTY - 1n }))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(BOUNTY - 1n, BOUNTY);
      await perp.connect(alice).deposit({ value: BOUNTY });
      await perp.connect(alice).requestClose(long.id);
      expect(await perp.marginBalance(alice.address)).to.equal(0);
    });

    it("leaves margin changes open while the close waits", async function () {
      const { perp, alice, p } = await loadFixture(base);
      const required = initialMargin(UNIT, await perp.getIndex(), p);
      const long = await open(perp, alice, true, UNIT, { margin: required + ETHER });
      await perp.connect(alice).requestClose(long.id);
      await perp.connect(alice).removeMargin(long.id, ETHER);
      await perp.connect(alice).addMargin(long.id, 2n * ETHER, { value: 2n * ETHER });
      await expect(perp.connect(alice).requestClose(long.id)).to.be.revertedWithCustomError(
        perp,
        "CloseAlreadyRequested",
      );
      await mineToDue(perp);
      await perp.poke(1);
      expect(await perp.marginBalance(alice.address)).to.equal(required + 2n * ETHER + ETHER);
    });

    it("executes the close of a position liquidated while it waited, and does nothing", async function () {
      const { perp, alice, bob, carol, keeper } = await loadFixture(withBounty);
      await open(perp, alice, true, UNIT, { executor: carol });
      const short = await open(perp, bob, false, UNIT, { executor: carol });
      await perp.connect(bob).requestClose(short.id, { value: BOUNTY });
      await scaleIndex(perp, 21n, 10n);
      await perp.connect(keeper).liquidate(short.id);
      expect(await perp.positionCount()).to.equal(1);
      expect(await perp.queuedRequests()).to.equal(1);
      let state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);

      await mineToDue(perp);
      const before = await perp.getMarket();
      const balance = await perp.marginBalance(bob.address);
      const receipt = await (await perp.connect(carol).poke(1)).wait();
      expect(eventsOf(perp, receipt, "RequestExecuted").map((e) => e.args.id)).to.deep.equal([short.id]);
      expect(eventsOf(perp, receipt, "PositionClosed")).to.deep.equal([]);
      // The bounty is the executor's all the same: the queue has moved on.
      expect(await perp.marginBalance(carol.address)).to.equal(3n * BOUNTY);
      expect(await perp.marginBalance(bob.address)).to.equal(balance);
      const after = await perp.getMarket();
      expect(after.longPot).to.equal(before.longPot);
      expect(after.shortPot).to.equal(before.shortPot);
      expect(after.queuedRequests).to.equal(0);
      state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);
    });

    it("keeps the position list consistent when positions close out of order", async function () {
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
      await close(perp, bob, ids[1]);
      await close(perp, bob, ids[4]);
      await close(perp, alice, ids[0]);

      const page = await perp.getPositions(0, 10);
      expect(page.map((v) => v.id).sort()).to.deep.equal([ids[2], ids[3]].sort());
      for (const v of page) {
        expect((await perp.getPosition(v.id)).listIndex).to.equal(page.findIndex((x) => x.id === v.id));
      }
      await close(perp, carol, ids[2]);
      await close(perp, alice, ids[3]);
      expect(await perp.positionCount()).to.equal(0);
      expect(await perp.getPositions(0, 10)).to.deep.equal([]);
    });
  });

  describe("profit and loss", function () {
    it("moves index changes one for one between a matched long and short", async function () {
      const { perp, alice, bob } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;

      await scaleIndex(perp, 9n, 10n); // index falls 10%
      await perp.poke(0);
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
      await expect(perp.poke(0))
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
      await perp.poke(0);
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
      await perp.poke(0);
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
      await perp.poke(0);
      const second = (await perp.getIndex()) - c.index;
      // Two long units now share one matched unit.
      expect(await perp.previewEquity(c.id)).to.be.closeTo(c.margin + second / 2n, DUST);
      expect(await perp.previewEquity(a.id)).to.be.closeTo(a.margin + first + second / 2n, DUST);
      expect(await perp.previewEquity(b.id)).to.be.closeTo(b.margin - first - second, DUST);
    });

    it("steps the index down 20% at an era boundary and moves nothing between the sides", async function () {
      // Era 0 ends 20 blocks from now.
      const boundary = BigInt(await ethers.provider.getBlockNumber()) + 40n;
      const { perp, alice, bob } = await fixture({ eraLength: boundary, fundingK: 0n });
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      const entry = short.index;
      await mine(boundary - BigInt(await ethers.provider.getBlockNumber()) - 1n);
      await perp.poke(0);
      expect(await ethers.provider.getBlockNumber()).to.equal(boundary);
      expect(await perp.getIndex()).to.equal(entry);
      const pots = await solvency(perp);

      // Block boundary + 1 is the first block of era 1.
      await expect(perp.poke(0))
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
      const boundary = BigInt(await ethers.provider.getBlockNumber()) + 40n;
      const { perp, alice, bob, p } = await fixture({ eraLength: boundary, fundingK: 0n });
      const long = await open(perp, alice, true, UNIT);
      const short = await open(perp, bob, false, UNIT);
      // Difficulty falls 10% and the era changes before the contract is touched again.
      const difficulty = (DEFAULT_DIFFICULTY * 9n) / 10n;
      await perp.setDifficulty(difficulty);
      await mine(boundary - BigInt(await ethers.provider.getBlockNumber()) + 5n);
      await perp.poke(0);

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
      await perp.poke(0);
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
      await perp.poke(0);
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
      await perp.poke(0);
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
      await perp.poke(0);
      const elapsed = BigInt(await ethers.provider.getBlockNumber()) - last;
      const index = await perp.getIndex();
      const rate = fundingRateOf(2n * UNIT, UNIT, p);
      // Funding for the blocks behind is charged at the index they began with.
      const net = index - entry - fundingOwed(UNIT, rate, elapsed, entry, p);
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
      await perp.poke(0);
      expect(await perp.previewEquity(thin.id)).to.be.lt(0);
      // The requirement is 150% of notional at the index now, three times what it was at entry.
      const required = initialMargin(UNIT, await perp.getIndex(), p);
      expect(required).to.be.closeTo(3n * thin.margin, thin.margin / 10n ** 9n);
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
      await expect(perp.connect(bob).requestClose(pos.id)).to.be.revertedWithCustomError(perp, "NotPositionOwner");
    });

    it("reverts for positions that do not exist", async function () {
      const { perp, alice } = await loadFixture(base);
      for (const call of [
        () => perp.connect(alice).requestClose(7),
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

  describe("liquidate", function () {
    it("rejects healthy positions", async function () {
      const { perp, alice, bob, keeper, p } = await loadFixture(noFunding);
      const long = await open(perp, alice, true, UNIT);
      await open(perp, bob, false, UNIT);
      await scaleIndex(perp, 7n, 10n); // -30%: equity 1.2x entry notional, 1.71x notional now
      await perp.poke(0);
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
        await perp.poke(0);
        const view = await perp.previewPosition(long.id);
        expect(view.equity).to.be.gte(view.notional);
        expect(view.liquidatable).to.equal(false);
      }
      await expect(perp.connect(keeper).liquidate(long.id)).to.be.revertedWithCustomError(perp, "NotLiquidatable");
    });

    it("gives notice for a position below maintenance, which pays for it and stays until the notice is out", async function () {
      const { perp, alice, bob, carol, keeper, p } = await loadFixture(withBounty);
      await open(perp, alice, true, UNIT, { margin: 5n * ETHER, executor: carol });
      const short = await open(perp, bob, false, UNIT, { executor: carol });
      // +40%: the short has lost 40% of its entry notional and holds 110% of it, 79% of
      // notional now. Below maintenance, far above the close-out margin.
      await scaleIndex(perp, 14n, 10n);
      await perp.poke(0);
      const index = await perp.getIndex();
      const before = await perp.previewPosition(short.id);
      expect(before.liquidatable).to.equal(true);
      expect(before.closeout).to.equal(false);
      const penalty = penaltyOf(UNIT, index, p);
      const pot = (await perp.getMarket()).shortPot;
      const owner = await perp.marginBalance(bob.address);

      expect(await perp.connect(keeper).liquidate.staticCall(short.id)).to.equal(penalty);
      const block = (await latest()) + 1n;
      await expect(perp.connect(keeper).liquidate(short.id))
        .to.emit(perp, "CloseRequested")
        .withArgs(short.id, bob.address, block + p.noticeBlocks)
        .and.to.emit(perp, "LiquidationNotice")
        .withArgs(short.id, bob.address, keeper.address, before.equity, penalty, index);

      // The liquidator is paid now, out of the position. So is the request to close it.
      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect(await perp.marginBalance(bob.address)).to.equal(owner);
      const market = await perp.getMarket();
      expect(market.shortPot).to.equal(pot - penalty - BOUNTY);
      expect(market.queuedRequests).to.equal(1);
      expect(market.shortOpenInterest).to.equal(UNIT);
      // What it had gained and lost is now its margin: it starts again from here.
      const after = await perp.previewPosition(short.id);
      expect(after.position.active).to.equal(true);
      expect(after.position.closeFromBlock).to.equal(block + p.noticeBlocks);
      expect(after.position.margin).to.equal(before.equity - penalty - BOUNTY);
      expect(after.position.entryAcc).to.equal((await perp.shortSide()).acc);
      expect(after.equity).to.equal(before.equity - penalty - BOUNTY);
      expect(after.effectiveSize).to.equal(UNIT);
      let state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);

      // Notice has been given once. Neither a liquidator nor the owner can give it again.
      expect(after.liquidatable).to.equal(false);
      await expect(perp.connect(keeper).liquidate(short.id))
        .to.be.revertedWithCustomError(perp, "CloseAlreadyRequested")
        .withArgs(short.id);
      await expect(perp.connect(bob).requestClose(short.id, { value: BOUNTY }))
        .to.be.revertedWithCustomError(perp, "CloseAlreadyRequested")
        .withArgs(short.id);

      // It is exposed until the notice is out: a further 10% of entry notional is its to lose.
      await scaleIndex(perp, 15n, 10n);
      await perp.poke(0);
      const moved = mulDiv(UNIT, (await perp.getIndex()) - index, WAD);
      expect(moved).to.be.closeTo(notionalOf(UNIT, short.index) / 10n, 1000n);
      expect(await perp.previewEquity(short.id)).to.be.closeTo(after.equity - moved, DUST);

      await mineToDue(perp);
      const worth = (await perp.previewPosition(short.id)).closeValue;
      await expect(perp.connect(carol).poke(1)).to.emit(perp, "PositionClosed");
      expect(await perp.marginBalance(bob.address)).to.equal(owner + worth);
      expect(await perp.positionCount()).to.equal(1);
      state = await solvency(perp);
      expect(state.held).to.equal(state.accounted);
    });

    it("removes a position below its close-out margin at once, pays the bounty and returns the rest", async function () {
      const { perp, alice, keeper, p } = await loadFixture(noFunding);
      // Alone on its side, the long gains nothing as the index rises sevenfold, while what it
      // could lose once matched does: 150% of entry notional is 21% of notional now.
      const long = await open(perp, alice, true, UNIT);
      await scaleIndex(perp, 7n, 1n);
      await perp.poke(0);
      const index = await perp.getIndex();

      const view = await perp.previewPosition(long.id);
      expect(view.equity).to.equal(long.margin);
      expect(view.notional).to.equal((UNIT * index) / WAD);
      expect(view.maintenanceMargin).to.equal(maintenanceMargin(UNIT, index, p));
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(true);
      const bounty = penaltyOf(UNIT, index, p);
      const before = await perp.marginBalance(alice.address);

      expect(await perp.connect(keeper).liquidate.staticCall(long.id)).to.equal(bounty);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "PositionLiquidated")
        .withArgs(long.id, alice.address, keeper.address, view.equity, bounty, view.equity - bounty, index);

      expect(await perp.marginBalance(keeper.address)).to.equal(bounty);
      expect(await perp.marginBalance(alice.address)).to.equal(before + view.equity - bounty);
      expect(await perp.positionCount()).to.equal(0);
    });

    it("draws the line between notice and removal at the close-out margin exactly", async function () {
      const { perp, alice, keeper, p } = await loadFixture(noFunding);
      // An unmatched long is worth its margin whatever the index does, so the margin sets where
      // it stands: one wei under a quarter of notional it is removed, at a quarter it is not.
      const long = await open(perp, alice, true, UNIT);
      await scaleIndex(perp, 8n, 1n);
      await perp.poke(0);
      const line = mulDiv(notionalOf(UNIT, await perp.getIndex()), p.closeoutMarginRatio, WAD);
      await perp.connect(alice).addMargin(long.id, line - long.margin, { value: line - long.margin });
      let view = await perp.previewPosition(long.id);
      expect(view.equity).to.equal(line);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(false);

      // A position that is closing has had its notice: at the line it cannot be touched.
      await perp.connect(alice).requestClose(long.id);
      view = await perp.previewPosition(long.id);
      expect(view.liquidatable).to.equal(false);
      expect(view.closeout).to.equal(false);
      await expect(perp.connect(keeper).liquidate(long.id)).to.be.revertedWithCustomError(
        perp,
        "CloseAlreadyRequested",
      );

      // One step of difficulty further and it is under the line, closing or not.
      await perp.setDifficulty((await perp.getMarket()).difficulty - 1n);
      await perp.poke(0);
      view = await perp.previewPosition(long.id);
      expect(view.equity).to.be.lt(mulDiv(view.notional, p.closeoutMarginRatio, WAD));
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(true);
      await expect(perp.connect(keeper).liquidate(long.id)).to.emit(perp, "PositionLiquidated");
    });

    describe("what a notice may take", function () {
      // An unmatched long of one unit, worth its margin of 0.324 coin whatever the index does,
      // in a market whose execution bounty is `bounty`. At `times` the starting index its
      // notional is 0.216 coin times that, and its close-out margin a quarter of it.
      const MARGIN = (324n * ETHER) / 1000n;
      async function lone(bounty, times) {
        const f = await fixture({ fundingK: 0n, executionBounty: bounty });
        await f.perp.connect(f.alice).deposit({ value: ETHER });
        const long = await open(f.perp, f.alice, true, UNIT, { executor: f.carol });
        expect(long.margin).to.equal(MARGIN);
        await scaleIndex(f.perp, times[0], times[1]);
        await f.perp.poke(0);
        const index = await f.perp.getIndex();
        const line = mulDiv(notionalOf(UNIT, index), f.p.closeoutMarginRatio, WAD);
        return { ...f, long, index, line, penalty: penaltyOf(UNIT, index, f.p) };
      }
      /** The close-out margin of that long at `times` the starting index. */
      const lineAt = async (times) => (await lone(1n, times)).line;

      it("takes the whole penalty while the position can spare it", async function () {
        // Twice the index: 75% of notional, a penalty of 0.0216, and 0.116 above the close-out
        // margin once the request is paid for.
        const { perp, keeper, long, line, penalty } = await lone(ETHER / 10n, [2n, 1n]);
        expect((await perp.previewPosition(long.id)).closeout).to.equal(false);
        expect(MARGIN - line - ETHER / 10n).to.be.gt(penalty);
        await perp.connect(keeper).liquidate(long.id);
        expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
        expect((await perp.getPosition(long.id)).margin).to.equal(MARGIN - penalty - ETHER / 10n);
      });

      it("takes no more than the position holds above its close-out margin", async function () {
        // Two and a half times: 60% of notional and a penalty of 0.027. A request costs 0.17,
        // and 0.019 is all that is left above the close-out margin of 0.135 after that.
        const price = (17n * ETHER) / 100n;
        const { perp, alice, bob, keeper, long, index, line, penalty } = await lone(price, [5n, 2n]);
        const view = await perp.previewPosition(long.id);
        expect(view.liquidatable).to.equal(true);
        expect(view.closeout).to.equal(false);
        const spare = MARGIN - line - price;
        expect(spare).to.be.gt(0n);
        expect(spare).to.be.lt(penalty);
        await expect(perp.connect(keeper).liquidate(long.id))
          .to.emit(perp, "LiquidationNotice")
          .withArgs(long.id, alice.address, keeper.address, MARGIN, spare, index);
        expect(await perp.marginBalance(keeper.address)).to.equal(spare);

        // The position is at its close-out margin to the wei, and not below it: the notice has
        // not made it removable, by the liquidator again or by its owner's other account.
        const after = await perp.previewPosition(long.id);
        expect(after.equity).to.equal(line);
        expect(after.position.closeFromBlock).to.be.gt(0);
        expect(after.closeout).to.equal(false);
        expect(after.liquidatable).to.equal(false);
        for (const who of [keeper, bob]) {
          await expect(perp.connect(who).liquidate(long.id)).to.be.revertedWithCustomError(
            perp,
            "CloseAlreadyRequested",
          );
        }
        expect((await perp.getMarket()).queuedRequests).to.equal(1);
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      });

      it("gives notice for nothing when the request takes all the position holds above the margin", async function () {
        const line = await lineAt([2n, 1n]);
        const { perp, keeper, long } = await lone(MARGIN - line, [2n, 1n]);
        expect((await perp.previewPosition(long.id)).closeout).to.equal(false);
        // Nothing is left for the liquidator: the notice is all the call does.
        expect(await perp.connect(keeper).liquidate.staticCall(long.id)).to.equal(0);
        await perp.connect(keeper).liquidate(long.id);
        expect((await perp.getPosition(long.id)).margin).to.equal(line);
        expect(await perp.queuedRequests()).to.equal(1);
      });

      it("removes at once a position that cannot pay for a request and keep its close-out margin", async function () {
        // One wei more a request than the position holds above the margin.
        const line = await lineAt([2n, 1n]);
        const { perp, alice, keeper, long, index, penalty } = await lone(MARGIN - line + 1n, [2n, 1n]);
        const view = await perp.previewPosition(long.id);
        // 75% of notional, well above the close-out margin, and yet no notice it could be given.
        expect(view.equity).to.be.gt(line);
        expect(view.liquidatable).to.equal(true);
        expect(view.closeout).to.equal(true);
        const before = await perp.marginBalance(alice.address);
        await expect(perp.connect(keeper).liquidate(long.id))
          .to.emit(perp, "PositionLiquidated")
          .withArgs(long.id, alice.address, keeper.address, MARGIN, penalty, MARGIN - penalty, index);
        expect(await perp.marginBalance(alice.address)).to.equal(before + MARGIN - penalty);
        expect(await perp.queuedRequests()).to.equal(0);
      });

      it("takes no more than the side's pot can pay, and leaves a closing position alone after that", async function () {
        const price = ETHER / 1000n;
        const { perp, alice, bob, carol, keeper } = await fixture({ fundingK: 0n, executionBounty: price });
        // A short of five units at the minimum and one of one unit with 0.6 coin, against a
        // long of six. At 2.7 times the index the first is under water and has emptied most of
        // the pot; the second is at 40% of notional, worth more than the pot holds.
        const thin = await open(perp, alice, false, 5n * UNIT, { executor: keeper });
        const fat = await open(perp, carol, false, UNIT, { margin: (6n * ETHER) / 10n, executor: keeper });
        await open(perp, bob, true, 6n * UNIT, { margin: 20n * ETHER, executor: keeper });
        await scaleIndex(perp, 27n, 10n);
        await perp.poke(0);
        expect(await perp.previewEquity(thin.id)).to.be.lt(0n);
        const pot = (await perp.getMarket()).shortPot;
        const view = await perp.previewPosition(fat.id);
        const line = mulDiv(view.notional, (await paramsOf(perp)).closeoutMarginRatio, WAD);
        expect(view.equity - line).to.be.gt(pot);
        expect(view.closeValue).to.equal(pot);
        expect(view.closeout).to.equal(false);
        expect(pot - price).to.be.lt(penaltyOf(UNIT, await perp.getIndex(), await paramsOf(perp)));

        const before = await perp.marginBalance(keeper.address);
        await perp.connect(keeper).liquidate(fat.id);
        expect((await perp.marginBalance(keeper.address)) - before).to.equal(pot - price);
        expect((await perp.getMarket()).shortPot).to.equal(0n);
        // It is closing, above its close-out margin, and its side has nothing to pay it with.
        // It stays until its close; nobody can remove it for a bounty its neighbours would owe.
        const after = await perp.previewPosition(fat.id);
        expect(after.equity).to.equal(view.equity - pot);
        expect(after.equity).to.be.gt(line);
        expect(after.closeValue).to.equal(0n);
        expect(after.liquidatable).to.equal(false);
        await expect(perp.connect(keeper).liquidate(fat.id)).to.be.revertedWithCustomError(
          perp,
          "CloseAlreadyRequested",
        );
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
        // The close goes through when it is due and pays what the pot holds: nothing.
        await mineToDue(perp);
        await expect(perp.connect(keeper).poke(1))
          .to.emit(perp, "PositionClosed")
          .withArgs(fat.id, carol.address, after.equity, 0n, await perp.getIndex());
      });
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
      await perp.poke(0);
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(false);
      await mine(5);
      await perp.poke(0);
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
      await perp.poke(0);
      const equity = await perp.previewEquity(short.id);
      expect(equity).to.be.gt(0);
      expect(equity).to.be.lt(mulDiv(notionalOf(UNIT + 333n, short.index), (WAD * 5n) / 100n, WAD));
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
      await perp.poke(0);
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
        .withArgs(thin.id, alice.address, keeper.address, equity, penalty, 0, index);

      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect(await perp.marginBalance(alice.address)).to.equal(aliceBefore);
      expect((await perp.getMarket()).shortPot).to.equal(potBefore - penalty);
      // The rest of the side paid the difference.
      expect(await perp.previewEquity(fat.id)).to.be.closeTo(fatBefore - (penalty - equity), DUST);
      const { held, accounted } = await solvency(perp);
      expect(held).to.equal(accounted);
    });
    it("tops up a long's bounty from the long pot in the same way", async function () {
      // Leveraged, so that a fall in the index can leave a long with less than the penalty.
      const f = await fixture({
        fundingK: 0n,
        initialMarginRatio: WAD / 5n,
        maintenanceMarginRatio: WAD / 10n,
        closeoutMarginRatio: WAD / 20n,
        liquidationPenaltyRatio: WAD / 20n,
      });
      const { perp, alice, bob, carol, keeper, p } = f;
      const thin = await open(perp, alice, true, UNIT);
      const fat = await open(perp, carol, true, UNIT, { margin: 5n * ETHER });
      await open(perp, bob, false, 2n * UNIT, { margin: 5n * ETHER });
      await scaleIndex(perp, 81n, 100n); // -19% against 20% of margin
      await perp.poke(0);
      const index = await perp.getIndex();
      const equity = await perp.previewEquity(thin.id);
      const penalty = penaltyOf(UNIT, index, p);
      expect(equity).to.be.gt(0);
      expect(equity).to.be.lt(penalty);
      const fatBefore = await perp.previewEquity(fat.id);
      const potBefore = (await perp.getMarket()).longPot;

      await expect(perp.connect(keeper).liquidate(thin.id))
        .to.emit(perp, "Mutualised")
        .withArgs(thin.id, true, equity - penalty)
        .and.to.emit(perp, "PositionLiquidated")
        .withArgs(thin.id, alice.address, keeper.address, equity, penalty, 0, index);

      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect((await perp.getMarket()).longPot).to.equal(potBefore - penalty);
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
      await expect(perp.poke(0))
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
      const notional = notionalOf(10n * UNIT, thin.index);
      const fat = await open(perp, carol, false, UNIT, { margin: 30n * notional });
      const long = await open(perp, bob, true, 11n * UNIT, { margin: 40n * notional });
      await scaleIndex(perp, 3n, 1n);
      await perp.poke(0);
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

      await perp.connect(carol).requestClose(fat.id);
      await mineToDue(perp);
      await expect(perp.poke(1))
        .to.emit(perp, "Mutualised")
        .withArgs(fat.id, false, fatView.equity - pot)
        .and.to.emit(perp, "PositionClosed")
        .withArgs(fat.id, carol.address, fatView.equity, pot, await perp.getIndex());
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
      await perp.poke(0);
      const { receipt } = await close(perp, alice, short.id);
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
      const net = index - entry - fundingOwed(UNIT, rate, latest - last, entry, p);

      const m = await perp.getMarket();
      expect(m.blockNumber).to.equal(latest);
      expect(m.index).to.equal(index);
      expect(m.mark).to.equal(index + index / 20n);
      expect(m.fundingRate).to.equal(rate);
      expect(m.skew).to.equal(WAD / 2n);
      expect(m.difficulty).to.equal(difficulty);
      expect(m.blockReward).to.equal(5n * WAD);
      expect(m.longOpenInterest).to.equal(3n * UNIT);
      expect(m.shortOpenInterest).to.equal(UNIT);
      expect(m.longPot).to.equal(long.margin + net);
      expect(m.shortPot).to.equal(short.margin - net);
      expect(m.positionCount).to.equal(2);
      expect(m.lastAccrualBlock).to.equal(last);
      expect(m.totalMarginBalance).to.equal(await perp.totalMarginBalance());
      expect(await perp.previewEquity(long.id)).to.be.closeTo(long.margin + net, DUST);
      // Storage still holds the state as of the last accrual.
      expect((await perp.longSide()).pot).to.equal(long.margin);
      expect(await perp.lastIndex()).to.equal(entry);

      // Once written, views and storage agree exactly.
      await perp.poke(0);
      const after = await perp.getMarket();
      expect((await perp.longSide()).pot).to.equal(after.longPot);
      expect((await perp.shortSide()).pot).to.equal(after.shortPot);
      expect((await perp.longSide()).openInterest).to.equal(after.longOpenInterest);
      expect(await perp.lastIndex()).to.equal(after.index);
      expect(await perp.lastInverse()).to.equal(inverseOf(after.difficulty));
      const page = await perp.getPositions(0, 10);
      expect(page[0].equity).to.equal(await perp.previewEquity(long.id));
      expect(page[1].equity).to.equal((await perp.previewPosition(short.id)).equity);
      expect(page[0].position.owner).to.equal(alice.address);
    });

    it("pages through the queue, oldest first", async function () {
      const { perp, alice, p } = await loadFixture(base);
      expect(await perp.getRequests(0, 10)).to.deep.equal([]);
      const made = [];
      for (let i = 0; i < 3; i++) made.push(await request(perp, alice, i % 2 === 0, UNIT));
      const all = await perp.getRequests(0, 10);
      expect(all.map((r) => [r.positionId, r.executableFromBlock, r.isClose])).to.deep.equal(
        made.map((r) => [r.id, r.activeFromBlock, false]),
      );
      expect((await perp.getRequests(1, 1)).map((r) => r.positionId)).to.deep.equal([2n]);
      expect((await perp.getRequests(2, 5)).map((r) => r.positionId)).to.deep.equal([3n]);
      expect(await perp.getRequests(3, 5)).to.deep.equal([]);
      expect((await perp.getRequests(0, 0)).length).to.equal(0);

      // Executed requests drop off the front; a close joins at the back. The call that asks for
      // the close executes the second request on its way.
      await mineToDue(perp);
      await perp.poke(1);
      await perp.connect(alice).requestClose(1);
      const block = await latest();
      const queue = await perp.getRequests(0, 10);
      expect(queue.map((r) => [r.positionId, r.isClose])).to.deep.equal([
        [3n, false],
        [1n, true],
      ]);
      expect(queue[1].executableFromBlock).to.equal(block + p.noticeBlocks);
      expect(await perp.queuedRequests()).to.equal(2);
      expect(await perp.nextRequest()).to.equal(2);
    });

    it("pages through positions", async function () {
      const { perp, alice } = await loadFixture(base);
      for (let i = 0; i < 5; i++) await open(perp, alice, i % 2 === 0, UNIT);
      expect((await perp.getPositions(0, 2)).map((v) => v.id)).to.deep.equal([1n, 2n]);
      expect((await perp.getPositions(2, 2)).map((v) => v.id)).to.deep.equal([3n, 4n]);
      expect((await perp.getPositions(4, 2)).map((v) => v.id)).to.deep.equal([5n]);
      expect(await perp.getPositions(5, 2)).to.deep.equal([]);
      expect((await perp.getPositions(0, 0)).length).to.equal(0);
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
      await perp.poke(0);
      // Fifty million blocks of capped funding is far more than the long pot holds: the transfer
      // is capped at the pot, not reverted.
      const m = await perp.getMarket();
      expect(m.longPot).to.equal(0);
      expect(m.shortPot).to.equal(long.margin + short.margin);
      await close(perp, alice, long.id);
      await close(perp, bob, short.id);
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
        await perp.poke(0);
        const { held, accounted } = await solvency(perp);
        expect(held).to.equal(accounted);
      }
    });
  });
});

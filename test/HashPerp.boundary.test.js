const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  blockReward,
  hashprice,
  DEFAULT_DIFFICULTY,
  deployPerp,
  initialMargin,
  notionalOf,
  penaltyOf,
  open,
  request,
  mine,
  paramsOf,
} = require("./helpers");

// Exact boundaries: the last value a check accepts and the first it rejects. Mutation testing
// (scripts/audit/mutation.js) found these comparisons untested at their edge.
describe("HashPerp boundaries", function () {
  // No funding: equity moves only when a test moves the difficulty.
  async function quiet(overrides = {}) {
    const [, alice, bob, carol] = await ethers.getSigners();
    const perp = await deployPerp({ premiumScale: 0n, fundingK: 0n, ...overrides });
    return { perp, alice, bob, carol, p: await paramsOf(perp) };
  }
  const base = () => quiet();

  it("accepts a notional exactly at the minimum and rejects one wei less", async function () {
    const size = UNIT / 7n;
    const probe = await quiet();
    const notional = notionalOf(size, await probe.perp.getIndex());

    for (const [minNotional, accepted] of [
      [notional, true],
      [notional + 1n, false],
    ]) {
      const { perp, alice, p } = await quiet({ minNotional });
      // The index is the same in every block of a fresh deployment, so the notional is too.
      const margin = initialMargin(size, await perp.getIndex(), p);
      const call = perp.connect(alice).requestOpen(true, size, margin, { value: margin });
      if (accepted) await call;
      else await expect(call).to.be.revertedWithCustomError(perp, "NotionalTooSmall").withArgs(notional, minNotional);
    }
  });

  it("rounds the initial margin requirement up", async function () {
    const { perp, alice, p } = await loadFixture(base);
    const index = await perp.getIndex();
    // Choose a size whose notional times 1.5 is not a whole number of wei.
    let size = UNIT / 3n;
    while ((notionalOf(size, index) * p.initialMarginRatio) % WAD === 0n) size += 1n;
    const notional = notionalOf(size, index);
    const exact = (notional * p.initialMarginRatio) / WAD; // rounded down
    await expect(perp.connect(alice).requestOpen(true, size, exact, { value: exact }))
      .to.be.revertedWithCustomError(perp, "InsufficientMargin")
      .withArgs(exact, exact + 1n);
    await perp.connect(alice).requestOpen(true, size, exact + 1n, { value: exact + 1n });
  });

  it("accepts a request that takes a side exactly to its limit, counting what is waiting", async function () {
    const { perp, alice } = await quiet({ maxOpenInterest: 3n * UNIT });
    await open(perp, alice, true, UNIT);
    await request(perp, alice, true, UNIT);
    const margin = 10n * WAD;
    await expect(
      perp.connect(alice).requestOpen(true, UNIT + 1n, margin, { value: margin }),
    ).to.be.revertedWithCustomError(perp, "OpenInterestCap");
    await perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin });
    const m = await perp.getMarket();
    expect(m.longOpenInterest + m.longPending).to.equal(3n * UNIT);
  });

  it("executes a request in the block its notice ends and not the block before", async function () {
    const { perp, alice, p } = await loadFixture(base);
    const requested = await request(perp, alice, true, UNIT);
    const latest = async () => BigInt(await ethers.provider.getBlockNumber());
    await mine(requested.activeFromBlock - (await latest()) - 2n);
    await perp.poke(1);
    expect(await latest()).to.equal(requested.activeFromBlock - 1n);
    expect(await perp.queuedRequests()).to.equal(1n);
    await perp.poke(1);
    expect(await latest()).to.equal(requested.activeFromBlock);
    expect(await perp.queuedRequests()).to.equal(0n);
    expect(requested.activeFromBlock).to.equal(BigInt(requested.receipt.blockNumber) + p.noticeBlocks);
  });

  it("counts a request as due from the block its notice ends, wherever it stands in the queue", async function () {
    const { perp, alice } = await quiet({ noticeBlocks: 12n });
    const latest = async () => BigInt(await ethers.provider.getBlockNumber());
    expect(await perp.dueRequests()).to.equal(0n);
    // Requests in the blocks 1, 2, 3, 5, 6 and 9 after the first, so that the count has gaps to find.
    const made = [];
    for (const gap of [0, 0, 0, 1, 0, 2]) {
      if (gap > 0) await mine(gap);
      made.push(await request(perp, alice, made.length % 2 === 0, UNIT));
    }
    const last = made.at(-1).activeFromBlock;
    while ((await latest()) <= last) {
      const block = await latest();
      const expected = BigInt(made.filter((r) => r.activeFromBlock <= block).length);
      expect(await perp.dueRequests(), `block ${block}`).to.equal(expected);
      expect((await perp.getMarket()).dueRequests, `block ${block}`).to.equal(expected);
      await mine(1);
    }
    expect(await perp.dueRequests()).to.equal(6n);
    // Executed requests leave the count; the queue behind them is counted from its new front.
    await perp.poke(4);
    expect(await perp.dueRequests()).to.equal(2n);
    await perp.connect(alice).requestClose(1);
    expect(await perp.dueRequests()).to.equal(0n);
    expect(await perp.queuedRequests()).to.equal(1n);
  });

  it("executes as many requests as its caller allows and no more", async function () {
    const { perp, alice, carol } = await quiet({ executionBounty: 7n });
    for (let i = 0; i < 4; i++) await request(perp, alice, i % 2 === 0, UNIT);
    await mine(10);
    let queued = 4n;
    for (const max of [0n, 1n, 2n, 5n]) {
      const expected = max < queued ? max : queued;
      const before = await perp.marginBalance(carol.address);
      const [, executed] = await perp.connect(carol).poke.staticCall(max);
      await perp.connect(carol).poke(max);
      queued -= expected;
      expect(executed, `poke(${max})`).to.equal(expected);
      expect(await perp.queuedRequests(), `poke(${max})`).to.equal(queued);
      expect(await perp.marginBalance(carol.address), `poke(${max})`).to.equal(before + expected * 7n);
    }
    expect(queued).to.equal(0n);
  });

  it("executes two requests in a call that touches the market, and not a third", async function () {
    const { perp, alice, bob } = await quiet({ executionBounty: 7n });
    const long = await open(perp, alice, true, UNIT, { margin: 5n * WAD });
    for (let i = 0; i < 3; i++) await request(perp, bob, i % 2 === 0, UNIT);
    await mine(10);
    const before = await perp.marginBalance(alice.address);
    await perp.connect(alice).addMargin(long.id, 1n, { value: 1n });
    expect(await perp.queuedRequests()).to.equal(1n);
    expect(await perp.marginBalance(alice.address)).to.equal(before + 14n);
  });

  it("liquidates one wei below maintenance and not at it", async function () {
    const { perp, alice, bob, carol } = await loadFixture(base);
    await open(perp, alice, true, UNIT, { margin: 2_000n * WAD });
    const short = await open(perp, bob, false, UNIT);
    // The index rises 36%: the short, opened at 150%, is left with 114% of notional.
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 136n);
    await perp.poke(0);
    const before = await perp.previewPosition(short.id);
    const gap = before.maintenanceMargin - before.equity;
    expect(gap).to.be.gt(1n);

    // One wei short of maintenance: still liquidatable.
    await perp.connect(bob).addMargin(short.id, gap - 1n, { value: gap - 1n });
    let view = await perp.previewPosition(short.id);
    expect(view.equity).to.equal(view.maintenanceMargin - 1n);
    expect(view.liquidatable).to.equal(true);
    await perp.connect(carol).liquidate.staticCall(short.id);

    // Exactly at maintenance: safe.
    await perp.connect(bob).addMargin(short.id, 1n, { value: 1n });
    view = await perp.previewPosition(short.id);
    expect(view.equity).to.equal(view.maintenanceMargin);
    expect(view.liquidatable).to.equal(false);
    await expect(perp.connect(carol).liquidate(short.id))
      .to.be.revertedWithCustomError(perp, "NotLiquidatable")
      .withArgs(view.equity, view.maintenanceMargin);
  });

  it("lets a position in profit remove all of its margin, and not a wei more", async function () {
    const { perp, alice, bob } = await loadFixture(base);
    await open(perp, alice, true, UNIT, { margin: 5n * WAD });
    const short = await open(perp, bob, false, UNIT);
    // The index falls to a third: the short's profit is two thirds of its entry notional, above
    // the 150% of the smaller notional it must now keep.
    await perp.setDifficulty(DEFAULT_DIFFICULTY * 3n);
    await perp.poke(0);
    const margin = (await perp.getPosition(short.id)).margin;
    const before = await perp.marginBalance(bob.address);
    await expect(perp.connect(bob).removeMargin(short.id, margin + 1n))
      .to.be.revertedWithCustomError(perp, "InsufficientBalance")
      .withArgs(margin, margin + 1n);
    await perp.connect(bob).removeMargin(short.id, margin);
    expect((await perp.getPosition(short.id)).margin).to.equal(0n);
    expect(await perp.marginBalance(bob.address)).to.equal(before + margin);
  });

  it("measures the margin a position must keep at the index now, not at entry", async function () {
    const { perp, alice, bob, p } = await loadFixture(base);
    const long = await open(perp, alice, true, UNIT, { margin: 5n * WAD });
    await open(perp, bob, false, UNIT, { margin: 5n * WAD });
    await perp.setDifficulty(DEFAULT_DIFFICULTY / 2n); // the index doubles
    await perp.poke(0);
    const index = await perp.getIndex();
    const required = initialMargin(UNIT, index, p);
    const equity = await perp.previewEquity(long.id);
    const spare = equity - required;
    expect(spare).to.be.gt(0n);
    await expect(perp.connect(alice).removeMargin(long.id, spare + 1n))
      .to.be.revertedWithCustomError(perp, "InsufficientMargin")
      .withArgs(required - 1n, required);
    await perp.connect(alice).removeMargin(long.id, spare);
    expect(await perp.previewEquity(long.id)).to.equal(required);
  });

  it("rounds the margin a position must keep up when margin is removed", async function () {
    const { perp, alice, p } = await loadFixture(base);
    const index = await perp.getIndex();
    let size = UNIT / 3n;
    while ((notionalOf(size, index) * p.initialMarginRatio) % WAD === 0n) size += 1n;
    const required = initialMargin(size, index, p); // rounded up
    const extra = 10n;
    await open(perp, alice, true, size, { margin: required + extra });
    // Removing one wei more than the surplus would leave the requirement rounded down.
    await expect(perp.connect(alice).removeMargin(1, extra + 1n))
      .to.be.revertedWithCustomError(perp, "InsufficientMargin")
      .withArgs(required - 1n, required);
    await perp.connect(alice).removeMargin(1, extra);
  });

  describe("rounding", function () {
    const ACC = 10n ** 36n;
    const ceilDiv = (a, b) => (a % b === 0n ? a / b : a / b + 1n);

    for (const [name, numerator, denominator] of [
      ["longs", 107n, 100n],
      ["shorts", 93n, 100n],
    ]) {
      it(`rounds the losing side's per-unit loss up and the winner's gain down when ${name} win`, async function () {
        const { perp, alice, bob } = await loadFixture(base);
        const longSize = UNIT / 3n;
        const shortSize = UNIT / 7n;
        await open(perp, alice, true, longSize, { margin: 500n * WAD });
        await open(perp, bob, false, shortSize, { margin: 500n * WAD });
        const before = await perp.getIndex();
        await perp.setDifficulty((DEFAULT_DIFFICULTY * denominator) / numerator);
        await perp.poke(0);
        const after = await perp.lastIndex();

        const matched = shortSize;
        const longsWin = after > before;
        const amount = (matched * (longsWin ? after - before : before - after)) / WAD;
        const [winnerSize, loserSize] = longsWin ? [longSize, shortSize] : [shortSize, longSize];
        // The test is only worth having where the two roundings differ.
        expect((amount * ACC) % loserSize).to.not.equal(0n);
        const [long, short] = [await perp.longSide(), await perp.shortSide()];
        const [winner, loser] = longsWin ? [long, short] : [short, long];
        expect(loser.acc).to.equal(-ceilDiv(amount * ACC, loserSize));
        expect(winner.acc).to.equal((amount * ACC) / winnerSize);
      });
    }

    it("reports a transfer as capped only when the losing pot falls short of it", async function () {
      const size = UNIT / 4n;
      for (const shortBy of [0n, 1n]) {
        const { perp, alice, bob, p } = await quiet();
        const before = await perp.getIndex();
        // The index triples, so the short owes twice its entry notional: more than the 150% it must post.
        const tripled = DEFAULT_DIFFICULTY / 3n;
        // The era of the blocks this test mines in, whatever ran before it.
        const height = BigInt(await ethers.provider.getBlockNumber()) + 10n;
        const after = hashprice(blockReward(height, p.eraLength), tripled, p.unitHashrate);
        const owed = (size * (after - before)) / WAD;
        expect(owed).to.be.gte(initialMargin(size, before, p));
        await open(perp, alice, true, UNIT, { margin: 400n * WAD });
        await open(perp, bob, false, size, { margin: owed - shortBy });
        await perp.setDifficulty(tripled);
        const receipt = await (await perp.poke(0)).wait();
        const accrued = receipt.logs.map((log) => perp.interface.parseLog(log)).find((log) => log?.name === "Accrued");
        expect(accrued.args.index).to.equal(after);
        expect(accrued.args.netToLongs).to.equal(owed - shortBy);
        expect(accrued.args.capped, `pot short by ${shortBy}`).to.equal(shortBy === 1n);
        expect((await perp.shortSide()).pot).to.equal(0n);
      }
    });

    it("charges a shortfall to the rest of the side rounded up", async function () {
      const { perp, alice, bob, carol, p } = await loadFixture(base);
      await open(perp, alice, true, UNIT, { margin: 5_000n * WAD });
      const thin = await open(perp, bob, false, UNIT / 3n);
      const fatSize = (UNIT * 2n) / 7n;
      await open(perp, carol, false, fatSize, { margin: 5_000n * WAD });
      // The index triples: the thin short, opened at 150%, has lost 200% of its notional.
      await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
      await perp.poke(0);
      const equity = (await perp.previewPosition(thin.id)).equity;
      expect(equity).to.be.lt(0n);
      const before = (await perp.shortSide()).acc;

      // The bounty it cannot pay is charged the same way, rounded up again.
      const penalty = penaltyOf(UNIT / 3n, await perp.getIndex(), p);
      await expect(perp.connect(carol).liquidate(thin.id))
        .to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, equity)
        .and.to.emit(perp, "Mutualised")
        .withArgs(thin.id, false, -penalty);
      expect((-equity * ACC) % fatSize).to.not.equal(0n);
      expect((penalty * ACC) % fatSize).to.not.equal(0n);
      expect((await perp.shortSide()).acc).to.equal(
        before - ceilDiv(-equity * ACC, fatSize) - ceilDiv(penalty * ACC, fatSize),
      );
    });

    it("closes the last position on a side when it is left a wei underwater", async function () {
      const { perp, alice, bob, carol } = await loadFixture(base);
      await open(perp, alice, true, UNIT, { margin: 5_000n * WAD });
      const short = await open(perp, bob, false, UNIT / 3n);
      // The index triples: the short side's whole pot is paid over, and rounding the per-unit
      // loss up leaves the only short a wei below zero with nobody left to charge it to.
      await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
      await perp.poke(0);
      expect((await perp.shortSide()).pot).to.equal(0n);
      expect((await perp.previewPosition(short.id)).equity).to.equal(-1n);

      await expect(perp.connect(carol).liquidate(short.id)).to.not.emit(perp, "Mutualised");
      const side = await perp.shortSide();
      expect(side.openInterest).to.equal(0n);
      expect(side.pot).to.equal(0n);
    });
  });
});

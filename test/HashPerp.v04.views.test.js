// Review of v0.4.0, L-2. What the views say while the window holds too few readings:
//  - nothing is `liquidatable`, since `liquidate` would revert IndexNotReady;
//  - `dueRequests` still counts by the notice alone, and `poke` executes none of them;
//  - a call that reverts leaves no reading, so `liquidate` never brings the index back and
//    `poke` does;
//  - across an era boundary the last index, notional and maintenance are shown at the reward in
//    force, which is where the next accrual will measure from.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, setBalance, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  paramsOf,
  initialMargin,
  blockReward,
  hashprice,
  sameBlock,
  mineTo,
} = require("./helpers");

const GAS = { gasLimit: 3_000_000n };
const SHAPE = {
  readingBlocks: 4n,
  windowReadings: 5n,
  minReadings: 3n,
  noticeBlocks: 20n,
  executionBounty: 10n ** 15n,
};
const B = SHAPE.readingBlocks;
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

async function readAhead(perp, ahead, difficulty, call) {
  const target = ((await latest()) / B + BigInt(ahead)) * B;
  await mineTo(target);
  const [, receipt] = await sameBlock([() => perp.setDifficulty(difficulty, GAS), call ?? (() => perp.poke(0, GAS))], {
    mayRevert: true,
  });
  return receipt;
}

async function stalled(overrides = {}) {
  const [, alice, bob, keeper] = await ethers.getSigners();
  for (const s of [alice, bob, keeper]) await setBalance(s.address, 10n ** 24n);
  await mineTo(((await latest()) / B + 1n) * B);
  const perp = await deployPerp({ ...SHAPE, ...overrides });
  const p = await paramsOf(perp);
  const D0 = DEFAULT_DIFFICULTY;
  await readAhead(perp, 1, D0);
  await readAhead(perp, 1, D0);
  const index0 = await perp.lastIndex();
  const shortMargin = initialMargin(UNIT, index0, p);
  await perp.connect(alice).requestOpen(true, UNIT, 3n * shortMargin, { value: 3n * shortMargin + p.executionBounty });
  await perp.connect(bob).requestOpen(false, UNIT, shortMargin, { value: shortMargin + p.executionBounty });
  for (let i = 0; i < 6; i++) await readAhead(perp, 1, D0, () => perp.connect(keeper).poke(5, GAS));
  const [long, short] = [1n, 2n];
  // Difficulty falls by 30% and the whole window reads it: the short is below maintenance.
  const D1 = (D0 * 70n) / 100n;
  for (let i = 0; i < 5; i++) await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(0, GAS));
  // The long asks to close. Then nobody calls for more than a window.
  await perp.connect(alice).requestClose(long, { value: p.executionBounty });
  await mine(Number(B * (SHAPE.windowReadings + 6n)));
  return { perp, p, alice, bob, keeper, long, short, D1 };
}

describe("HashPerp v0.4.0: views and refused calls while there is no index", function () {
  it("reports nothing as liquidatable, and a request as due that poke does not execute", async function () {
    const { perp, keeper, short } = await stalled();
    const market = await perp.getMarket();
    expect(market.ready).to.equal(false);

    const view = await perp.previewPosition(short);
    const page = await perp.getPositions(0, 10);
    // Below maintenance at the last index, and still not something `liquidate` would take.
    expect(view.equity).to.be.lt(view.maintenanceMargin);
    expect(view.liquidatable).to.equal(false);
    expect(page.find((v) => v.id === short).liquidatable).to.equal(false);
    await expect(perp.connect(keeper).liquidate.staticCall(short)).to.be.revertedWithCustomError(perp, "IndexNotReady");

    expect(await perp.dueRequests()).to.equal(1n); // by the notice alone
    expect(market.dueRequests).to.equal(1n);
    const result = await perp.connect(keeper).poke.staticCall(5);
    expect(result.executed).to.equal(0n);
    console.log(
      `      ready=${market.ready} liquidatable=${view.liquidatable} dueRequests=${market.dueRequests}` +
        ` -> liquidate: IndexNotReady, poke(5) executed ${result.executed}`,
    );
  });

  it("a keeper that only sends liquidate never brings the index back, and poke does", async function () {
    const { perp, keeper, short, D1 } = await stalled();
    const snapshot = await takeSnapshot();

    // Four buckets in a row, the keeper tries to liquidate the position that is below maintenance.
    for (let i = 0; i < 4; i++) {
      const receipt = await readAhead(perp, 1, D1, () => perp.connect(keeper).liquidate(short, GAS));
      expect(receipt.status).to.equal(0);
      // The revert names one reading: its own, which the revert then throws away.
      await expect(perp.connect(keeper).liquidate.staticCall(short))
        .to.be.revertedWithCustomError(perp, "IndexNotReady")
        .withArgs(1n, 3n);
    }
    expect((await perp.getMarket()).ready).to.equal(false);
    const reads = await perp.queryFilter(perp.filters.DifficultyRead(), (await latest()) - 4n * B);
    expect(reads).to.have.length(0);

    // The same four buckets with a poke in each: there is an index after the third.
    await snapshot.restore();
    for (let i = 0; i < 3; i++) await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(0, GAS));
    expect((await perp.getMarket()).ready).to.equal(true);
    expect((await perp.previewPosition(short)).liquidatable).to.equal(true);
    await expect(perp.connect(keeper).liquidate(short)).to.emit(perp, "LiquidationNotice");
  });

  it("shows the last index, notional and maintenance at this block's reward after an era boundary", async function () {
    const now = await latest();
    const eraLength = ((now + 80n) / B) * B; // the boundary falls inside the silence
    const { perp, p, short, D1 } = await stalled({ eraLength });
    const block = await latest();
    expect(block).to.be.gt(eraLength);
    expect(await perp.lastAccrualBlock()).to.be.lte(eraLength);
    const market = await perp.getMarket();
    expect(market.ready).to.equal(false);
    expect(market.blockReward).to.equal(blockReward(block, eraLength));
    const atThisReward = hashprice(market.blockReward, D1, p.unitHashrate);
    // Storage still holds the index at the old reward, a quarter higher; the views do not show it.
    expect(await perp.lastIndex()).to.equal(hashprice(blockReward(eraLength, eraLength), D1, p.unitHashrate));
    expect(market.index).to.equal(atThisReward);
    expect(await perp.getIndex()).to.equal(atThisReward);
    const view = await perp.previewPosition(short);
    expect(view.notional).to.equal((UNIT * atThisReward) / 10n ** 18n);
    expect(view.maintenanceMargin).to.equal((view.notional * p.maintenanceMarginRatio) / 10n ** 18n);
  });
});

// Finding L-1. While the window holds too few readings `liquidate` reverts for everyone, but
// `requestClose` still works. An owner who can see (from the chain's difficulty) that the position
// will be below maintenance once there is an index again gives the notice itself, for the price
// of a request. When the index is back the position is below maintenance, is "closing", and
// cannot be charged the penalty: the liquidator never had a block in which it could act.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  paramsOf,
  initialMargin,
  penaltyOf,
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
  // One era whatever block the chain has reached: the figures below do not depend on what ran
  // before this file.
  eraLength: 10n ** 15n,
};
const B = SHAPE.readingBlocks;
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

async function readAhead(perp, ahead, difficulty, call) {
  const target = ((await latest()) / B + BigInt(ahead)) * B;
  await mineTo(target);
  const [, receipt] = await sameBlock([() => perp.setDifficulty(difficulty, GAS), call ?? (() => perp.poke(0, GAS))]);
  return receipt;
}

describe("HashPerp v0.4.0, open: during a standstill only the owner can give notice", function () {
  it("an owner below maintenance leaves without the penalty; the liquidator is refused before and after", async function () {
    const [, alice, bob, keeper] = await ethers.getSigners();
    for (const s of [alice, bob, keeper]) await setBalance(s.address, 10n ** 24n);
    await mineTo(((await latest()) / B + 1n) * B);
    const perp = await deployPerp(SHAPE);
    const p = await paramsOf(perp);
    const D0 = DEFAULT_DIFFICULTY;
    await readAhead(perp, 1, D0);
    await readAhead(perp, 1, D0);
    const index0 = await perp.lastIndex();

    // A well-margined long and a short at the minimum, one unit each.
    const shortMargin = initialMargin(UNIT, index0, p);
    await perp
      .connect(alice)
      .requestOpen(true, UNIT, 3n * shortMargin, { value: 3n * shortMargin + p.executionBounty });
    await perp.connect(bob).requestOpen(false, UNIT, shortMargin, { value: shortMargin + p.executionBounty });
    for (let i = 0; i < 6; i++) await readAhead(perp, 1, D0, () => perp.connect(keeper).poke(5, GAS));
    expect((await perp.getMarket()).shortOpenInterest).to.equal(UNIT);
    const short = 2n;

    // Nobody calls for more than a window, and meanwhile hashrate has left: difficulty is down
    // by 30%, so the index will be up by 43% as soon as there is one.
    await mine(Number(B * (SHAPE.windowReadings + 1n)));
    const D1 = (D0 * 70n) / 100n;
    await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(5, GAS));
    let market = await perp.getMarket();
    expect(market.ready).to.equal(false);
    expect(market.index).to.equal(index0);

    // The keeper sees it coming and cannot act.
    await expect(perp.connect(keeper).liquidate(short)).to.be.revertedWithCustomError(perp, "IndexNotReady");
    // The owner can: it gives its own notice, for the price of a request.
    await expect(perp.connect(bob).requestClose(short, { value: p.executionBounty })).to.emit(perp, "CloseRequested");

    // Two more readings and the index is back, 43% higher.
    await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(0, GAS));
    await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(0, GAS));
    market = await perp.getMarket();
    expect(market.ready).to.equal(true);
    const index1 = market.index;
    expect(index1).to.be.gt((index0 * 142n) / 100n);

    const v = await perp.previewPosition(short);
    // Below maintenance, above the close-out margin: the band in which a liquidator is paid 5%.
    expect(v.equity).to.be.lt(v.maintenanceMargin);
    expect(v.closeout).to.equal(false);
    expect(v.liquidatable).to.equal(false);
    await expect(perp.connect(keeper).liquidate(short)).to.be.revertedWithCustomError(perp, "CloseAlreadyRequested");

    const penalty = penaltyOf(UNIT, index1, p);
    console.log(
      `      short equity ${ethers.formatEther(v.equity)} < maintenance ${ethers.formatEther(v.maintenanceMargin)};` +
        ` penalty not charged: ${ethers.formatEther(penalty)} (5% of notional), owner paid ${ethers.formatEther(p.executionBounty)}`,
    );
    expect(penalty).to.be.gt(10n * p.executionBounty);
    expect(await perp.marginBalance(keeper.address)).to.equal(2n * p.executionBounty); // the two activations only
  });
});

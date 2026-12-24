// Finding I-1(b) (test gap), and a check of what mechanism.md s.7 says about the restart: a silence long enough to
// lose the index, with a move of difficulty AND an era boundary inside it. The first call that
// has an index again must settle, in one step and at this block's reward:
//   profit and loss  = matched x (index(reward now, mean now) - index(reward now, mean before))
//   funding          = rate x matched x (every block since the last accrual) x index(reward now, mean before)
// and nothing before that call. The repository's unit test of the restart holds difficulty still
// and has no boundary; see REPORT.md for the mutants that pass the repository's suite and fail here.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  paramsOf,
  blockReward,
  hashprice,
  fundingRateOf,
  fundingOwed,
  initialMargin,
  eventsOf,
  sameBlock,
  mineTo,
} = require("./helpers");

const GAS = { gasLimit: 3_000_000n };
const SHAPE = { readingBlocks: 4n, windowReadings: 5n, minReadings: 3n, noticeBlocks: 20n };
const B = SHAPE.readingBlocks;
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

async function readAhead(perp, ahead, difficulty, call) {
  const target = ((await latest()) / B + BigInt(ahead)) * B;
  await mineTo(target);
  const [, receipt] = await sameBlock([() => perp.setDifficulty(difficulty, GAS), call ?? (() => perp.poke(0, GAS))]);
  return receipt;
}

describe("HashPerp v0.4.0: a standstill with a difficulty move and an era boundary inside it", function () {
  it("settles the whole gap once, at this block's reward, and nothing before", async function () {
    const [, alice, bob, keeper] = await ethers.getSigners();
    for (const s of [alice, bob, keeper]) await setBalance(s.address, 10n ** 24n);
    const target = ((await latest()) / B + 1n) * B;
    await mineTo(target);
    const eraLength = target + 50n;
    const perp = await deployPerp({ ...SHAPE, eraLength });
    expect(await latest()).to.equal(target);
    const p = await paramsOf(perp);
    const D0 = DEFAULT_DIFFICULTY;
    await readAhead(perp, 1, D0);
    await readAhead(perp, 1, D0);
    const index0 = await perp.lastIndex();
    const margin = 4n * initialMargin(2n * UNIT, index0, p);
    await perp.connect(alice).requestOpen(true, 2n * UNIT, margin, { value: margin });
    await perp.connect(bob).requestOpen(false, UNIT, margin, { value: margin });
    for (let i = 0; i < 6; i++) await readAhead(perp, 1, D0, () => perp.connect(keeper).poke(5, GAS));
    const accruedAt = await perp.lastAccrualBlock();
    expect(accruedAt).to.be.lt(eraLength);
    const before = { long: (await perp.longSide()).pot, short: (await perp.shortSide()).pot };

    // Silence across the boundary; difficulty falls by 20% meanwhile.
    await mine(Number(B * (SHAPE.windowReadings + 2n)));
    expect(await latest()).to.be.gt(eraLength);
    const D1 = (D0 * 80n) / 100n;
    for (let i = 0; i < 2; i++) {
      const r = await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(5, GAS));
      expect(eventsOf(perp, r, "Accrued")).to.have.length(0);
    }
    expect(await perp.lastAccrualBlock()).to.equal(accruedAt);
    expect((await perp.longSide()).pot).to.equal(before.long);
    expect((await perp.shortSide()).pot).to.equal(before.short);
    expect(await perp.lastIndex()).to.equal(index0);

    const receipt = await readAhead(perp, 1, D1, () => perp.connect(keeper).poke(5, GAS));
    const n = BigInt(receipt.blockNumber);
    const reward = blockReward(n, eraLength);
    expect(reward).to.equal(4n * WAD);
    const now = hashprice(reward, D1, p.unitHashrate);
    const was = hashprice(reward, D0, p.unitHashrate); // the old mean at the new reward
    expect(was).to.equal((index0 * 4n) / 5n);
    const pnl = (UNIT * (now - was)) / WAD;
    const rate = fundingRateOf(2n * UNIT, UNIT, p);
    expect(rate).to.be.gt(0n);
    const funding = fundingOwed(UNIT, rate, n - accruedAt, was, p);
    expect(funding).to.be.gt(0n);

    const [accrued] = eventsOf(perp, receipt, "Accrued");
    expect(accrued.args.index).to.equal(now);
    expect(accrued.args.netToLongs, "profit and loss less funding, both at this block's reward").to.equal(
      pnl - funding,
    );
    expect((await perp.longSide()).pot).to.equal(before.long + pnl - funding);
    expect((await perp.shortSide()).pot).to.equal(before.short - pnl + funding);
    expect(await perp.lastAccrualBlock()).to.equal(n);
    // The era step itself (index0 -> was, a fifth of the index) moved nothing.
    expect(pnl).to.be.lt((index0 * 21n) / 100n);
  });
});

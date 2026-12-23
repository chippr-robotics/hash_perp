// PoC 4. The moving average only smooths if somebody else keeps touching the contract.
//
// `_nextEma` weights the CURRENT block's difficulty by elapsed/W. After W = 270 quiet blocks (about
// an hour, which is the normal state of a small market) the "average" is simply the spot
// difficulty of whichever block the next caller picks. Same difficulty path, same position:
//   - touched every block, a 60-block +2% excursion moves the index 0.4% and nothing happens;
//   - left alone, the first caller during the excursion moves the index the full 2%, a long that
//     was 1 point of entry notional above maintenance is liquidated, and the caller takes the 5% bounty.
// The caller of `liquidate` chooses the block, so the choice of sample belongs to the party with
// the incentive.
//
// The second test shows the same freedom between touches: for one difficulty path the caller can
// place the index anywhere in a band by choosing how many samples to take.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const {
  MAINNET,
  UNIT,
  DEFAULT_DIFFICULTY,
  deployPerp,
  open,
  openAt,
  mine,
  actors,
  free,
  fmt,
  pct,
} = require("./pocUtil");

// Difficulty at which the index is 66% of its starting value: the long below then has equity of
// 1.16x entry notional against a 1.15x maintenance requirement.
const BASE = (DEFAULT_DIFFICULTY * 100n) / 66n;
const SPIKE = (BASE * 102n) / 100n; // +2%

async function nearMaintenance() {
  const [alice, bob, attacker, keeper] = await actors();
  const perp = await deployPerp({ ...MAINNET });
  const long = await open(perp, alice, true, 100n * UNIT); // minimum margin
  await openAt(perp, bob, false, 100n * UNIT, 300n);
  await perp.setDifficulty(BASE);
  await mine(270);
  await perp.poke();
  const view = await perp.previewPosition(long.id);
  expect(view.liquidatable).to.equal(false);
  return { perp, alice, bob, attacker, keeper, long };
}

describe("PoC 4: lazy sampling lets the caller pick the index", function () {
  it("touched every block: a 60-block +2% difficulty excursion never makes the long liquidatable", async function () {
    const { perp, keeper, long } = await loadFixture(nearMaintenance);
    await mine(268);
    await perp.poke(); // difficulty unchanged, average unchanged
    const before = await perp.getIndex();

    await perp.setDifficulty(SPIKE);
    let lowest = before;
    for (let i = 0; i < 60; i++) {
      await perp.connect(keeper).poke();
      const index = await perp.lastIndex();
      if (index < lowest) lowest = index;
      expect((await perp.previewPosition(long.id)).liquidatable).to.equal(false);
    }
    await perp.setDifficulty(BASE);
    await perp.connect(keeper).poke();
    console.log(`      index moved at most ${pct(before - lowest, before)} during the excursion`);
    await expect(perp.connect(keeper).liquidate(long.id)).to.be.revertedWithCustomError(perp, "NotLiquidatable");
  });

  it("left alone for a window: the first caller in the excursion liquidates it and takes 5% of notional", async function () {
    const { perp, alice, attacker, long } = await loadFixture(nearMaintenance);
    await mine(269); // nobody touches the contract for an hour
    const before = await perp.getIndex();
    const equityBefore = await perp.previewEquity(long.id);

    await perp.setDifficulty(SPIKE);
    // One call, in a block of the attacker's choosing.
    await perp.connect(attacker).liquidate(long.id);
    const after = await perp.getIndex();
    const bounty = await free(perp, attacker);
    const returned = await free(perp, alice);

    console.log(`      index moved ${pct(before - after, before)} in one sample`);
    console.log(
      `      bounty ${fmt(bounty)} = ${pct(bounty, long.notional)} of entry notional; owner keeps ${fmt(returned)} of ${fmt(equityBefore)}`,
    );
    expect(bounty).to.equal((long.notional * 5n) / 100n);
    // The difficulty excursion itself cost the long about 1.3% of entry notional; the bounty costs 5%.
    expect(equityBefore - returned).to.be.gt(bounty);
  });

  it("between touches the caller chooses how much of a difficulty move the index has seen", async function () {
    const [caller] = await actors();
    // Difficulty steps up 5% and stays there for 270 blocks. Two callers, same chain.
    async function run(pokes) {
      const perp = await deployPerp({ ...MAINNET });
      const start = await perp.getIndex();
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 105n) / 100n);
      const from = await perp.lastAccrualBlock();
      const target = from + 271n;
      const step = 270n / BigInt(pokes);
      for (let i = 1; i <= pokes; i++) {
        const at = i === pokes ? target : from + 1n + step * BigInt(i);
        const now = BigInt(await caller.provider.getBlockNumber());
        if (at - now - 1n > 0n) await mine(at - now - 1n);
        await perp.connect(caller).poke();
      }
      expect(await perp.lastAccrualBlock()).to.equal(target);
      return { start, end: await perp.lastIndex() };
    }
    const once = await run(1);
    const often = await run(135);
    const dropOnce = once.start - once.end;
    const dropOften = often.start - often.end;
    console.log(`      one sample after 271 blocks:  index -${pct(dropOnce, once.start)}`);
    console.log(`      135 samples over 271 blocks:  index -${pct(dropOften, often.start)}`);
    // Same block, same difficulty history, a different index: the gap is about 37% of the move.
    expect(dropOnce).to.be.gt((dropOften * 150n) / 100n);
  });
});

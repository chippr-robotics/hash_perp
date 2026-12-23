// PoC 5. The index is a LAGGING average of a public number, positions open and close at the index
// with no fee, no spread and no price impact, and a position only has exposure while someone
// chooses to face it. Whenever spot difficulty is away from the average the direction of the next
// several hundred index updates is public, so the counterparty shows up exactly when the passive
// side is about to lose and is absent when it would win.
//
// Here a keeper pokes EVERY block (the best case for smoothing). Difficulty drifts down 2% and
// later drifts back to where it was. The hedging miner's short ends the round trip with the index
// back at its entry level and ~1.1% of notional gone; the opportunist who was long only during the
// predictable leg has it.
const { expect } = require("chai");
const { MAINNET, UNIT, DEFAULT_DIFFICULTY, deployPerp, openAt, mine, actors, free, fmt, pct } = require("./pocUtil");

async function ramp(perp, keeper, from, to, steps) {
  for (let i = 1; i <= steps; i++) {
    const d = from + ((to - from) * BigInt(i)) / BigInt(steps);
    await perp.setDifficulty(d);
    await perp.connect(keeper).poke();
  }
}

async function pokeEveryBlock(perp, keeper, blocks) {
  for (let i = 0; i < blocks; i++) await perp.connect(keeper).poke();
}

describe("PoC 5: the lagging average is traded against the passive side", function () {
  this.timeout(300_000);

  it("a lone hedger is matched only for the leg it loses", async function () {
    const [miner, opportunist, keeper] = await actors();
    const perp = await deployPerp({ ...MAINNET });
    const hedge = await openAt(perp, miner, false, 100n * UNIT, 200n);
    const entryIndex = hedge.index;
    const low = (DEFAULT_DIFFICULTY * 98n) / 100n;

    // Leg 1: difficulty drifts down 2% over 80 blocks (0.025% per block; consensus allows 0.05% up
    // and far more down). The average has barely started to follow.
    await ramp(perp, keeper, DEFAULT_DIFFICULTY, low, 40);
    const spot = low;
    const ema = await perp.emaDifficulty();
    const lagBps = ((ema - spot) * 10_000n) / spot;
    console.log(`      average is ${Number(lagBps) / 100}% above spot difficulty: the index will rise`);
    expect(lagBps).to.be.gt(150n);

    // The opportunist takes the other side now, and only now. Balanced book: zero funding.
    const long = await openAt(perp, opportunist, true, 100n * UNIT, 151n);
    expect(await perp.getFundingRate()).to.equal(0n);
    await pokeEveryBlock(perp, keeper, 270);
    await perp.connect(opportunist).closePosition(long.id);
    const profit = (await free(perp, opportunist)) - long.margin;
    console.log(
      `      opportunist: margin ${fmt(long.margin)}, 271 blocks, profit ${fmt(profit)} = ${pct(profit, long.notional)} of notional, ${pct(profit, long.margin)} on margin`,
    );
    expect(profit).to.be.gt(long.notional / 100n); // more than 1% of notional

    // Leg 2: difficulty drifts back. The index now falls, which is what the hedge is for, but
    // nobody is on the other side, so the hedger gains nothing.
    await ramp(perp, keeper, low, DEFAULT_DIFFICULTY, 40);
    await mine(270);
    await perp.connect(keeper).poke();
    expect(await perp.getIndex()).to.equal(entryIndex);

    const loss = hedge.margin - (await perp.previewEquity(hedge.id));
    console.log(
      `      hedger: index back at entry, equity down ${fmt(loss)} = ${pct(loss, hedge.notional)} of notional`,
    );
    expect(loss).to.be.closeTo(profit, 10n);
  });

  it("in a balanced book the same trade dilutes the passive side it joins and still clears funding", async function () {
    const [alice, miner, opportunist, keeper] = await actors();
    const perp = await deployPerp({ ...MAINNET });
    const passiveLong = await openAt(perp, alice, true, 100n * UNIT, 200n);
    await openAt(perp, miner, false, 100n * UNIT, 200n);
    const low = (DEFAULT_DIFFICULTY * 98n) / 100n;
    await ramp(perp, keeper, DEFAULT_DIFFICULTY, low, 40);
    const before = await perp.previewEquity(passiveLong.id);

    // Join the side that is about to win with 25 units: longs are now 125 against 100.
    const long = await openAt(perp, opportunist, true, 25n * UNIT, 151n);
    await pokeEveryBlock(perp, keeper, 270);
    await perp.connect(opportunist).closePosition(long.id);
    const profit = (await free(perp, opportunist)) - long.margin;
    const passiveGain = (await perp.previewEquity(passiveLong.id)) - before;
    console.log(
      `      opportunist (25 units) net of funding: ${fmt(profit)} = ${pct(profit, long.margin)} on margin in 271 blocks`,
    );
    console.log(
      `      passive long (100 units) gained ${fmt(passiveGain)}; without the entrant it would have gained ~${fmt(passiveGain + profit)}`,
    );
    expect(profit).to.be.gt(0n);
    // The entrant's gain per unit is the same as the incumbent's: taken straight from it.
    expect(profit * 4n).to.be.closeTo(passiveGain, passiveGain / 100n);
  });
});

// PoC 1. The era-boundary step is a free, one-block, deterministic transfer.
//
// mechanism.md section 1 and 3 say the 20% step is "priced by who is willing to stand on which side"
// and that funding is "the market's price for the step". Funding is capped at 1% per 270 blocks,
// i.e. 0.0037% per block; the step is 20% in ONE block. A short that joins in the last block of the
// old era pays one block of funding and collects 20% of the matched notional; because the heavier
// side is scaled pro rata by nominal size, it also takes the hedge away from shorts that were there
// (and paying funding) all along.
const { expect } = require("chai");
const { MAINNET, UNIT, deployPerp, openAt, mine, actors, free, fmt, pct, blockNumber } = require("./pocUtil");

describe("PoC 1: era-boundary snipe", function () {
  it("a one-block short takes 99% of the hedge an incumbent short was paying for", async function () {
    const [alice, miner, attacker] = await actors();
    const boundary = (await blockNumber()) + 60n;
    const perp = await deployPerp({ ...MAINNET, eraLength: boundary });

    // A balanced market: one long, one hedging miner, 100 units each.
    const long = await openAt(perp, alice, true, 100n * UNIT, 300n);
    const hedge = await openAt(perp, miner, false, 100n * UNIT);
    const index = hedge.index;
    const notional100 = hedge.notional;

    // Last block of era 0: the attacker opens 99x the miner's size on the same side.
    await mine(boundary - (await blockNumber()) - 1n);
    const snipe = await openAt(perp, attacker, false, 9_900n * UNIT);
    expect(BigInt(snipe.receipt.blockNumber)).to.equal(boundary);
    expect(snipe.index).to.equal(index);

    // First block of era 1: the attacker closes. Two transactions, two consecutive blocks.
    const tx = await perp.connect(attacker).closePosition(snipe.id);
    expect(BigInt((await tx.wait()).blockNumber)).to.equal(boundary + 1n);
    expect(await perp.getIndex()).to.equal((index * 4n) / 5n);

    const profit = (await free(perp, attacker)) - snipe.margin;
    const minerGain = (await perp.previewEquity(hedge.id)) - hedge.margin;
    const longLoss = long.margin - (await perp.previewEquity(long.id));
    const step = notional100 / 5n; // 20% of 100 units of notional

    console.log(`      step on 100 matched units          ${fmt(step)} coin`);
    console.log(`      attacker profit (1 block)          ${fmt(profit)} coin = ${pct(profit, step)} of the step`);
    console.log(`      attacker capital locked            ${fmt(snipe.margin)} coin`);
    console.log(
      `      incumbent miner's hedge paid       ${fmt(minerGain)} coin = ${pct(minerGain, step)} of the step`,
    );
    console.log(
      `      long's loss                        ${fmt(longLoss)} coin = ${pct(longLoss, notional100)} of notional`,
    );

    // The attacker nets > 98.9% of the step; one block of capped funding is all it costs.
    expect(profit).to.be.gt((step * 989n) / 1000n);
    // The miner who held the hedge into the boundary receives about 1% of it.
    expect(minerGain).to.be.lt((step * 11n) / 1000n);
    // The long pays the whole step.
    expect(longLoss).to.be.gt((step * 999n) / 1000n);
  });

  it("with no other short, one block returns 13.3% on the attacker's margin and funding prices none of it", async function () {
    const [alice, attacker] = await actors();
    const boundary = (await blockNumber()) + 60n;
    const perp = await deployPerp({ ...MAINNET, eraLength: boundary });

    const long = await openAt(perp, alice, true, 100n * UNIT);
    await mine(boundary - (await blockNumber()) - 1n);
    const snipe = await openAt(perp, attacker, false, 100n * UNIT);
    expect(BigInt(snipe.receipt.blockNumber)).to.equal(boundary);
    // Balanced, so the funding rate is zero: the long is paid nothing for carrying the step.
    expect(await perp.getFundingRate()).to.equal(0n);

    await perp.connect(attacker).closePosition(snipe.id);
    const profit = (await free(perp, attacker)) - snipe.margin;
    console.log(
      `      attacker margin ${fmt(snipe.margin)}  profit ${fmt(profit)}  = ${pct(profit, snipe.margin)} in one block`,
    );
    expect(profit).to.be.closeTo(snipe.notional / 5n, 10n);
    expect((profit * 10_000n) / snipe.margin).to.be.gte(1333n);

    // The long, with 150% margin, is left with 130% and has received zero funding.
    const equity = await perp.previewEquity(long.id);
    expect(long.margin - equity).to.be.closeTo(long.notional / 5n, 10n);
  });
});

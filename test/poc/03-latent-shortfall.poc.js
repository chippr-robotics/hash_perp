// PoC 3. A shortfall is only charged when the under-water position is settled, and it is charged to
// whoever is on the side AT THAT MOMENT, in whatever order they leave.
//
//  (a) An entrant who opens on a side that already carries an under-water position has its fresh
//      margin used to pay out the incumbents, with no index move at all. `openPosition` has no
//      guard and the entrant's own `previewPosition` shows full equity until it is too late.
//  (b) Among incumbents the loss is not pro rata: the first to close is paid in full, the last one
//      pays for everything. Liquidating the under-water position first gives a different split.
//  (c) Nobody is paid to liquidate an under-water position (bounty = min(paid, 5%) = 0), so the
//      state persists until someone on the side chooses the order that suits them.
//
// The under-water state is the one test/HashPerp.test.js builds in its `underwater()` fixture.
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { UNIT, DEFAULT_DIFFICULTY, deployPerp, open, openAt, actors, free, fmt } = require("./pocUtil");

const DUST = 10n ** 13n;

async function underwater() {
  const [thinOwner, fatOwner, fat2Owner, longOwner, entrant, keeper] = await actors();
  // One-block average and no funding, as in the repository's own mutualisation tests, so that the
  // index follows difficulty exactly and the numbers below are round.
  const perp = await deployPerp({ fundingK: 0n });
  const thin = await openAt(perp, thinOwner, false, 10n * UNIT); // 150%
  const fat = await openAt(perp, fatOwner, false, 1n * UNIT, 3000n); // 30x
  const fat2 = await openAt(perp, fat2Owner, false, 1n * UNIT, 3000n);
  const long = await openAt(perp, longOwner, true, 12n * UNIT, 1000n);
  // The index triples in one accrual: thin owes 2x its notional against 1.5x margin.
  await perp.setDifficulty(DEFAULT_DIFFICULTY / 3n);
  await perp.poke();
  return { perp, thinOwner, fatOwner, fat2Owner, longOwner, entrant, keeper, thin, fat, fat2, long };
}

describe("PoC 3: latent shortfall", function () {
  it("(a) an entrant's margin is paid out to incumbents without any index move", async function () {
    const { perp, fatOwner, fat2Owner, entrant, thin, fat, fat2 } = await loadFixture(underwater);

    const shortfall = -(await perp.previewEquity(thin.id));
    expect(shortfall).to.be.gt(0n);
    const potBefore = (await perp.getMarket()).shortPot;
    const fatEquity = await perp.previewEquity(fat.id);
    const fat2Equity = await perp.previewEquity(fat2.id);
    // The two healthy shorts are together owed more than the pot holds, by thin's shortfall.
    expect(fatEquity + fat2Equity - potBefore).to.be.closeTo(shortfall, 10n);

    // The entrant opens a short at the current index with the full 150%.
    const indexAtEntry = await perp.getIndex();
    const fresh = await openAt(perp, entrant, false, 2n * UNIT);
    expect(fresh.index).to.equal(indexAtEntry);
    const freshView = await perp.previewPosition(fresh.id);
    expect(freshView.equity).to.equal(fresh.margin);
    expect(freshView.closeValue).to.equal(fresh.margin); // the view says it is whole

    // Both incumbents leave. Each is paid its full equity: the gap is filled by the entrant.
    await perp.connect(fatOwner).closePosition(fat.id);
    await perp.connect(fat2Owner).closePosition(fat2.id);
    expect(await free(perp, fatOwner)).to.equal(fatEquity);
    expect(await free(perp, fat2Owner)).to.be.closeTo(fat2Equity, 10n);

    // The index has not moved since the entrant opened.
    expect(await perp.getIndex()).to.equal(indexAtEntry);
    const after = await perp.previewPosition(fresh.id);
    const lost = fresh.margin - after.closeValue;
    console.log(`      thin's shortfall          ${fmt(shortfall)}`);
    console.log(`      entrant posted            ${fmt(fresh.margin)}`);
    console.log(`      entrant can now withdraw  ${fmt(after.closeValue)}   (index unchanged since entry)`);
    expect(lost).to.be.closeTo(shortfall, 10n);

    await perp.connect(entrant).closePosition(fresh.id);
    expect(fresh.margin - (await free(perp, entrant))).to.be.closeTo(shortfall, 10n);
  });

  it("(b) the first incumbent out is paid in full and the last one bears the whole shortfall", async function () {
    const { perp, fatOwner, fat2Owner, thin, fat, fat2 } = await loadFixture(underwater);
    const shortfall = -(await perp.previewEquity(thin.id));
    const e1 = await perp.previewEquity(fat.id);
    const e2 = await perp.previewEquity(fat2.id);
    expect(e1).to.be.closeTo(e2, 10n ** 12n + 10n); // identical positions

    await perp.connect(fatOwner).closePosition(fat.id);
    await perp.connect(fat2Owner).closePosition(fat2.id);
    const paid1 = await free(perp, fatOwner);
    const paid2 = await free(perp, fat2Owner);
    console.log(`      identical equity ${fmt(e1)}: first out paid ${fmt(paid1)}, second out paid ${fmt(paid2)}`);
    expect(paid1).to.equal(e1);
    expect(e2 - paid2).to.be.closeTo(shortfall, 10n);
  });

  it("(b') liquidating the under-water position first splits the same loss evenly instead", async function () {
    const { perp, fatOwner, fat2Owner, keeper, thin, fat, fat2 } = await loadFixture(underwater);
    const shortfall = -(await perp.previewEquity(thin.id));
    const e1 = await perp.previewEquity(fat.id);
    const e2 = await perp.previewEquity(fat2.id);

    // (c) The keeper earns nothing for doing this.
    await perp.connect(keeper).liquidate(thin.id);
    expect(await free(perp, keeper)).to.equal(0n);

    await perp.connect(fatOwner).closePosition(fat.id);
    await perp.connect(fat2Owner).closePosition(fat2.id);
    expect(e1 - (await free(perp, fatOwner))).to.be.closeTo(shortfall / 2n, DUST);
    expect(e2 - (await free(perp, fat2Owner))).to.be.closeTo(shortfall / 2n, DUST);
  });

  it("(c) an under-water side keeps its upside: the other side can lose to it but cannot win from it", async function () {
    // One short, minimum margin, against one long. The index rises 2.6x: the short pot is empty
    // and the short's equity is zero. Nobody is paid to liquidate it.
    const [shortOwner, longOwner, keeper] = await actors();
    const perp = await deployPerp({ fundingK: 0n });
    const short = await open(perp, shortOwner, false, 10n * UNIT);
    const long = await openAt(perp, longOwner, true, 10n * UNIT, 300n);
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 10n) / 26n);
    await perp.poke();
    expect((await perp.getMarket()).shortPot).to.equal(0n);
    expect(await perp.connect(keeper).liquidate.staticCall(short.id)).to.equal(0n);
    const longAtPeak = await perp.previewEquity(long.id);

    // The index rises another 20%: the long is paid nothing for it (the short pot is empty)...
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 10n) / 31n);
    await perp.poke();
    expect(await perp.previewEquity(long.id)).to.equal(longAtPeak);

    // ...then falls back to where the short was wiped out: the long pays the short in full.
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 10n) / 26n);
    await perp.poke();
    const giveBack = longAtPeak - (await perp.previewEquity(long.id));
    const shortEquity = await perp.previewEquity(short.id);
    console.log(
      `      index back at the wipe-out level: long gave back ${fmt(giveBack)}, bankrupt short now worth ${fmt(shortEquity)}`,
    );
    expect(giveBack).to.be.gt(0n);
    expect(shortEquity).to.be.closeTo(giveBack, 20n);
    // The short can now walk away with money it did not have at this same index a moment ago.
    await perp.connect(shortOwner).closePosition(short.id);
    expect(await free(perp, shortOwner)).to.be.closeTo(giveBack, 20n);
  });
});

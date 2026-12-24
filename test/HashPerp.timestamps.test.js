// Economic review of v0.4.0, finding 1: a block producer moves the index by its choice of
// timestamps alone. No hashrate is switched off, no block is withheld, nothing is paid.
//
// scripts/research/timestamps.js is the model: a producer with share p of hashrate stamps
// its own blocks inside the consensus bounds, and difficulty settles where the rule's truncation
// puts it. Here one simulated path of that difficulty is fed to the contract at ETC's parameters,
// with an honest keeper taking every reading in the first block of every bucket and executing
// every request in the block it falls due, so nothing depends on a thin market.
//
// The producer's position is requested a notice before it changes its policy and its close is
// requested as it becomes active: every notice is given properly.
//
//   HASHPERP_SOLC_PATH=... npx hardhat test test/HashPerp.timestamps.test.js
"use strict";
const { expect } = require("chai");
// HASHPERP_REVIEW_VERBOSE=1 prints the figures the documents quote.
const log = process.env.HASHPERP_REVIEW_VERBOSE ? console.log : () => {};
const { ethers, WAD, UNIT, GAS, DAY, pct, etc, walk } = require("./replay");
const { simulate } = require("../scripts/research/timestamps");
const { blockReward } = require("./helpers");

describe("HashPerp v0.4.0, open: a block producer's timestamps move the index for nothing", function () {
  this.timeout(3_600_000);

  /**
   * The producer stamps `before` until its position is active and `after` from then on, and is
   * long if `long`. Facing it: a position of twice its size on the other side. Beside it: one of
   * its own size on its side.
   */
  async function run({ share, future, before, after, long, seed = 2026 }) {
    const market = await etc();
    const { perp, signers, p } = market;
    const [facing, beside, attacker, keeper] = signers;
    const notice = Number(p.noticeBlocks);
    const PRE = 2 * DAY; // the path has settled under the first policy before the contract exists
    const asks = DAY + 30;
    const flip = DAY + 200 + notice; // the first bucket after the positions are active
    const exits = flip + notice;
    const end = exits + 200;
    const sim = simulate(PRE + end + 1, share, (i) => (i <= PRE + flip ? before : after), seed, future);
    const difficulty = (o) => Math.exp(sim.x[PRE + o]);

    const size = 5_000n * UNIT;
    // Set once the index is ready: the asks below are built before that and sent after.
    // eslint-disable-next-line prefer-const
    let margin;
    const ask = (who, isLong, amount) => () =>
      perp.connect(who).requestOpen(isLong, amount, (margin * amount) / size, {
        value: (margin * amount) / size + p.executionBounty,
        ...GAS,
      });
    const poke = () => perp.connect(keeper).poke(10, GAS);
    const events = {
      [DAY + 10]: () => [ask(facing, !long, 2n * size), poke],
      [DAY + 20]: () => [ask(beside, long, size), poke],
      [asks]: () => [ask(attacker, long, size), poke],
      // The keeper executes each request in the block it falls due.
      [DAY + 10 + notice]: () => [poke],
      [DAY + 20 + notice]: () => [poke],
      [asks + notice]: () => [poke],
      [flip]: () => [poke, () => perp.connect(attacker).requestClose(3n, { value: p.executionBounty, ...GAS })],
      [exits]: () => [poke],
    };
    const seen = {};
    await walk(market, 0, DAY, difficulty, () => [poke]);
    const start = await perp.getIndex();
    margin = 2n * ((size * start) / WAD);
    await walk(market, DAY + 1, end, difficulty, (o) => (events[o] ? events[o]() : [poke]), {
      extra: Object.keys(events).map(Number),
      each: async (o) => {
        if (o === asks + notice || o === exits) {
          seen[o] = {
            index: await perp.getIndex(),
            facing: await perp.previewEquity(1n),
            beside: await perp.previewEquity(2n),
          };
        }
      },
    });
    expect(await perp.positionCount()).to.equal(2); // the attacker's position has been closed
    expect((await perp.getMarket()).readings).to.equal(32n);
    const entry = seen[asks + notice].index;
    const exit = seen[exits].index;
    const notional = (size * entry) / WAD;
    const reward = blockReward(BigInt(await ethers.provider.getBlockNumber()), p.eraLength);
    // The attacker's own blocks per real day in each phase.
    const rate = (from, to) => {
      let n = 0;
      for (let i = PRE + from; i < PRE + to; i++) n += sim.mine[i];
      return (n / (sim.time[PRE + to] - sim.time[PRE + from])) * 86400;
    };
    return {
      entry,
      exit,
      notional,
      rewards: Number((notional * 1000n) / reward) / 1000,
      attacker: (await perp.marginBalance(attacker.address)) - margin,
      facing: seen[exits].facing - seen[asks + notice].facing,
      beside: seen[exits].beside - seen[asks + notice].beside,
      before: rate(0, flip),
      after: rate(flip + DAY, end),
      honest: (share * 86400) / 13.11, // timestamps.js: block time with everyone honest
      lighter: sim.lighter,
    };
  }
  const report = (name, r) =>
    log(
      `      ${name}: index from entry to exit ${pct(r.exit - r.entry, r.entry)}; the producer's position (${r.rewards.toFixed(0)} block rewards of notional) ` +
        `${pct(r.attacker, r.notional)} of its notional; the side facing it ${pct(r.facing, 2n * r.notional)} of its notional; ` +
        `the position beside it ${pct(r.beside, r.notional)}; producer's blocks a day ${r.before.toFixed(0)} before the switch, ${r.after.toFixed(0)} after (honest: ${r.honest.toFixed(0)})`,
    );

  it("30% of blocks, never stamped ahead of the clock: about 7% of notional for a long, and again for a short on the way back", async function () {
    const control = await run({ share: 0.3, future: 0, before: "honest", after: "honest", long: true });
    report("everyone honest, long           ", control);
    const up = await run({ share: 0.3, future: 0, before: "honest", after: "low", long: true });
    report('honest -> "low", long           ', up);
    const down = await run({ share: 0.3, future: 0, before: "low", after: "honest", long: false });
    report('"low" -> honest, short          ', down);
    // The same seed with honest stamps: the mean of a day barely moves over the same two days.
    expect(control.exit - control.entry).to.be.lt((control.entry * 2n) / 100n);
    expect(control.entry - control.exit).to.be.lt((control.entry * 2n) / 100n);
    // None of its blocks is lighter than an honest stamp would have made it.
    expect(up.lighter).to.equal(0);
    expect(up.attacker).to.be.gt((up.notional * 5n) / 100n);
    expect(up.facing).to.be.lt((-2n * up.notional * 2n) / 100n);
    // It mines more blocks a day while "low" than an honest network gives it, and never fewer.
    expect(up.after).to.be.gt(up.honest);
    expect(down.attacker).to.be.gt((down.notional * 4n) / 100n);
    expect(down.before).to.be.gt(down.honest);
  });

  it("stamping up to 15 s ahead: +13% with 30% of blocks, +4% with 10%", async function () {
    const big = await run({ share: 0.3, future: 15, before: "honest", after: "low", long: true });
    report('30%, honest -> "low", long      ', big);
    const small = await run({ share: 0.1, future: 15, before: "honest", after: "low", long: true });
    report('10%, honest -> "low", long      ', small);
    expect(big.attacker).to.be.gt((big.notional * 10n) / 100n);
    expect(small.attacker).to.be.gt((small.notional * 3n) / 100n);
  });

  it('the whole swing, "high" to "low": +14% and +24%, at the price of a twentieth of its blocks while "high"', async function () {
    const plain = await run({ share: 0.3, future: 0, before: "high", after: "low", long: true });
    report('30%, future 0, "high" -> "low"  ', plain);
    const ahead = await run({ share: 0.3, future: 15, before: "high", after: "low", long: true });
    report('30%, future 15, "high" -> "low" ', ahead);
    expect(plain.attacker).to.be.gt((plain.notional * 10n) / 100n);
    expect(ahead.attacker).to.be.gt((ahead.notional * 18n) / 100n);
    expect(plain.before).to.be.lt(plain.honest);
  });
});

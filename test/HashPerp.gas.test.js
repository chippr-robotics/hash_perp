const { expect } = require("chai");
const hre = require("hardhat");

const { ethers, network } = hre;
const { loadFixture, mine, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, MAX_UINT, UNIT, DEFAULT_DIFFICULTY, deployPerp, open } = require("./helpers");

const ETHER = WAD;

// A gas estimate is made against the latest block. If someone already touched the contract in
// that block the estimate skips accrual, and the transaction, mined a block later, does not. A
// caller has to add the difference to its gas limit. These tests measure that difference and pin
// the bound the dapp's reserve has to cover (ACCRUAL_GAS_RESERVE in frontend/src/lib/gas.ts).
//
// Accrual writes seven storage slots. In a market that has already moved they are all non-zero and
// it costs about 45,000 gas. The first transfer of a new market, and any transfer into an empty pot,
// turns zero slots into non-zero ones at 20,000 gas more each: four at worst.
const ACCRUAL_GAS_BOUND = 130_000n;

describe("HashPerp gas", function () {
  before(function () {
    // Coverage instruments the bytecode, so gas figures mean nothing under it.
    if (hre.__SOLIDITY_COVERAGE_RUNNING) this.skip();
  });

  async function market() {
    const [, alice, bob, carol, keeper] = await ethers.getSigners();
    // Production-shaped smoothing and funding, so accrual does its full work.
    const perp = await deployPerp({ emaWindowBlocks: 270n, fundingIntervalBlocks: 270n });
    for (const who of [alice, bob, carol, keeper]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
    // The index starts at 216 coin per unit. Both sides are well collateralised.
    const long = await open(perp, alice, true, (3n * UNIT) / 10n, { margin: 200n * ETHER });
    const short = await open(perp, bob, false, (2n * UNIT) / 10n, { margin: 200n * ETHER });
    // A thin short at the minimum margin, which the index rise below makes liquidatable.
    const thin = await open(perp, carol, false, UNIT / 10n);
    return { perp, alice, bob, carol, keeper, long, short, thin };
  }

  /** Gas used by `call` when it is the first touch of its block, and when a poke precedes it. */
  async function measure(perp, keeper, call) {
    const snapshot = await takeSnapshot();
    const first = await (await call()).wait();
    await snapshot.restore();

    await network.provider.send("evm_setAutomine", [false]);
    try {
      const poke = await perp.connect(keeper).poke({ gasLimit: 500_000 });
      const tx = await call({ gasLimit: 800_000 });
      await network.provider.send("evm_mine");
      const [pokeReceipt, second] = await Promise.all([poke.wait(), tx.wait()]);
      expect(second.blockNumber).to.equal(pokeReceipt.blockNumber);
      return { withAccrual: first.gasUsed, withoutAccrual: second.gasUsed };
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
      await snapshot.restore();
    }
  }

  it("bounds what accrual adds to every state-changing call", async function () {
    const { perp, alice, bob, carol, keeper, long, thin } = await loadFixture(market);
    // The index rises 40% over the smoothing window: profit, loss and funding all move, and the
    // thin short falls below maintenance.
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 140n);
    await mine(2_000);
    const index = await perp.getIndex();

    const calls = {
      poke: (o = {}) => perp.connect(carol).poke(o),
      deposit: (o = {}) => perp.connect(alice).deposit({ value: ETHER, ...o }),
      withdraw: (o = {}) => perp.connect(alice).withdraw(ETHER, o),
      openPosition: (o = {}) =>
        perp
          .connect(bob)
          .openPosition(true, UNIT / 10n, (index * 2n) / 10n, 0, MAX_UINT, MAX_UINT, { value: ETHER, ...o }),
      addMargin: (o = {}) => perp.connect(alice).addMargin(long.id, ETHER, { value: ETHER, ...o }),
      removeMargin: (o = {}) => perp.connect(alice).removeMargin(long.id, ETHER, o),
      closePosition: (o = {}) => perp.connect(alice).closePosition(long.id, 0, o),
      liquidate: (o = {}) => perp.connect(alice).liquidate(thin.id, o),
    };

    const rows = [];
    for (const [name, call] of Object.entries(calls)) {
      const { withAccrual, withoutAccrual } = await measure(perp, keeper, call);
      const added = withAccrual - withoutAccrual;
      rows.push({
        call: name,
        withAccrual: Number(withAccrual),
        withoutAccrual: Number(withoutAccrual),
        added: Number(added),
      });
      expect(added, `${name}: accrual adds gas`).to.be.gt(0n);
      expect(added, `${name}: accrual within the bound`).to.be.lte(ACCRUAL_GAS_BOUND);
      // No call is expensive enough to approach a block's gas limit.
      expect(withAccrual, `${name}: total gas`).to.be.lt(400_000n);
    }
    if (process.env.REPORT_GAS) console.table(rows);
  });

  it("bounds the first accrual of a new market, which initialises the accumulators", async function () {
    const [, alice, bob, , keeper] = await ethers.getSigners();
    const perp = await deployPerp({ emaWindowBlocks: 270n, fundingIntervalBlocks: 270n });
    for (const who of [alice, bob, keeper]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
    await open(perp, alice, true, (3n * UNIT) / 10n, { margin: 200n * ETHER });
    await open(perp, bob, false, (2n * UNIT) / 10n, { margin: 200n * ETHER });
    expect((await perp.longSide()).acc).to.equal(0n);
    expect((await perp.shortSide()).acc).to.equal(0n);
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 101n);
    await mine(5);

    const index = await perp.getIndex();
    const call = (o = {}) =>
      perp
        .connect(bob)
        .openPosition(true, UNIT / 10n, (index * 2n) / 10n, 0, MAX_UINT, MAX_UINT, { value: ETHER, ...o });
    const { withAccrual, withoutAccrual } = await measure(perp, keeper, call);
    const added = withAccrual - withoutAccrual;
    if (process.env.REPORT_GAS) console.log(`      first accrual adds ${added} gas to openPosition (${withAccrual})`);
    // More than the steady state, which is why a percentage margin alone is not enough.
    expect(added).to.be.gt(60_000n);
    expect(added).to.be.lte(ACCRUAL_GAS_BOUND);
  });

  it("keeps accrual's cost independent of the number of open positions", async function () {
    const { perp, alice, bob, keeper } = await loadFixture(market);
    const before = (await (await perp.connect(keeper).poke()).wait()).gasUsed;
    for (let i = 0; i < 30; i++) {
      await open(perp, i % 2 ? alice : bob, i % 2 === 0, UNIT / 100n);
    }
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 103n);
    await mine(50);
    const after = (await (await perp.connect(keeper).poke()).wait()).gasUsed;
    expect(after).to.be.lt(before + ACCRUAL_GAS_BOUND);
    expect(after).to.be.lt(150_000n);
  });
});

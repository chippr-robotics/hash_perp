const { expect } = require("chai");
const hre = require("hardhat");

const { ethers, network } = hre;
const { loadFixture, mine, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, UNIT, DEFAULT_DIFFICULTY, deployPerp, open, request, settleQueue } = require("./helpers");

const ETHER = WAD;
const BOUNTY = 2n * 10n ** 15n;

// A gas estimate is made against the latest block, and the transaction is mined in a later one.
// Two things can make the transaction do work the estimate did not see, and a caller has to add
// both to its gas limit. These tests measure them and pin the bounds the dapp's reserve has to
// cover (frontend/src/lib/gas.ts).
//
// Accrual. If someone already touched the contract in the block the estimate ran against, the
// estimate skips accrual and the transaction does not. Accrual writes seven storage slots. In a
// market that has already moved they are all non-zero and it costs about 45,000 gas. The first
// transfer of a new market, and any transfer into an empty pot, turns zero slots into non-zero
// ones at 20,000 gas more each: four at worst.
const ACCRUAL_GAS_BOUND = 130_000n;
// Requests. Every call that touches the market first executes up to two requests that are due,
// and a request can fall due between the estimate and the block the transaction is mined in.
// Making a position active writes the position, its side and the caller's balance; a close also
// removes the position from the list. The bound also covers what a gas limit must allow before
// refunds, which is more than is finally charged. REQUEST_GAS_RESERVE in the dapp is this figure.
const REQUEST_GAS_BOUND = 110_000n;
const REQUESTS_PER_CALL = 2n;
// Readings. The first call in a bucket of the index's window stores the bucket's reading and
// drops the readings that have left the window: it looks at one stored reading for every bucket
// that has begun since the last call, up to a window of them. It is also paid for the reading
// while the pot holds a bounty: one more slot written in the pot, and the caller's balance,
// which costs most when it was nothing. An estimate made in one bucket for a transaction mined
// in the next sees none of this. READING_GAS_RESERVE in the dapp covers the first figure, a
// paid reading credited to an empty balance; the second is what such a call can cost after
// ETC's window has stood unread for all but one of its 32 buckets, and the third the same for
// the largest window the contract accepts.
const READING_GAS_BOUND = 54_000n;
const SILENCE_GAS_BOUND = 135_000n;
const LARGEST_WINDOW_GAS_BOUND = 975_000n;
// The pot. A request reads it and, when it is short of the readings a request leaves in it,
// writes it: 3,000 gas to top it up and 20,000 to fill it from nothing. An estimate made
// before a reading was paid for, for a request mined after it, misses the first of these and
// never the second. Adding to the pot is a call of its own, dearest when the pot was empty.
// The last bound is the whole of a call that does nothing but take a paid reading, in a market
// with positions on both sides and the index moving: what a reading bounty has to pay for.
const POT_FILL_GAS_BOUND = 25_000n;
const FUND_GAS_BOUND = 95_000n;
const PAID_POKE_GAS_BOUND = 150_000n;

describe("HashPerp gas", function () {
  before(function () {
    // Coverage instruments the bytecode, so gas figures mean nothing under it.
    if (hre.__SOLIDITY_COVERAGE_RUNNING) this.skip();
  });

  async function market() {
    const [, alice, bob, carol, keeper] = await ethers.getSigners();
    // Production-shaped funding and bounty, so accrual and the queue do their full work.
    const perp = await deployPerp({ fundingIntervalBlocks: 6600n, noticeBlocks: 20n, executionBounty: BOUNTY });
    for (const who of [alice, bob, carol, keeper]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
    // The index starts at 216 coin per unit. Both sides are well collateralised.
    const long = await open(perp, alice, true, (3n * UNIT) / 10n, { margin: 200n * ETHER, executor: keeper });
    const short = await open(perp, bob, false, (2n * UNIT) / 10n, { margin: 200n * ETHER, executor: keeper });
    // A thin short at the minimum margin, which the index rise below makes liquidatable.
    const thin = await open(perp, carol, false, UNIT / 10n, { executor: keeper });
    return { perp, alice, bob, carol, keeper, long, short, thin };
  }

  /** Gas used by `call` when it is the first touch of its block, and when a poke precedes it. */
  async function measure(perp, keeper, call) {
    const snapshot = await takeSnapshot();
    const first = await (await call()).wait();
    await snapshot.restore();

    await network.provider.send("evm_setAutomine", [false]);
    try {
      const poke = await perp.connect(keeper).poke(0, { gasLimit: 500_000 });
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
    // The index rises 40%: profit, loss and funding all move, and the thin short falls below
    // maintenance.
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 140n);
    await mine(2_000);
    const index = await perp.getIndex();

    const calls = {
      poke: (o = {}) => perp.connect(carol).poke(5, o),
      deposit: (o = {}) => perp.connect(alice).deposit({ value: ETHER, ...o }),
      withdraw: (o = {}) => perp.connect(alice).withdraw(ETHER, o),
      requestOpen: (o = {}) =>
        perp.connect(bob).requestOpen(true, UNIT / 10n, (index * 2n) / 10n, { value: ETHER, ...o }),
      addMargin: (o = {}) => perp.connect(alice).addMargin(long.id, ETHER, { value: ETHER, ...o }),
      removeMargin: (o = {}) => perp.connect(alice).removeMargin(long.id, ETHER, o),
      requestClose: (o = {}) => perp.connect(alice).requestClose(long.id, o),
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
    const perp = await deployPerp({ fundingIntervalBlocks: 6600n, executionBounty: BOUNTY });
    for (const who of [alice, bob, keeper]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
    await open(perp, alice, true, (3n * UNIT) / 10n, { margin: 200n * ETHER, executor: keeper });
    await open(perp, bob, false, (2n * UNIT) / 10n, { margin: 200n * ETHER, executor: keeper });
    expect((await perp.longSide()).acc).to.equal(0n);
    expect((await perp.shortSide()).acc).to.equal(0n);
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 101n);
    await mine(5);

    const index = await perp.getIndex();
    const call = (o = {}) =>
      perp.connect(bob).requestOpen(true, UNIT / 10n, (index * 2n) / 10n, { value: ETHER, ...o });
    const { withAccrual, withoutAccrual } = await measure(perp, keeper, call);
    const added = withAccrual - withoutAccrual;
    if (process.env.REPORT_GAS) console.log(`      first accrual adds ${added} gas to requestOpen (${withAccrual})`);
    // More than the steady state, which is why a percentage margin alone is not enough.
    expect(added).to.be.gt(60_000n);
    expect(added).to.be.lte(ACCRUAL_GAS_BOUND);
  });

  // Three kinds of request: a position made active, a position closed, and the close of a
  // position that was liquidated while it waited.
  const kinds = {
    async activation({ perp, carol }) {
      for (let i = 0; i < 2; i++) await request(perp, carol, i === 0, UNIT / 10n);
    },
    async close({ perp, alice, bob, long, short }) {
      await perp.connect(alice).requestClose(long.id);
      await perp.connect(bob).requestClose(short.id);
    },
    async "close of a liquidated position"({ perp, alice, bob, carol, keeper, long, short, thin }) {
      const second = await open(perp, carol, false, UNIT / 10n, { executor: keeper });
      await perp.connect(carol).requestClose(thin.id);
      await perp.connect(carol).requestClose(second.id);
      // A closing position is removed only below its close-out margin. Shorts are the heavier
      // side here and carry three quarters of the move each, so it takes a large one.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 250n);
      await perp.connect(keeper).liquidate(thin.id);
      await perp.connect(keeper).liquidate(second.id);
      // Keep the fixture's own positions out of the way of the measured call.
      expect((await perp.getPosition(long.id)).active && (await perp.getPosition(short.id)).active).to.equal(true);
      expect(alice.address).to.not.equal(bob.address);
    },
  };

  for (const [kind, prepare] of Object.entries(kinds)) {
    it(`bounds what executing a request adds to a call: ${kind}`, async function () {
      const f = await loadFixture(market);
      const { perp, keeper } = f;
      await prepare(f);
      await mine(30);
      expect(await perp.queuedRequests()).to.equal(REQUESTS_PER_CALL);
      // A call that does nothing to the market but touch it, by an account whose balance slot
      // is already in use, as an executor's usually is.
      const call = () => perp.connect(keeper).poke(REQUESTS_PER_CALL);

      const snapshot = await takeSnapshot();
      const receipt = await (await call()).wait();
      expect(await perp.queuedRequests()).to.equal(0n);
      const withRequests = receipt.gasUsed;
      await snapshot.restore();

      // The same call in the same block with nothing to execute.
      const idle = (await (await perp.connect(keeper).poke(0)).wait()).gasUsed;
      await snapshot.restore();
      const each = (withRequests - idle) / REQUESTS_PER_CALL;
      if (process.env.REPORT_GAS) console.log(`      ${kind}: ${each} gas a request`);
      expect(each, "a request costs gas").to.be.gt(0n);
      expect(each, "within the bound").to.be.lte(REQUEST_GAS_BOUND);
    });
  }

  it("bounds a call that both accrues and executes two requests", async function () {
    const { perp, alice, carol, keeper, long } = await loadFixture(market);
    for (let i = 0; i < 2; i++) await request(perp, carol, i === 0, UNIT / 10n);
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 110n);
    await mine(30);
    const snapshot = await takeSnapshot();
    const busy = (await (await perp.connect(alice).addMargin(long.id, ETHER)).wait()).gasUsed;
    await snapshot.restore();

    // The same call when another has accrued and emptied the queue earlier in its block: what
    // a gas estimate can see at best.
    await network.provider.send("evm_setAutomine", [false]);
    let quiet;
    try {
      await perp.connect(keeper).poke(5, { gasLimit: 800_000 });
      const tx = await perp.connect(alice).addMargin(long.id, ETHER, { gasLimit: 800_000 });
      await network.provider.send("evm_mine");
      quiet = (await tx.wait()).gasUsed;
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
    }
    const added = busy - quiet;
    if (process.env.REPORT_GAS) console.log(`      accrual and two requests add ${added} gas to addMargin (${busy})`);
    expect(added).to.be.gt(0n);
    expect(added).to.be.lte(ACCRUAL_GAS_BOUND + REQUESTS_PER_CALL * REQUEST_GAS_BOUND);
    expect(busy).to.be.lt(600_000n);
  });

  it("bounds the gas limit two requests need at their dearest, before refunds", async function () {
    // The dearest requests there are: the first position on each side of a new market, executed
    // by an account that has never held a balance. A gas limit has to cover what a call uses
    // before refunds, which is what an estimate reports.
    const [, alice, bob, , , stranger] = await ethers.getSigners();
    const perp = await deployPerp({ fundingIntervalBlocks: 6600n, noticeBlocks: 20n, executionBounty: BOUNTY });
    await request(perp, alice, true, UNIT / 10n);
    await request(perp, bob, false, UNIT / 10n);
    await mine(30);
    expect(await perp.marginBalance(stranger.address)).to.equal(0n);
    const snapshot = await takeSnapshot();
    const busy = await perp.connect(stranger).poke.estimateGas(REQUESTS_PER_CALL);
    const idle = await perp.connect(stranger).poke.estimateGas(0);
    await snapshot.restore();
    const added = busy - idle;
    if (process.env.REPORT_GAS) console.log(`      two first requests need ${added} gas of limit (${busy})`);
    expect(added).to.be.gt(0n);
    expect(added).to.be.lte(REQUESTS_PER_CALL * REQUEST_GAS_BOUND);
  });

  it("executes a long queue at a steady cost a request, a hundred well inside a block", async function () {
    const [, alice, bob, , keeper] = await ethers.getSigners();
    // A notice longer than the queue, so that no request executes another on its way in.
    const perp = await deployPerp({ fundingIntervalBlocks: 6600n, noticeBlocks: 200n, executionBounty: BOUNTY });
    for (const who of [alice, bob, keeper]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
    for (let i = 0; i < 100; i++) await request(perp, i % 2 ? alice : bob, i % 2 === 0, UNIT / 100n);
    await mine(200);
    expect(await perp.dueRequests()).to.equal(100n);
    const few = (await (await perp.connect(keeper).poke(10)).wait()).gasUsed;
    expect(await perp.queuedRequests()).to.equal(90n);
    const many = (await (await perp.connect(keeper).poke(90)).wait()).gasUsed;
    expect(await perp.queuedRequests()).to.equal(0n);
    if (process.env.REPORT_GAS) {
      console.log(`      poke(10) ${few} gas, poke(90) ${many} gas, ${many / 90n} a request`);
    }
    expect(many / 90n).to.be.lte(REQUEST_GAS_BOUND);
    expect(few / 10n).to.be.lte(REQUEST_GAS_BOUND + ACCRUAL_GAS_BOUND / 10n);
    // ETC's block gas limit is 8,000,000.
    expect(few + many).to.be.lt(8_000_000n);
    // The bounty covers the gas at any price a transaction is likely to pay.
    expect((BOUNTY * 90n) / many).to.be.gte(20n * 10n ** 9n);
  });

  describe("readings", function () {
    const latest = async () => BigInt(await ethers.provider.getBlockNumber());
    const READING = 3n * 10n ** 14n;
    /** A poke in the first block of the bucket `ahead` buckets after the current one. */
    async function pokeAhead(perp, blocks, ahead, caller) {
      const target = ((await latest()) / blocks + BigInt(ahead)) * blocks;
      const wait = target - 1n - (await latest());
      if (wait > 0n) await mine(wait);
      const receipt = await (await perp.connect(caller ?? (await ethers.getSigners())[0]).poke(0)).wait();
      expect(BigInt(receipt.blockNumber)).to.equal(target);
      return receipt.gasUsed;
    }

    it("bounds what a reading adds to a call, paid for or not, one bucket on and after a long silence", async function () {
      const [, alice, warm, cold, late, other] = await ethers.getSigners();
      // ETC's window, in buckets of four blocks, with readings paid for.
      const blocks = 4n;
      const perp = await deployPerp({
        readingBlocks: blocks,
        windowReadings: 32n,
        minReadings: 24n,
        noticeBlocks: 128n,
        executionBounty: BOUNTY,
        readingBounty: READING,
      });
      for (let i = 0; i < 40; i++) await pokeAhead(perp, blocks, 1);
      expect((await perp.getMarket()).readings).to.equal(32n);

      // A call in a bucket that has its reading, and the first call in the next. Nothing has
      // been requested yet, so the pot is empty and the reading is not paid for.
      const without = (await (await perp.poke(0)).wait()).gasUsed;
      const unpaid = await pokeAhead(perp, blocks, 1);
      expect(unpaid - without).to.be.gt(0n);

      // A request fills the pot. A paid reading also moves a bounty from the pot to the
      // caller's balance: dearest for a caller whose balance was nothing.
      await request(perp, alice, true, UNIT);
      expect(await perp.readingPot()).to.equal(64n * READING);
      await pokeAhead(perp, blocks, 1, warm);
      const paidWarm = await pokeAhead(perp, blocks, 1, warm);
      const paidCold = await pokeAhead(perp, blocks, 1, cold);
      expect(await perp.marginBalance(cold.address)).to.equal(READING);
      expect(paidWarm).to.be.gt(unpaid);
      expect(paidCold).to.be.gt(paidWarm);
      expect(paidCold - without).to.be.lt(READING_GAS_BOUND);

      // Thirty-one buckets with no call: every reading but the last has left, and the call that
      // finds it so looks at each of their slots, and is paid for its own.
      const silence = await pokeAhead(perp, blocks, 31, late);
      expect(await perp.marginBalance(late.address)).to.equal(READING);
      expect((await perp.getMarket()).readings).to.equal(2n);
      expect(silence - without).to.be.lt(SILENCE_GAS_BOUND);
      // One bucket more and there is nothing to look at.
      await pokeAhead(perp, blocks, 1);
      const empty = await pokeAhead(perp, blocks, 32, other);
      expect((await perp.getMarket()).readings).to.equal(1n);
      expect(empty).to.be.lt(paidCold);
      if (process.env.HASHPERP_GAS_VERBOSE) {
        console.log(
          `      reading +${unpaid - without} unpaid, +${paidWarm - without} paid to a balance, ` +
            `+${paidCold - without} paid to an empty one (${paidCold} in all); ` +
            `after 31 silent buckets +${silence - without}, after 32 ${empty}`,
        );
      }
    });

    it("bounds what the pot adds to a request, and what adding to the pot costs", async function () {
      const [, alice, warm, funder] = await ethers.getSigners();
      const blocks = 4n;
      const perp = await deployPerp({
        readingBlocks: blocks,
        windowReadings: 32n,
        minReadings: 24n,
        noticeBlocks: 128n,
        executionBounty: BOUNTY,
        readingBounty: READING,
      });
      for (let i = 0; i < 40; i++) await pokeAhead(perp, blocks, 1);
      await perp.connect(alice).deposit({ value: 1_000n * ETHER });
      await perp.connect(warm).deposit({ value: ETHER });
      const size = UNIT / 10n;
      const margin = 100n * ETHER;
      // Each request is made in a bucket whose reading has been taken, with every request
      // before it executed, from a balance, and is not the first of the market. Only what the
      // pot holds differs.
      const ask = async () => {
        await pokeAhead(perp, blocks, 1, warm);
        await perp.connect(warm).poke(10);
        expect(await perp.queuedRequests()).to.equal(0n);
        return (await (await perp.connect(alice).requestOpen(true, size, margin)).wait()).gasUsed;
      };
      const wait = async (buckets) => {
        for (let i = 0; i < buckets; i++) await pokeAhead(perp, blocks, 1, warm);
      };
      await ask();
      expect(await perp.readingPot()).to.equal(64n * READING);
      // Sixty-four paid readings empty the pot. The request that fills it from nothing pays most.
      await wait(64);
      expect(await perp.readingPot()).to.equal(0n);
      const empty = await ask();
      expect(await perp.readingPot()).to.equal(64n * READING);
      // A notice later 31 readings are left. With 34 more, the pot is full once the next
      // reading has been paid for, and the request only reads it.
      await wait(33);
      await perp.connect(funder).fundReadings({ value: 34n * READING });
      const full = await ask();
      expect(await perp.readingPot()).to.equal(64n * READING);
      // And a notice after that, 30 are left when the request is made: it writes the pot.
      await wait(33);
      const part = await ask();
      expect(await perp.readingPot()).to.equal(64n * READING);
      expect(part).to.be.gt(full);
      expect(empty).to.be.gt(part);
      expect(empty - full).to.be.lt(POT_FILL_GAS_BOUND);

      // Adding to the pot, in a bucket that has its reading: to a pot that holds something and,
      // after another 64 readings, to one that holds nothing.
      await pokeAhead(perp, blocks, 1, warm);
      const more = (await (await perp.connect(funder).fundReadings({ value: READING })).wait()).gasUsed;
      for (let i = 0; i < 64; i++) await pokeAhead(perp, blocks, 1, warm);
      expect(await perp.readingPot()).to.equal(0n);
      const fresh = (await (await perp.connect(funder).fundReadings({ value: READING })).wait()).gasUsed;
      expect(fresh).to.be.gt(more);
      expect(fresh).to.be.lt(FUND_GAS_BOUND);
      if (process.env.HASHPERP_GAS_VERBOSE) {
        console.log(
          `      a request with the pot full ${full}, +${part - full} topping it up, +${empty - full} filling it from nothing; ` +
            `fundReadings ${more} to a pot that holds something, ${fresh} to an empty one`,
        );
      }
    });

    it("bounds a call that does nothing but take a paid reading in a market with positions", async function () {
      const [, alice, bob, keeper, warm, cold] = await ethers.getSigners();
      // ETC's window and funding interval, in buckets of four blocks, with a long and a short
      // open and the index moving, so that accrual moves margin between the sides.
      const blocks = 4n;
      const perp = await deployPerp({
        readingBlocks: blocks,
        windowReadings: 32n,
        minReadings: 24n,
        noticeBlocks: 128n,
        fundingIntervalBlocks: 6600n,
        executionBounty: BOUNTY,
        readingBounty: READING,
      });
      for (let i = 0; i < 40; i++) await pokeAhead(perp, blocks, 1);
      for (const who of [alice, bob, warm]) await perp.connect(who).deposit({ value: 1_000n * ETHER });
      await perp.connect(alice).requestOpen(true, (3n * UNIT) / 10n, 200n * ETHER);
      await perp.connect(bob).requestOpen(false, (2n * UNIT) / 10n, 200n * ETHER);
      for (let i = 0; i < 34; i++) await pokeAhead(perp, blocks, 1, keeper);
      await perp.connect(keeper).poke(10);
      expect((await perp.getMarket()).longOpenInterest).to.equal((3n * UNIT) / 10n);
      // Another request keeps the pot full for what follows.
      await perp.connect(alice).requestOpen(true, UNIT / 10n, 100n * ETHER);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 103n);
      await pokeAhead(perp, blocks, 1, keeper);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 101n);

      const idle = (await (await perp.connect(warm).poke(0)).wait()).gasUsed;
      const paidWarm = await pokeAhead(perp, blocks, 1, warm);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 104n);
      const paidCold = await pokeAhead(perp, blocks, 1, cold);
      expect(await perp.marginBalance(cold.address)).to.equal(READING);
      expect(paidWarm).to.be.gt(idle);
      expect(paidCold).to.be.gt(paidWarm);
      expect(paidCold).to.be.lt(PAID_POKE_GAS_BOUND);
      if (process.env.HASHPERP_GAS_VERBOSE) {
        console.log(
          `      poke(0) in a market with positions: ${idle} with no reading to take, ` +
            `${paidWarm} taking a paid reading with a balance, ${paidCold} without one`,
        );
      }
    });

    it("keeps the dearest call of the largest window well inside a block", async function () {
      const [, alice, cold] = await ethers.getSigners();
      const perp = await deployPerp({
        readingBlocks: 1n,
        windowReadings: 256n,
        minReadings: 1n,
        noticeBlocks: 256n,
        executionBounty: BOUNTY,
        readingBounty: READING,
      });
      for (let i = 0; i < 260; i++) await perp.poke(0);
      expect((await perp.getMarket()).readings).to.equal(256n);
      await request(perp, alice, true, UNIT);
      expect(await perp.readingPot()).to.equal(512n * READING);
      await mine(254);
      const receipt = await (await perp.connect(cold).poke(0)).wait();
      expect((await perp.getMarket()).readings).to.equal(2n);
      expect(await perp.marginBalance(cold.address)).to.equal(READING);
      if (process.env.HASHPERP_GAS_VERBOSE) console.log(`      255 silent buckets of 256: ${receipt.gasUsed}`);
      expect(receipt.gasUsed).to.be.lt(LARGEST_WINDOW_GAS_BOUND);
    });
  });

  it("keeps accrual's cost independent of the number of positions and of the queue", async function () {
    const { perp, alice, bob, keeper } = await loadFixture(market);
    const before = (await (await perp.connect(keeper).poke(0)).wait()).gasUsed;
    for (let i = 0; i < 30; i++) {
      await open(perp, i % 2 ? alice : bob, i % 2 === 0, UNIT / 100n, { executor: keeper });
    }
    for (let i = 0; i < 30; i++) await request(perp, i % 2 ? alice : bob, i % 2 === 0, UNIT / 100n);
    await perp.setDifficulty((DEFAULT_DIFFICULTY * 100n) / 103n);
    await mine(5);
    const after = (await (await perp.connect(keeper).poke(0)).wait()).gasUsed;
    // The later requests executed some of the earlier ones on their way; most are still queued.
    expect(await perp.queuedRequests()).to.be.gte(20n);
    expect(after).to.be.lt(before + ACCRUAL_GAS_BOUND);
    expect(after).to.be.lt(150_000n);
    await settleQueue(perp, keeper);
  });
});

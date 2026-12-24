const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  params,
  deployPerp,
  paramsOf,
  mulDiv,
  notionalOf,
  initialMargin,
  penaltyOf,
  requestPrice,
  eventsOf,
  sameBlock,
  mineTo,
  open,
  balanceOf,
} = require("./helpers");

// Readings are paid for. A request pays, besides the bounty for its execution, what the readings
// pot is short of a reading bounty for every bucket of its notice and of one window more; the
// caller that takes a bucket's reading is credited one bounty from the pot, or what is left of
// it; and anyone may add to the pot. These tests take each sentence of that rule and hold the
// contract to it, to the wei.

const ETHER = WAD;
const GAS = { gasLimit: 3_000_000n };
const latest = async () => BigInt(await ethers.provider.getBlockNumber());
const min = (...values) => values.reduce((a, b) => (b < a ? b : a));

// Buckets of four blocks, a window of five of them, an index once three have a reading, and a
// notice of five buckets: a request leaves ten readings in the pot, and pays for as many of them
// as were not there.
const SHAPE = { readingBlocks: 4n, windowReadings: 5n, minReadings: 3n, noticeBlocks: 20n };
const BOUNTY = 10n ** 15n;
const READING = 10n ** 13n;
const FEE = 10n * READING;
const PRICE = BOUNTY + FEE;

/** The first block of the bucket `ahead` buckets after the current one. */
async function bucketStart(perp, ahead = 1n) {
  const blocks = await perp.READING_BLOCKS();
  return ((await latest()) / blocks + ahead) * blocks;
}

/** Sends a transaction that is mined in the first block of the next bucket: the first call in it. */
async function first(perp, send, ahead = 1n) {
  const target = await bucketStart(perp, ahead);
  await mineTo(target);
  const receipt = await (await send()).wait();
  expect(BigInt(receipt.blockNumber)).to.equal(target);
  return receipt;
}

/**
 * Mines the first block of the next bucket with no call in it, so that a view shows the bucket
 * unread. The next transaction is mined one block later, still in the bucket, and is its first.
 */
async function look(perp, ahead = 1n) {
  const target = await bucketStart(perp, ahead);
  await mineTo(target + 1n);
  expect(await latest()).to.equal(target);
  return target;
}

const readsOf = (perp, receipt) => eventsOf(perp, receipt, "DifficultyRead");

/**
 * What a request mined in the next block pays besides margin, worked out here from what is
 * stored and not asked of the contract: its execution, and what the pot is short of the
 * readings of a notice and a window once the reading its own call takes has been paid for.
 */
async function priceNext(perp) {
  const p = await paramsOf(perp);
  const bucket = ((await latest()) + 1n) / p.readingBlocks + 1n;
  const pot = await perp.readingPot();
  const reading = (await perp.window()).bucket === bucket ? 0n : min(p.readingBounty, pot);
  const full = requestPrice(p) - p.executionBounty;
  const left = pot - reading;
  return { price: p.executionBounty + (left < full ? full - left : 0n), reading };
}

/** Asks for a position with exactly the margin and what the request costs, and not a wei more. */
async function ask(perp, signer, isLong, size, { margin } = {}) {
  const p = await paramsOf(perp);
  const locked = margin ?? initialMargin(size, await perp.getIndex(), p);
  const { price, reading } = await priceNext(perp);
  const receipt = await (
    await perp.connect(signer).requestOpen(isLong, size, locked, { value: locked + price })
  ).wait();
  const [event] = eventsOf(perp, receipt, "PositionRequested");
  return { id: event.args.id, margin: locked, price, reading, receipt };
}

/** Every wei the contract holds is owed to somebody, the readings pot included. */
async function expectSolvent(perp) {
  const [m, long, short, pot, bounty] = await Promise.all([
    perp.getMarket(),
    perp.longSide(),
    perp.shortSide(),
    perp.readingPot(),
    perp.EXECUTION_BOUNTY(),
  ]);
  expect(await balanceOf(await perp.getAddress())).to.equal(
    m.totalMarginBalance + long.pot + short.pot + m.pendingMargin + m.queuedRequests * bounty + pot,
  );
}

/**
 * A market with an index and an empty pot: deployed in the first block of a bucket, with a call
 * in each of the buckets it takes to have an index. Nothing has been requested, so nobody has
 * been paid. The last call was the first block of its bucket: the blocks left in that bucket
 * are calls that take no reading.
 */
async function market(overrides = {}) {
  const [, alice, bob, keeper, carol, reader] = await ethers.getSigners();
  for (const s of [alice, bob, keeper, carol, reader]) await setBalance(s.address, 10n ** 24n);
  const shape = { ...SHAPE, fundingK: 0n, executionBounty: BOUNTY, readingBounty: READING, ...overrides };
  await mineTo(((await latest()) / shape.readingBlocks + 1n) * shape.readingBlocks);
  const perp = await deployPerp(shape);
  // The constructor took the first reading.
  for (let i = 1n; i < shape.minReadings; i++) await first(perp, () => perp.connect(reader).poke(0));
  expect((await perp.getMarket()).ready).to.equal(true);
  expect(await perp.readingPot()).to.equal(0n);
  expect(await perp.marginBalance(reader.address)).to.equal(0n);
  return { perp, alice, bob, keeper, carol, reader, p: await paramsOf(perp) };
}

/**
 * That market with a long of one unit with margin to spare and a short of one unit at the
 * initial requirement, both active. The first request filled the pot with ten readings, the
 * second found it full and paid for its execution alone, and `reader` has been paid for the six
 * readings it took until both were active: the pot holds four.
 */
async function pair() {
  const f = await market();
  const { perp, alice, bob, reader } = f;
  const n0 = notionalOf(UNIT, await perp.getIndex());
  const long = await ask(perp, alice, true, UNIT, { margin: 5n * n0 });
  expect(long.price).to.equal(PRICE);
  const short = await ask(perp, bob, false, UNIT);
  expect(short.price).to.equal(BOUNTY);
  expect(await perp.readingPot()).to.equal(FEE);
  expect(await perp.marginBalance(alice.address)).to.equal(0n);
  expect(await perp.marginBalance(bob.address)).to.equal(0n);
  let reads = 0n;
  while ((await perp.queuedRequests()) > 0n) {
    await first(perp, () => perp.connect(reader).poke(10));
    reads++;
  }
  expect(reads).to.equal(6n);
  expect(await perp.readingPot()).to.equal(FEE - reads * READING);
  expect(await perp.marginBalance(reader.address)).to.equal(reads * READING + 2n * BOUNTY);
  expect((await perp.getMarket()).longOpenInterest).to.equal(UNIT);
  expect((await perp.getMarket()).shortOpenInterest).to.equal(UNIT);
  return { ...f, long, short, n0 };
}

describe("HashPerp: readings are paid for", function () {
  describe("the price of a request", function () {
    it("is at most the execution bounty and a reading bounty for each bucket of the notice and of one window", async function () {
      const cases = [
        // A notice of five buckets and a window of five.
        [{ ...SHAPE }, 10n],
        // Twenty-three blocks are five whole buckets of four: the part bucket is not paid for.
        [{ ...SHAPE, noticeBlocks: 23n }, 10n],
        [{ readingBlocks: 2n, windowReadings: 3n, minReadings: 2n, noticeBlocks: 7n }, 6n],
        // One block, one reading: the notice's five blocks and one more.
        [{}, 6n],
        // The deployment's shape for ETC.
        [{ readingBlocks: 200n, windowReadings: 32n, minReadings: 24n, noticeBlocks: 13_200n }, 98n],
      ];
      for (const [shape, readings] of cases) {
        const perp = await deployPerp({ ...shape, executionBounty: BOUNTY, readingBounty: READING });
        const p = await paramsOf(perp);
        expect(await perp.READING_BOUNTY()).to.equal(READING);
        expect(await perp.REQUEST_PRICE()).to.equal(BOUNTY + readings * READING);
        expect(await perp.REQUEST_PRICE()).to.equal(requestPrice(p));
        expect(p.readingBounty).to.equal(READING);
        expect(p).to.deep.equal(params({ ...shape, executionBounty: BOUNTY, readingBounty: READING }));
      }
    });

    it("is the execution bounty alone where readings are not paid for", async function () {
      const perp = await deployPerp({ ...SHAPE, executionBounty: BOUNTY, readingBounty: 0n });
      expect(await perp.READING_BOUNTY()).to.equal(0n);
      expect(await perp.REQUEST_PRICE()).to.equal(BOUNTY);
    });

    it("refuses a reading bounty above one coin and accepts one coin", async function () {
      const Factory = await ethers.getContractFactory("HashPerpHarness");
      await expect(Factory.deploy(params({ readingBounty: ETHER + 1n }))).to.be.revertedWithCustomError(
        Factory,
        "InvalidParams",
      );
      const perp = await deployPerp({ ...SHAPE, readingBounty: ETHER, executionBounty: ETHER });
      expect(await perp.REQUEST_PRICE()).to.equal(11n * ETHER);
    });

    it("is all of that from an empty pot, taken from the balance of whoever asks for a position", async function () {
      const { perp, alice, bob, p } = await market();
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      // The bucket has its reading, so nothing but the request moves the balance. One wei short
      // of the margin and the price is not enough.
      await perp.connect(alice).deposit({ value: margin + PRICE - 1n });
      await expect(perp.connect(alice).requestOpen(true, UNIT, margin))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(margin + PRICE - 1n, margin + PRICE);
      const receipt = await (await perp.connect(alice).requestOpen(true, UNIT, margin, { value: 1n })).wait();
      expect(readsOf(perp, receipt)).to.have.length(0);
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await perp.readingPot()).to.equal((await perp.REQUEST_PRICE()) - (await perp.EXECUTION_BOUNTY()));
      const m = await perp.getMarket();
      expect(m.pendingMargin).to.equal(margin);
      expect(m.queuedRequests).to.equal(1n);
      expect(m.readingPot).to.equal(FEE);
      // Margin, the bounty of the request that is waiting, and the pot: nothing else is held.
      expect(await balanceOf(await perp.getAddress())).to.equal(margin + BOUNTY + FEE);
      await expectSolvent(perp);

      // The pot holds what a request has to leave in it. The next request is the first call in
      // the next bucket: it is paid for the reading and pays for the one reading the pot is then
      // short of. In all it pays for its execution and nothing else, and one wei short of that
      // is not enough.
      const [short, enough] = await sameBlock(
        [
          () => perp.connect(bob).requestOpen(false, UNIT, margin, { value: margin + BOUNTY - 1n, ...GAS }),
          () => perp.connect(bob).requestOpen(false, UNIT, margin, { value: margin + BOUNTY, ...GAS }),
        ],
        { mayRevert: true },
      );
      expect([short.status, enough.status]).to.deep.equal([0, 1]);
      expect(BigInt(enough.blockNumber) % SHAPE.readingBlocks).to.equal(0n);
      expect(readsOf(perp, enough)[0].args.paid).to.equal(READING);
      expect(await perp.marginBalance(bob.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await balanceOf(await perp.getAddress())).to.equal(2n * (margin + BOUNTY) + FEE);
      await expectSolvent(perp);
    });

    it("is the execution bounty alone for the second request in a block, which finds the pot full", async function () {
      const { perp, alice, bob, p } = await market();
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await perp.connect(alice).deposit({ value: margin + PRICE });
      await perp.connect(bob).deposit({ value: margin + PRICE });
      const [one, two] = await sameBlock([
        () => perp.connect(alice).requestOpen(true, UNIT, margin, GAS),
        () => perp.connect(bob).requestOpen(false, UNIT, margin, GAS),
      ]);
      expect([one.status, two.status]).to.deep.equal([1, 1]);
      expect(readsOf(perp, one)).to.have.length(0);
      // The first filled the pot. The second kept what it had set aside for readings.
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.marginBalance(bob.address)).to.equal(FEE);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await perp.queuedRequests()).to.equal(2n);
      await expectSolvent(perp);
    });

    it("is the execution bounty and what the pot is short of, taken from the balance of whoever asks to close", async function () {
      const { perp, alice, bob, long, short } = await loadFixture(pair);
      // The last call was the first in its bucket. These are in the same bucket.
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      // Four readings are left of the ten: the request pays for the six that are not there.
      const pot = await perp.readingPot();
      expect(pot).to.equal(4n * READING);
      const price = BOUNTY + FEE - pot;
      await perp.connect(alice).deposit({ value: price - 1n });
      await expect(perp.connect(alice).requestClose(long.id))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(price - 1n, price);
      const receipt = await (await perp.connect(alice).requestClose(long.id, { value: 1n })).wait();
      expect(readsOf(perp, receipt)).to.have.length(0);
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await perp.queuedRequests()).to.equal(1n);
      await expectSolvent(perp);

      // And the next to ask, for its execution alone. It is the first call in the next bucket:
      // the bounty it is paid for the reading is the one reading the pot is then short of.
      const next = await (await perp.connect(bob).requestClose(short.id, { value: BOUNTY })).wait();
      expect(BigInt(next.blockNumber) % SHAPE.readingBlocks).to.equal(0n);
      expect(readsOf(perp, next)[0].args.paid).to.equal(READING);
      expect(await perp.marginBalance(bob.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      await expectSolvent(perp);
    });
  });

  describe("the first call in a bucket", function () {
    /**
     * What a call that takes the reading must leave: one bounty moved from the pot to the
     * caller, and then `fee` put in by the call's own request, if it made one.
     */
    async function expectPaid(perp, receipt, caller, pot, fee = 0n) {
      const reads = readsOf(perp, receipt);
      expect(reads).to.have.length(1);
      expect(reads[0].args.reader).to.equal(caller.address);
      expect(reads[0].args.paid).to.equal(READING);
      expect(reads[0].args.bucket).to.equal(BigInt(receipt.blockNumber) / SHAPE.readingBlocks + 1n);
      expect(await perp.readingPot()).to.equal(pot - READING + fee);
      await expectSolvent(perp);
    }

    it("is credited the bounty when it is a poke, and the second call in the bucket is not", async function () {
      const { perp, keeper, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      const receipt = await first(perp, () => perp.connect(keeper).poke(0));
      await expectPaid(perp, receipt, keeper, pot);
      expect(await perp.marginBalance(keeper.address)).to.equal(READING);

      // The bucket has its reading. Nobody else is paid in it, whatever they call.
      for (const send of [
        () => perp.connect(carol).poke(0),
        () => perp.connect(carol).deposit({ value: 7n }),
        () => perp.connect(keeper).poke(5),
      ]) {
        const again = await (await send()).wait();
        expect(BigInt(again.blockNumber) / SHAPE.readingBlocks).to.equal(
          BigInt(receipt.blockNumber) / SHAPE.readingBlocks,
        );
        expect(readsOf(perp, again)).to.have.length(0);
      }
      expect(await perp.marginBalance(carol.address)).to.equal(7n);
      expect(await perp.marginBalance(keeper.address)).to.equal(READING);
      expect(await perp.readingPot()).to.equal(pot - READING);
    });

    it("is the only one paid when two calls are in the bucket's first block", async function () {
      const { perp, keeper, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      await mineTo(await bucketStart(perp));
      const [one, two] = await sameBlock([
        () => perp.connect(keeper).poke(0, GAS),
        () => perp.connect(carol).poke(0, GAS),
      ]);
      await expectPaid(perp, one, keeper, pot);
      expect(readsOf(perp, two)).to.have.length(0);
      expect(await perp.marginBalance(keeper.address)).to.equal(READING);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
    });

    it("is credited the bounty when it is a deposit", async function () {
      const { perp, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      const receipt = await first(perp, () => perp.connect(carol).deposit({ value: 7n }));
      await expectPaid(perp, receipt, carol, pot);
      expect(await perp.marginBalance(carol.address)).to.equal(7n + READING);
    });

    it("is credited the bounty before a withdrawal takes from the balance", async function () {
      const { perp, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      // Nothing in the balance: the bounty the call is paid is what it withdraws.
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      const receipt = await first(perp, () => perp.connect(carol).withdraw(READING));
      await expectPaid(perp, receipt, carol, pot);
      const [withdrawn] = eventsOf(perp, receipt, "Withdrawn");
      expect(withdrawn.args.account).to.equal(carol.address);
      expect(withdrawn.args.amount).to.equal(READING);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      // And not a wei more in a bucket that has its reading.
      await expect(perp.connect(carol).withdraw(1n))
        .to.be.revertedWithCustomError(perp, "InsufficientBalance")
        .withArgs(0n, 1n);
    });

    it("is credited the bounty when it adds or removes margin", async function () {
      const { perp, alice, long } = await loadFixture(pair);
      let pot = await perp.readingPot();
      let balance = await perp.marginBalance(alice.address);
      let receipt = await first(perp, () => perp.connect(alice).addMargin(long.id, 5n, { value: 5n }));
      await expectPaid(perp, receipt, alice, pot);
      expect(await perp.marginBalance(alice.address)).to.equal(balance + READING);

      pot = await perp.readingPot();
      balance = await perp.marginBalance(alice.address);
      receipt = await first(perp, () => perp.connect(alice).removeMargin(long.id, 3n));
      await expectPaid(perp, receipt, alice, pot);
      expect(await perp.marginBalance(alice.address)).to.equal(balance + 3n + READING);
    });

    it("is credited the bounty when it asks for a position or to close one, out of the pot as it stood", async function () {
      const { perp, alice, carol, long, p } = await loadFixture(pair);
      let pot = await perp.readingPot();
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      // Four readings in the pot. One goes out for the reading, and the request then pays for
      // the seven the pot is short of: the one it was just paid for among them.
      expect(pot).to.equal(4n * READING);
      const fee = FEE - (pot - READING);
      const receipt = await first(perp, () =>
        perp.connect(carol).requestOpen(true, UNIT, margin, { value: margin + BOUNTY + fee }),
      );
      await expectPaid(perp, receipt, carol, pot, fee);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await perp.marginBalance(carol.address)).to.equal(READING);

      // From a full pot the request that takes the reading pays back the bounty it was paid:
      // one wei short of that is not enough.
      pot = await perp.readingPot();
      const balance = await perp.marginBalance(alice.address);
      expect(balance).to.equal(0n);
      const target = await bucketStart(perp);
      await mineTo(target);
      const [short, enough] = await sameBlock(
        [
          () => perp.connect(alice).requestClose(long.id, { value: BOUNTY - 1n, ...GAS }),
          () => perp.connect(alice).requestClose(long.id, { value: BOUNTY, ...GAS }),
        ],
        { mayRevert: true },
      );
      expect(BigInt(enough.blockNumber)).to.equal(target);
      expect([short.status, enough.status]).to.deep.equal([0, 1]);
      await expectPaid(perp, enough, alice, pot, READING);
      expect(await perp.readingPot()).to.equal(FEE);
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
    });

    it("is paid nothing for the reading its own request takes when the pot was empty before it", async function () {
      const { perp, alice, p } = await market();
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      const receipt = await first(perp, () =>
        perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + PRICE }),
      );
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(alice.address);
      expect(read.args.paid).to.equal(0n);
      // The reading came first and found nothing; the request then put its ten bounties in.
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      await expectSolvent(perp);
    });

    it("is credited the bounty besides its penalty when it gives notice for a position", async function () {
      const { perp, bob, carol, keeper, reader, short, p } = await loadFixture(pair);
      // Six readings more in the pot, which is then full. The call is in a bucket that has its
      // reading.
      await perp.connect(carol).fundReadings({ value: FEE - (await perp.readingPot()) });
      expect(await perp.readingPot()).to.equal(FEE);
      // Difficulty falls by a third and stays there until the whole window has read it: the
      // index is half as high again, and the short at the initial requirement is below
      // maintenance and far above its close-out margin.
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 2n) / 3n);
      for (let i = 0n; i < SHAPE.windowReadings; i++) await first(perp, () => perp.connect(reader).poke(0));
      await look(perp);
      const view = await perp.previewPosition(short.id);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(false);
      const line = mulDiv(view.notional, p.closeoutMarginRatio, WAD);
      const penalty = mulDiv(view.notional, p.liquidationPenaltyRatio, WAD);
      const bounty = min(penalty, view.closeValue - PRICE, BigInt(view.equity) - PRICE - line);
      expect(bounty).to.equal(penalty);

      // The window's five readings have been paid for: five are left.
      const pot = await perp.readingPot();
      expect(pot).to.equal(5n * READING);
      const owner = await perp.marginBalance(bob.address);
      const receipt = await (await perp.connect(keeper).liquidate(short.id)).wait();
      // The liquidator is paid for the reading, and the position's request then pays for the
      // six readings the pot is short of.
      const fee = FEE - (pot - READING);
      expect(fee).to.equal(6n * READING);
      await expectPaid(perp, receipt, keeper, pot, fee);
      expect(await perp.readingPot()).to.equal(FEE);
      const [notice] = eventsOf(perp, receipt, "LiquidationNotice");
      expect(notice.args.bounty).to.equal(penalty);
      expect(await perp.marginBalance(keeper.address)).to.equal(penalty + READING);
      expect(await perp.marginBalance(bob.address)).to.equal(owner);
      // The position paid the penalty and what its request cost, which is less than the most a
      // request can cost.
      expect(await perp.previewEquity(short.id)).to.equal(view.equity - penalty - BOUNTY - fee);
      expect(BOUNTY + fee).to.be.lt(PRICE);
      expect(await perp.queuedRequests()).to.equal(1n);
    });
  });

  describe("a call that reverts", function () {
    it("is not paid and leaves the reading to the next caller, without an index", async function () {
      const { perp, keeper, carol, reader, short, p } = await loadFixture(pair);
      // More than a window with no call: one reading is not an index.
      await mine(Number(SHAPE.readingBlocks * (SHAPE.windowReadings + 1n)));
      const pot = await perp.readingPot();
      const paidSoFar = await perp.marginBalance(reader.address);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await mineTo(await bucketStart(perp));
      const [asked, liquidated, poked] = await sameBlock(
        [
          () => perp.connect(carol).requestOpen(true, UNIT, margin, { value: margin + PRICE, ...GAS }),
          () => perp.connect(keeper).liquidate(short.id, GAS),
          () => perp.connect(reader).poke(5, GAS),
        ],
        { mayRevert: true },
      );
      expect([asked.status, liquidated.status, poked.status]).to.deep.equal([0, 0, 1]);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      expect(await perp.marginBalance(keeper.address)).to.equal(0n);
      // The third call in the block is the first that succeeded, and is paid for the reading.
      const [read] = readsOf(perp, poked);
      expect(read.args.reader).to.equal(reader.address);
      expect(read.args.paid).to.equal(READING);
      expect(read.args.readings).to.equal(1n);
      expect(await perp.marginBalance(reader.address)).to.equal(paidSoFar + READING);
      expect(await perp.readingPot()).to.equal(pot - READING);
      expect((await perp.getMarket()).ready).to.equal(false);
      await expectSolvent(perp);
    });

    it("is not paid with an index either", async function () {
      const { perp, keeper, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      await mineTo(await bucketStart(perp));
      const [unknown, healthy, poked] = await sameBlock(
        [
          () => perp.connect(carol).addMargin(999n, 1n, { value: 1n, ...GAS }),
          () => perp.connect(keeper).liquidate(1n, GAS),
          () => perp.connect(carol).poke(0, GAS),
        ],
        { mayRevert: true },
      );
      expect([unknown.status, healthy.status, poked.status]).to.deep.equal([0, 0, 1]);
      await expect(perp.connect(carol).addMargin.staticCall(999n, 1n, { value: 1n }))
        .to.be.revertedWithCustomError(perp, "UnknownPosition")
        .withArgs(999n);
      expect(readsOf(perp, poked)[0].args.reader).to.equal(carol.address);
      expect(await perp.marginBalance(carol.address)).to.equal(READING);
      expect(await perp.marginBalance(keeper.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(pot - READING);
    });
  });

  describe("the pot", function () {
    it("pays nothing when it is empty, and the reading is taken and the index kept all the same", async function () {
      const { perp, reader } = await market();
      const before = await perp.window();
      const receipt = await first(perp, () => perp.connect(reader).poke(0));
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(reader.address);
      expect(read.args.paid).to.equal(0n);
      expect(read.args.readings).to.equal(before.count + 1n);
      expect(eventsOf(perp, receipt, "Accrued")).to.have.length(1);
      expect(await perp.lastAccrualBlock()).to.equal(BigInt(receipt.blockNumber));
      expect(await perp.marginBalance(reader.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(0n);
      expect((await perp.getMarket()).ready).to.equal(true);
    });

    it("pays for no reading where the block has no difficulty, and keeps what it holds", async function () {
      const { perp, keeper, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      await mineTo(await bucketStart(perp));
      const [, poked] = await sameBlock([
        () => perp.setRawDifficulty(0n, GAS),
        () => perp.connect(keeper).poke(0, GAS),
      ]);
      expect(readsOf(perp, poked)).to.have.length(0);
      expect(await perp.marginBalance(keeper.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(pot);
      // The bucket is used up: difficulty comes back within it and nobody is paid for reading it.
      await perp.setRawDifficulty(DEFAULT_DIFFICULTY);
      const later = await (await perp.connect(carol).poke(0)).wait();
      expect(BigInt(later.blockNumber) / SHAPE.readingBlocks).to.equal(BigInt(poked.blockNumber) / SHAPE.readingBlocks);
      expect(readsOf(perp, later)).to.have.length(0);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(pot);
      // The next bucket is read and paid for like any other.
      const next = await first(perp, () => perp.connect(carol).poke(0));
      expect(readsOf(perp, next)[0].args.paid).to.equal(READING);
      expect(await perp.readingPot()).to.equal(pot - READING);
    });

    it("pays for readings while there is no index, and paying moves nothing else", async function () {
      const { perp, reader } = await loadFixture(pair);
      await mine(Number(SHAPE.readingBlocks * (SHAPE.windowReadings + 1n)));
      const pot = await perp.readingPot();
      const balance = await perp.marginBalance(reader.address);
      const stored = async () =>
        JSON.stringify(
          [
            await perp.lastIndex(),
            await perp.lastInverse(),
            await perp.lastAccrualBlock(),
            await perp.longSide(),
            await perp.shortSide(),
            await perp.pendingMargin(),
            await perp.nextRequest(),
          ],
          (_, v) => (typeof v === "bigint" ? v.toString() : v),
        );
      const before = await stored();

      // Two buckets read: two readings are not the three an index needs. Both are paid for.
      for (let i = 1n; i <= 2n; i++) {
        const receipt = await first(perp, () => perp.connect(reader).poke(5));
        const [read] = readsOf(perp, receipt);
        expect(read.args.readings).to.equal(i);
        expect(read.args.paid).to.equal(READING);
        expect(eventsOf(perp, receipt, "Accrued")).to.have.length(0);
        expect((await perp.getMarket()).ready).to.equal(false);
        expect(await perp.marginBalance(reader.address)).to.equal(balance + i * READING);
        expect(await perp.readingPot()).to.equal(pot - i * READING);
        expect(await stored()).to.equal(before);
        await expectSolvent(perp);
      }
      // The third brings the index back, and is paid like the others.
      const receipt = await first(perp, () => perp.connect(reader).poke(5));
      expect(readsOf(perp, receipt)[0].args.paid).to.equal(READING);
      expect(eventsOf(perp, receipt, "Accrued")).to.have.length(1);
      expect((await perp.getMarket()).ready).to.equal(true);
    });

    it("is reported by the market view, with what a call in this block would be paid", async function () {
      const { perp, keeper } = await loadFixture(pair);
      const pot = await perp.readingPot();
      // The first block of a bucket, with no call in it yet.
      await look(perp);
      let m = await perp.getMarket();
      expect(m.readingPot).to.equal(pot);
      expect(m.readingDue).to.equal(READING);
      await perp.connect(keeper).poke(0);
      m = await perp.getMarket();
      expect(m.readingPot).to.equal(pot - READING);
      expect(m.readingDue).to.equal(0n);
      // Not in a later block of the bucket either.
      await mine(1);
      expect((await perp.getMarket()).readingDue).to.equal(0n);

      // A block with no difficulty has no reading to pay for; when difficulty is back in the
      // same bucket, and nobody has called, it has.
      const target = await bucketStart(perp);
      await mineTo(target);
      await perp.setRawDifficulty(0n);
      m = await perp.getMarket();
      expect(m.blockNumber).to.equal(target);
      expect(m.difficulty).to.equal(0n);
      expect(m.readingDue).to.equal(0n);
      expect(m.readingPot).to.equal(pot - READING);
      await perp.setRawDifficulty(DEFAULT_DIFFICULTY);
      expect((await perp.getMarket()).readingDue).to.equal(READING);
    });

    it("reports nothing due from an empty pot, though the call would take the reading", async function () {
      const { perp } = await market();
      const stored = (await perp.window()).count;
      await look(perp);
      const m = await perp.getMarket();
      expect(m.readings).to.equal(stored + 1n);
      expect(m.readingPot).to.equal(0n);
      expect(m.readingDue).to.equal(0n);
    });
  });

  describe("what a request's readings cover", function () {
    // From an empty pot one request is made, in the first or the last block of a bucket, and
    // another account then calls once in every bucket. Every reading up to the block the
    // request falls due in must be paid in full, and the pot must pay for as many readings as
    // the request bought and no more.
    const shapes = {
      "a notice of whole buckets": { ...SHAPE },
      "a notice that ends part way through a bucket": { ...SHAPE, noticeBlocks: 23n },
      "one reading and a notice of a bucket and three blocks": {
        readingBlocks: 4n,
        windowReadings: 1n,
        minReadings: 1n,
        noticeBlocks: 7n,
      },
      // The tightest there is: asked in the last block of a bucket, two buckets begin inside the
      // notice and two readings are all the request leaves.
      "one reading and a notice of a bucket and two blocks": {
        readingBlocks: 4n,
        windowReadings: 1n,
        minReadings: 1n,
        noticeBlocks: 6n,
      },
    };
    for (const [name, shape] of Object.entries(shapes)) {
      for (const offset of [0n, shape.readingBlocks - 1n]) {
        const where = offset === 0n ? "first" : "last";
        it(`pays in full for every bucket of the notice: ${name}, asked in the ${where} block of a bucket`, async function () {
          const { perp, alice, reader, p } = await market(shape);
          const blocks = p.readingBlocks;
          const bought = p.noticeBlocks / blocks + p.windowReadings;
          const margin = initialMargin(UNIT, await perp.getIndex(), p);
          const price = requestPrice(p);
          expect(price).to.equal(BOUNTY + bought * READING);

          // In a bucket's first block the request is itself the first call, and is paid nothing
          // from the empty pot. In its last block the bucket already has its reading.
          const target = await bucketStart(perp);
          if (offset === 0n) {
            await mineTo(target);
          } else {
            await mineTo(target);
            await perp.connect(reader).poke(0);
            await mineTo(target + offset);
          }
          const asked = await (
            await perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + price })
          ).wait();
          const at = BigInt(asked.blockNumber);
          expect(at).to.equal(target + offset);
          expect(await perp.readingPot()).to.equal(bought * READING);
          expect(await perp.marginBalance(reader.address)).to.equal(0n);
          const due = (await perp.getPosition(1n)).activeFromBlock;
          expect(due).to.equal(at + p.noticeBlocks);

          // One call in each bucket that follows, as early as it can be made. poke(0) executes
          // nothing, so the request stays where it is.
          let paid = 0n;
          const inside = due / blocks - at / blocks;
          expect(inside).to.be.lte(bought);
          for (let i = 1n; i <= bought + 2n; i++) {
            const receipt = await first(perp, () => perp.connect(reader).poke(0));
            const [read] = readsOf(perp, receipt);
            const block = BigInt(receipt.blockNumber);
            if (i <= inside) expect(block, "a bucket of the notice").to.be.lte(due);
            if (i === inside + 1n) expect(block, "the first bucket after the notice").to.be.gt(due);
            // As many readings as the request bought, each in full; after that nothing.
            expect(read.args.paid, `reading ${i} of ${bought} bought`).to.equal(i <= bought ? READING : 0n);
            paid += read.args.paid;
            expect(await perp.readingPot()).to.equal(bought * READING - paid);
            expect((await perp.readingPot()) % READING).to.equal(0n);
          }
          expect(paid).to.equal(bought * READING);
          expect(await perp.readingPot()).to.equal(0n);
          expect(await perp.marginBalance(reader.address)).to.equal(bought * READING);
          expect((await perp.getMarket()).ready).to.equal(true);
          await expectSolvent(perp);
        });
      }
    }
  });

  describe("what a request leaves in a pot that was not empty", function () {
    const TIGHT = { readingBlocks: 4n, windowReadings: 1n, minReadings: 1n, noticeBlocks: 6n };

    it("is the same readings, every one of its notice paid in full, for the difference alone", async function () {
      const { perp, alice, carol, reader, p } = await market(TIGHT);
      const full = requestPrice(p) - BOUNTY;
      expect(full).to.equal(2n * READING);
      // A reading and three wei are in the pot when the request is made, in the last block of a
      // bucket that has its reading.
      const held = READING + 3n;
      const target = await bucketStart(perp);
      await mineTo(target);
      await perp.connect(reader).poke(0);
      await perp.connect(carol).fundReadings({ value: held });
      await mineTo(target + 3n);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      const price = BOUNTY + full - held;
      const asked = await (await perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + price })).wait();
      const at = BigInt(asked.blockNumber);
      expect(at).to.equal(target + 3n);
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(full);
      const due = (await perp.getPosition(1n)).activeFromBlock;
      // Two buckets begin before the request falls due, the second with the block before it.
      expect(due / 4n - at / 4n).to.equal(2n);
      for (let i = 1n; i <= 3n; i++) {
        const receipt = await first(perp, () => perp.connect(reader).poke(0));
        if (i <= 2n) expect(BigInt(receipt.blockNumber)).to.be.lte(due);
        else expect(BigInt(receipt.blockNumber)).to.be.gt(due);
        expect(readsOf(perp, receipt)[0].args.paid).to.equal(i <= 2n ? READING : 0n);
      }
      expect(await perp.readingPot()).to.equal(0n);
      expect(await perp.marginBalance(reader.address)).to.equal(2n * READING);
      await expectSolvent(perp);
    });
  });

  describe("adding to the pot", function () {
    it("refuses nothing sent, and puts what is sent in the pot and nowhere else", async function () {
      const { perp, carol } = await market();
      await expect(perp.connect(carol).fundReadings()).to.be.revertedWithCustomError(perp, "ZeroAmount");
      const address = await perp.getAddress();
      const held = await balanceOf(address);
      const owed = (await perp.getMarket()).totalMarginBalance;
      // In a bucket that has its reading: nothing moves but the pot.
      const receipt = await (await perp.connect(carol).fundReadings({ value: 12_345n })).wait();
      expect(readsOf(perp, receipt)).to.have.length(0);
      const [funded] = eventsOf(perp, receipt, "ReadingsFunded");
      expect(funded.args.from).to.equal(carol.address);
      expect(funded.args.amount).to.equal(12_345n);
      expect(await perp.readingPot()).to.equal(12_345n);
      expect((await perp.getMarket()).readingPot).to.equal(12_345n);
      expect(await balanceOf(address)).to.equal(held + 12_345n);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      expect((await perp.getMarket()).totalMarginBalance).to.equal(owed);
      await expectSolvent(perp);
      // And again, on top.
      await expect(perp.connect(carol).fundReadings({ value: 5n }))
        .to.emit(perp, "ReadingsFunded")
        .withArgs(carol.address, 5n);
      expect(await perp.readingPot()).to.equal(12_350n);
      await expectSolvent(perp);
    });

    it("takes the bucket's reading like any other call, and is paid for it out of the pot as it stood", async function () {
      const { perp, carol } = await loadFixture(pair);
      const pot = await perp.readingPot();
      expect(pot).to.equal(4n * READING);
      const value = 3n * READING + 5n;
      const receipt = await first(perp, () => perp.connect(carol).fundReadings({ value }));
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(carol.address);
      expect(read.args.paid).to.equal(READING);
      expect(await perp.marginBalance(carol.address)).to.equal(READING);
      expect(await perp.readingPot()).to.equal(pot - READING + value);
      await expectSolvent(perp);
    });

    it("is not paid for its reading out of what it sends to an empty pot", async function () {
      const { perp, carol } = await market();
      const receipt = await first(perp, () => perp.connect(carol).fundReadings({ value: 5n * READING }));
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(carol.address);
      expect(read.args.paid).to.equal(0n);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(5n * READING);
      await expectSolvent(perp);
    });

    it("lets the pot end on part of a bounty, which the next reading is paid and the one after is not", async function () {
      const { perp, carol, keeper, reader } = await market();
      const part = READING / 2n + 3n;
      await perp.connect(carol).fundReadings({ value: READING + part });
      // A whole bounty for the first reading.
      let receipt = await first(perp, () => perp.connect(reader).poke(0));
      expect(readsOf(perp, receipt)[0].args.paid).to.equal(READING);
      expect(await perp.readingPot()).to.equal(part);
      // What is left for the second: the view says so before the call.
      await look(perp);
      const m = await perp.getMarket();
      expect(m.readingPot).to.equal(part);
      expect(m.readingDue).to.equal(part);
      receipt = await (await perp.connect(keeper).poke(0)).wait();
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(keeper.address);
      expect(read.args.paid).to.equal(part);
      expect(await perp.marginBalance(keeper.address)).to.equal(part);
      expect(await perp.readingPot()).to.equal(0n);
      await expectSolvent(perp);
      // Nothing for the third, and the reading is taken all the same.
      receipt = await first(perp, () => perp.connect(keeper).poke(0));
      expect(readsOf(perp, receipt)[0].args.paid).to.equal(0n);
      expect(await perp.marginBalance(keeper.address)).to.equal(part);
      expect((await perp.getMarket()).ready).to.equal(true);
    });

    it("credits the contract that made the call, not the account that sent the transaction", async function () {
      const { perp, keeper } = await loadFixture(pair);
      const actor = await (await ethers.getContractFactory("ReentrantDepositor")).deploy(await perp.getAddress());
      const address = await actor.getAddress();
      const pot = await perp.readingPot();
      const receipt = await first(perp, () => actor.connect(keeper).deposit({ value: 7n }));
      const [read] = readsOf(perp, receipt);
      expect(read.args.reader).to.equal(address);
      expect(read.args.paid).to.equal(READING);
      expect(await perp.marginBalance(address)).to.equal(7n + READING);
      expect(await perp.marginBalance(keeper.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(pot - READING);
      await expectSolvent(perp);
    });
  });

  describe("a market whose index has lapsed", function () {
    // The deployment's shape for ETC: buckets of 200 blocks, 32 of them in the window, an index
    // once 24 have a reading, and a notice of 66 buckets. A request leaves 98 readings in the pot.
    const ETC = { readingBlocks: 200n, windowReadings: 32n, minReadings: 24n, noticeBlocks: 13_200n };

    it("cannot be asked for a position, can be paid for by whoever wants the index back, and the first request then fills the pot", async function () {
      this.timeout(300_000);
      const { perp, carol, reader, p } = await market(ETC);
      const full = requestPrice(p) - BOUNTY;
      expect(full).to.equal(98n * READING);
      // Nothing was ever requested, so no reading was ever paid for. Then nobody calls for more
      // than a window.
      await mine(Number(p.readingBlocks * (p.windowReadings + 1n)));
      expect((await perp.getMarket()).ready).to.equal(false);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      // A newcomer cannot pay for readings by asking for a position: there is no index to ask at.
      await expect(
        perp.connect(carol).requestOpen(true, UNIT, margin, { value: margin + BOUNTY + full }),
      ).to.be.revertedWithCustomError(perp, "IndexNotReady");
      expect(await perp.readingPot()).to.equal(0n);
      expect(await perp.marginBalance(carol.address)).to.equal(0n);

      // It can pay for them outright: thirty readings. Its call is the first in its bucket and
      // takes the first of the 24 an index needs, for nothing, since the pot was empty.
      const funded = await first(perp, () => perp.connect(carol).fundReadings({ value: 30n * READING }));
      let [read] = readsOf(perp, funded);
      expect(read.args.reader).to.equal(carol.address);
      expect(read.args.paid).to.equal(0n);
      expect(read.args.readings).to.equal(1n);
      // Each of the 23 that follow is a bounty for whoever makes the call.
      for (let i = 2n; i <= 24n; i++) {
        const receipt = await first(perp, () => perp.connect(reader).poke(0));
        [read] = readsOf(perp, receipt);
        expect(read.args.reader).to.equal(reader.address);
        expect(read.args.paid, `reading ${i}`).to.equal(READING);
        expect(read.args.readings).to.equal(i);
        expect((await perp.getMarket()).ready, `an index after ${i} readings`).to.equal(i === 24n);
      }
      expect(await perp.marginBalance(reader.address)).to.equal(23n * READING);
      expect(await perp.readingPot()).to.equal(7n * READING);
      await expectSolvent(perp);

      // The index is back. The request is the first call in the next bucket: it is paid for
      // the reading, and pays for the 92 readings the pot is then short of.
      const asked = await first(perp, () =>
        perp.connect(carol).requestOpen(true, UNIT, margin, { value: margin + BOUNTY + 92n * READING }),
      );
      expect(readsOf(perp, asked)[0].args.paid).to.equal(READING);
      expect(await perp.marginBalance(carol.address)).to.equal(READING);
      expect(await perp.readingPot()).to.equal(full);
      expect(await perp.queuedRequests()).to.equal(1n);
      await expectSolvent(perp);
    });

    it("pays no more into the pot than readers are paid, however many ask: ten requests in four days", async function () {
      this.timeout(300_000);
      const eb = 2n * 10n ** 15n;
      const rb = 3n * 10n ** 14n;
      const { perp, alice, reader, p } = await market({ ...ETC, executionBounty: eb, readingBounty: rb });
      const full = requestPrice(p) - eb;
      expect(full).to.equal(98n * rb);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await perp.connect(alice).deposit({ value: 10n * (margin + eb + full) });

      // One call in every bucket for 136 buckets, four and a quarter days, and a request in
      // every fourteenth, after the bucket's reading has been taken.
      let fees = 0n;
      let paid = 0n;
      const prices = [];
      for (let bucket = 0; bucket < 136; bucket++) {
        const receipt = await first(perp, () => perp.connect(reader).poke(10));
        paid += readsOf(perp, receipt)[0].args.paid;
        if (bucket % 14 === 0 && prices.length < 10) {
          const before = await perp.marginBalance(alice.address);
          const pot = await perp.readingPot();
          await perp.connect(alice).requestOpen(prices.length % 2 === 0, UNIT, margin);
          const price = before - (await perp.marginBalance(alice.address)) - margin;
          expect(price).to.equal(eb + full - pot);
          prices.push(price);
          fees += price - eb;
          expect(await perp.readingPot()).to.equal(full);
        }
        // Never more than one request leaves in it.
        expect(await perp.readingPot()).to.be.lte(full);
      }
      // The first request paid for all 98 readings. Each one after paid for the fourteen taken
      // since the one before it.
      expect(prices).to.deep.equal([eb + full, ...Array(9).fill(eb + 14n * rb)]);
      // Every reading but the first, which found the pot empty, was paid in full.
      expect(paid).to.equal(135n * rb);
      const left = await perp.readingPot();
      expect(left).to.equal(full - 9n * rb);
      // What the requests paid for readings is what readers were paid and what the pot holds.
      expect(fees).to.equal(paid + left);
      await expectSolvent(perp);
      if (process.env.HASHPERP_READINGS_VERBOSE) {
        console.log(
          `      ten requests paid for ${fees / rb} readings; readers were paid for ${paid / rb}; the pot holds ${left / rb}`,
        );
      }
    });
  });

  describe("the price the market view reports", function () {
    // Each state, and what a request made in it must cost. Every one ends in a block whose
    // successor is in the same bucket, so the view is of the bucket the request is mined in.
    const states = {
      "an empty pot": async () => ({ ...(await market()), expected: PRICE, due: 0n }),
      "a pot that is partly full": async () => ({ ...(await pair()), expected: BOUNTY + 6n * READING, due: 0n }),
      "a full pot": async () => {
        const f = await market();
        await ask(f.perp, f.alice, true, UNIT);
        return { ...f, expected: BOUNTY, due: 0n };
      },
      "a pot that holds more than a request leaves in it": async () => {
        const f = await market();
        await f.perp.connect(f.keeper).fundReadings({ value: FEE + 5n * READING + 7n });
        return { ...f, expected: BOUNTY, due: 0n };
      },
      "an empty pot, in a bucket nobody has read": async () => {
        const f = await market();
        await look(f.perp);
        return { ...f, expected: PRICE, due: 0n };
      },
      "a pot that is partly full, in a bucket nobody has read": async () => {
        const f = await pair();
        await look(f.perp);
        return { ...f, expected: BOUNTY + 7n * READING, due: READING };
      },
      "a full pot, in a bucket nobody has read": async () => {
        const f = await market();
        await ask(f.perp, f.alice, true, UNIT);
        await look(f.perp);
        return { ...f, expected: BOUNTY + READING, due: READING };
      },
      "a pot over full by less than a bounty, in a bucket nobody has read": async () => {
        const f = await market();
        await f.perp.connect(f.keeper).fundReadings({ value: FEE + 7n });
        await look(f.perp);
        return { ...f, expected: BOUNTY + READING - 7n, due: READING };
      },
      "a pot that holds part of a bounty, in a bucket nobody has read": async () => {
        const f = await market();
        await f.perp.connect(f.keeper).fundReadings({ value: READING / 2n });
        await look(f.perp);
        return { ...f, expected: PRICE, due: READING / 2n };
      },
    };
    for (const [name, state] of Object.entries(states)) {
      it(`is what the next request is charged, to the wei: ${name}`, async function () {
        const { perp, carol, p, expected, due } = await state();
        const m = await perp.getMarket();
        expect(m.requestPrice).to.equal(expected);
        expect(m.readingDue).to.equal(due);
        expect(m.requestPrice).to.be.lte(await perp.REQUEST_PRICE());
        expect((await priceNext(perp)).price).to.equal(expected);
        const margin = initialMargin(UNIT, m.index, p);
        // The call is credited the reading before it is charged. One wei short of the rest is
        // refused, and the rest leaves nothing behind.
        const value = margin + m.requestPrice - m.readingDue;
        const [short, enough] = await sameBlock(
          [
            () => perp.connect(carol).requestOpen(true, UNIT, margin, { value: value - 1n, ...GAS }),
            () => perp.connect(carol).requestOpen(true, UNIT, margin, { value, ...GAS }),
          ],
          { mayRevert: true },
        );
        expect([short.status, enough.status]).to.deep.equal([0, 1]);
        expect(BigInt(enough.blockNumber) / p.readingBlocks).to.equal(m.blockNumber / p.readingBlocks);
        expect(readsOf(perp, enough)).to.have.length(m.readingDue > 0n || name.includes("nobody") ? 1 : 0);
        expect(await perp.marginBalance(carol.address)).to.equal(0n);
        // The pot holds what a request has to leave in it, or the more it held already.
        const left = m.readingPot - m.readingDue;
        expect(await perp.readingPot()).to.equal(left > FEE ? left : FEE);
        // And the next request in the bucket is charged for its execution alone.
        expect((await perp.getMarket()).requestPrice).to.equal(BOUNTY);
        await expectSolvent(perp);
      });
    }

    it("is what a request to close is charged, with an index and without one", async function () {
      const { perp, alice, bob, long, short, p } = await loadFixture(pair);
      await look(perp);
      let m = await perp.getMarket();
      expect(m.requestPrice).to.equal(BOUNTY + 7n * READING);
      let value = m.requestPrice - m.readingDue;
      let [less, enough] = await sameBlock(
        [
          () => perp.connect(alice).requestClose(long.id, { value: value - 1n, ...GAS }),
          () => perp.connect(alice).requestClose(long.id, { value, ...GAS }),
        ],
        { mayRevert: true },
      );
      expect([less.status, enough.status]).to.deep.equal([0, 1]);
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);

      // More than a window with no call. The view reports no index and still the price: a
      // close can be asked for without one.
      await mine(Number(p.readingBlocks * (p.windowReadings + 1n)));
      await look(perp);
      m = await perp.getMarket();
      expect(m.ready).to.equal(false);
      expect(m.readingPot).to.equal(FEE);
      expect(m.requestPrice).to.equal(BOUNTY + READING);
      value = m.requestPrice - m.readingDue;
      [less, enough] = await sameBlock(
        [
          () => perp.connect(bob).requestClose(short.id, { value: value - 1n, ...GAS }),
          () => perp.connect(bob).requestClose(short.id, { value, ...GAS }),
        ],
        { mayRevert: true },
      );
      expect([less.status, enough.status]).to.deep.equal([0, 1]);
      expect(await perp.marginBalance(bob.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(FEE);
      await expectSolvent(perp);
    });

    it("is the execution bounty alone where readings are not paid for", async function () {
      const { perp, alice, p } = await market({ readingBounty: 0n });
      expect((await perp.getMarket()).requestPrice).to.equal(BOUNTY);
      const margin = initialMargin(UNIT, await perp.getIndex(), p);
      await perp.connect(alice).requestOpen(true, UNIT, margin, { value: margin + BOUNTY });
      expect(await perp.marginBalance(alice.address)).to.equal(0n);
      expect(await perp.readingPot()).to.equal(0n);
      await look(perp);
      expect((await perp.getMarket()).requestPrice).to.equal(BOUNTY);
    });
  });

  describe("notice for a position below maintenance", function () {
    // An unmatched long of one unit, worth its margin of 0.324 coin whatever the index does, in
    // a market where every block is a bucket and a request pays for six readings. At `times`
    // the starting index its notional is 0.216 coin times that, and its close-out margin a
    // quarter of it. The pot is emptied before the test begins, so that what the liquidator is
    // credited is the bounty for the notice and nothing else; or `fund` readings are then put
    // in it, of which the liquidator's own call is paid one.
    const MARGIN = (324n * ETHER) / 1000n;
    async function lone(executionBounty, readingBounty, times, fund = 0n) {
      const [, alice, bob, keeper, carol] = await ethers.getSigners();
      const perp = await deployPerp({ fundingK: 0n, executionBounty, readingBounty });
      const p = await paramsOf(perp);
      await perp.connect(alice).deposit({ value: ETHER });
      const long = await open(perp, alice, true, UNIT, { executor: carol });
      expect(long.margin).to.equal(MARGIN);
      await perp.setDifficulty((DEFAULT_DIFFICULTY * times[1]) / times[0]);
      while ((await perp.readingPot()) > 0n) await perp.connect(carol).poke(0);
      await perp.connect(carol).poke(0);
      if (fund > 0n) await perp.connect(carol).fundReadings({ value: fund * readingBounty });
      expect(await perp.readingPot()).to.equal(fund * readingBounty);
      const index = await perp.getIndex();
      const line = mulDiv(notionalOf(UNIT, index), p.closeoutMarginRatio, WAD);
      const price = requestPrice(p);
      expect(price).to.equal(executionBounty + 6n * readingBounty);
      return { perp, alice, bob, keeper, carol, p, long, index, line, price, penalty: penaltyOf(UNIT, index, p) };
    }
    const lineAt = async (times) => (await lone(1n, 0n, times)).line;

    it("takes the penalty and the whole price of the request out of the position", async function () {
      // Twice the index: 75% of notional, a penalty of 0.0216. A request costs 0.1, of which
      // 0.09 is for readings, and 0.116 is left above the close-out margin after it.
      const eb = ETHER / 100n;
      const rb = (15n * ETHER) / 1000n;
      const { perp, alice, keeper, long, index, line, price, penalty } = await lone(eb, rb, [2n, 1n]);
      expect(price).to.equal(ETHER / 10n);
      const view = await perp.previewPosition(long.id);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(false);
      expect(MARGIN - line - price).to.be.gt(penalty);

      const receipt = await (await perp.connect(keeper).liquidate(long.id)).wait();
      const [notice] = eventsOf(perp, receipt, "LiquidationNotice");
      expect(notice.args.id).to.equal(long.id);
      expect(notice.args.owner).to.equal(alice.address);
      expect(notice.args.liquidator).to.equal(keeper.address);
      expect(notice.args.equity).to.equal(MARGIN);
      expect(notice.args.bounty).to.equal(penalty);
      expect(notice.args.index).to.equal(index);
      // The pot was empty: the reading the call took paid nothing, and the notice's request
      // then put six bounties in.
      expect(readsOf(perp, receipt)[0].args.paid).to.equal(0n);
      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect((await perp.getPosition(long.id)).margin).to.equal(MARGIN - penalty - price);
      expect(await perp.previewEquity(long.id)).to.equal(MARGIN - penalty - price);
      expect(await perp.readingPot()).to.equal(6n * rb);
      expect(await perp.queuedRequests()).to.equal(1n);
      expect((await perp.longSide()).pot).to.equal(MARGIN - penalty - price);
      // The position's margin, the bounty of its request, the pot, and what alice and the
      // callers hold: the execution bounty alone is set aside for the executor.
      await expectSolvent(perp);
    });

    it("takes no more than the position holds above its close-out margin after the price of the request", async function () {
      // Two and a half times: 60% of notional and a penalty of 0.027. A request costs 0.17,
      // 0.15 of it for readings, and 0.019 is all that is left above the close-out margin of
      // 0.135 after that. With the execution bounty alone, 0.02, the whole penalty could be paid.
      const eb = (2n * ETHER) / 100n;
      const rb = (25n * ETHER) / 1000n;
      const { perp, alice, keeper, long, index, line, price, penalty } = await lone(eb, rb, [5n, 2n]);
      expect(price).to.equal((17n * ETHER) / 100n);
      const view = await perp.previewPosition(long.id);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(false);
      const spare = MARGIN - line - price;
      expect(spare).to.be.gt(0n);
      expect(spare).to.be.lt(penalty);
      expect(MARGIN - line - eb).to.be.gt(penalty);
      expect(spare).to.equal(min(penalty, view.closeValue - price, BigInt(view.equity) - price - line));
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "LiquidationNotice")
        .withArgs(long.id, alice.address, keeper.address, MARGIN, spare, index);
      expect(await perp.marginBalance(keeper.address)).to.equal(spare);
      // At its close-out margin to the wei, and not below it.
      const after = await perp.previewPosition(long.id);
      expect(after.equity).to.equal(line);
      expect(after.closeout).to.equal(false);
      expect(after.liquidatable).to.equal(false);
      expect(await perp.readingPot()).to.equal(6n * rb);
      await expectSolvent(perp);
    });

    it("gives notice for nothing when the price of the request is all the position holds above the margin", async function () {
      const line = await lineAt([2n, 1n]);
      const rb = (3n * ETHER) / 100n;
      // 0.216 above the margin: 0.18 for readings and the rest for the execution, to the wei.
      const eb = MARGIN - line - 6n * rb;
      expect(eb).to.equal((36n * ETHER) / 1000n);
      const { perp, keeper, long, price } = await lone(eb, rb, [2n, 1n]);
      expect(price).to.equal(MARGIN - line);
      const view = await perp.previewPosition(long.id);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(false);
      expect(await perp.connect(keeper).liquidate.staticCall(long.id)).to.equal(0n);
      await expect(perp.connect(keeper).liquidate(long.id)).to.emit(perp, "LiquidationNotice");
      expect(await perp.marginBalance(keeper.address)).to.equal(0n);
      expect((await perp.getPosition(long.id)).margin).to.equal(line);
      expect(await perp.queuedRequests()).to.equal(1n);
      expect(await perp.readingPot()).to.equal(6n * rb);
      await expectSolvent(perp);
    });

    it("removes at once a position that cannot pay the whole price and keep its close-out margin", async function () {
      const line = await lineAt([2n, 1n]);
      const rb = (3n * ETHER) / 100n;
      // One wei more a request than the position holds above the margin. The execution bounty
      // alone it could pay five times over: it is the readings' part that decides.
      const eb = MARGIN - line - 6n * rb + 1n;
      const { perp, alice, keeper, long, index, price, penalty } = await lone(eb, rb, [2n, 1n]);
      expect(price).to.equal(MARGIN - line + 1n);
      expect(eb * 5n).to.be.lt(MARGIN - line);
      const view = await perp.previewPosition(long.id);
      expect(view.equity).to.be.gt(line);
      expect(view.liquidatable).to.equal(true);
      expect(view.closeout).to.equal(true);
      const before = await perp.marginBalance(alice.address);
      await expect(perp.connect(keeper).liquidate(long.id))
        .to.emit(perp, "PositionLiquidated")
        .withArgs(long.id, alice.address, keeper.address, MARGIN, penalty, MARGIN - penalty, index);
      expect(await perp.marginBalance(keeper.address)).to.equal(penalty);
      expect(await perp.marginBalance(alice.address)).to.equal(before + MARGIN - penalty);
      // Nothing was requested: the queue and the pot are as they were.
      expect(await perp.queuedRequests()).to.equal(0n);
      expect(await perp.readingPot()).to.equal(0n);
      await expectSolvent(perp);
    });

    // The same four cases with readings already in the pot. The lines do not move: whether a
    // position is given notice or removed, and what the liquidator may take, are settled by the
    // most a request can cost. What the position then pays is what the pot was short of.
    for (const [state, fund] of [
      ["full once the liquidator's reading is paid", 7n],
      ["three readings short of full", 4n],
    ]) {
      const fee = (rb) => (7n - fund) * rb;

      it(`takes the penalty and only what the pot is short of out of the position: a pot ${state}`, async function () {
        const eb = ETHER / 100n;
        const rb = (15n * ETHER) / 1000n;
        const { perp, keeper, long, price, penalty } = await lone(eb, rb, [2n, 1n], fund);
        const receipt = await (await perp.connect(keeper).liquidate(long.id)).wait();
        const [notice] = eventsOf(perp, receipt, "LiquidationNotice");
        expect(notice.args.bounty).to.equal(penalty);
        expect(readsOf(perp, receipt)[0].args.paid).to.equal(rb);
        expect(await perp.marginBalance(keeper.address)).to.equal(penalty + rb);
        const paid = eb + fee(rb);
        expect(paid).to.be.lt(price);
        expect((await perp.getPosition(long.id)).margin).to.equal(MARGIN - penalty - paid);
        expect(await perp.previewEquity(long.id)).to.equal(MARGIN - penalty - paid);
        expect((await perp.longSide()).pot).to.equal(MARGIN - penalty - paid);
        expect(await perp.readingPot()).to.equal(6n * rb);
        expect(await perp.queuedRequests()).to.equal(1n);
        await expectSolvent(perp);
      });

      it(`leaves the liquidator no more than the most a request can cost allows, and the position the difference: a pot ${state}`, async function () {
        const eb = (2n * ETHER) / 100n;
        const rb = (25n * ETHER) / 1000n;
        const { perp, alice, keeper, long, index, line, price, penalty } = await lone(eb, rb, [5n, 2n], fund);
        const spare = MARGIN - line - price;
        expect(spare).to.be.gt(0n);
        expect(spare).to.be.lt(penalty);
        // What the position could spare after the price it in fact pays would cover the penalty.
        expect(MARGIN - line - eb - fee(rb)).to.be.gt(penalty);
        await expect(perp.connect(keeper).liquidate(long.id))
          .to.emit(perp, "LiquidationNotice")
          .withArgs(long.id, alice.address, keeper.address, MARGIN, spare, index);
        expect(await perp.marginBalance(keeper.address)).to.equal(spare + rb);
        // Above its close-out margin by what it did not have to pay for readings.
        const after = await perp.previewPosition(long.id);
        expect(after.equity).to.equal(line + price - eb - fee(rb));
        expect(after.equity - line).to.equal((fund - 1n) * rb);
        expect(after.closeout).to.equal(false);
        expect(await perp.readingPot()).to.equal(6n * rb);
        await expectSolvent(perp);
      });

      it(`gives notice for nothing when the most a request can cost is all the position holds above the margin: a pot ${state}`, async function () {
        const line = await lineAt([2n, 1n]);
        const rb = (3n * ETHER) / 100n;
        const eb = MARGIN - line - 6n * rb;
        const { perp, keeper, long, price } = await lone(eb, rb, [2n, 1n], fund);
        expect(price).to.equal(MARGIN - line);
        const view = await perp.previewPosition(long.id);
        expect(view.liquidatable).to.equal(true);
        expect(view.closeout).to.equal(false);
        await expect(perp.connect(keeper).liquidate(long.id)).to.emit(perp, "LiquidationNotice");
        // The reading and nothing for the notice.
        expect(await perp.marginBalance(keeper.address)).to.equal(rb);
        expect((await perp.getPosition(long.id)).margin).to.equal(MARGIN - eb - fee(rb));
        expect((await perp.getPosition(long.id)).margin).to.equal(line + (fund - 1n) * rb);
        expect(await perp.queuedRequests()).to.equal(1n);
        expect(await perp.readingPot()).to.equal(6n * rb);
        await expectSolvent(perp);
      });

      it(`removes at once a position one wei short of the most a request can cost, though it could pay what this one would: a pot ${state}`, async function () {
        const line = await lineAt([2n, 1n]);
        const rb = (3n * ETHER) / 100n;
        const eb = MARGIN - line - 6n * rb + 1n;
        const { perp, alice, keeper, long, index, price, penalty } = await lone(eb, rb, [2n, 1n], fund);
        expect(price).to.equal(MARGIN - line + 1n);
        // What a notice would have cost it now, it holds above the margin many times over.
        expect(eb + fee(rb)).to.be.lt(MARGIN - line);
        const view = await perp.previewPosition(long.id);
        expect(view.liquidatable).to.equal(true);
        expect(view.closeout).to.equal(true);
        const before = await perp.marginBalance(alice.address);
        await expect(perp.connect(keeper).liquidate(long.id))
          .to.emit(perp, "PositionLiquidated")
          .withArgs(long.id, alice.address, keeper.address, MARGIN, penalty, MARGIN - penalty, index);
        expect(await perp.marginBalance(keeper.address)).to.equal(penalty + rb);
        expect(await perp.marginBalance(alice.address)).to.equal(before + MARGIN - penalty);
        // Nothing was requested: the pot paid for the reading and took nothing in.
        expect(await perp.queuedRequests()).to.equal(0n);
        expect(await perp.readingPot()).to.equal((fund - 1n) * rb);
        await expectSolvent(perp);
      });
    }

    it("removes a position that is closing below its close-out margin and not at it, whatever a request costs", async function () {
      // Seven times the index: a close-out margin of 0.378, above the 0.324 the position holds.
      // A request costs 0.1, and plays no part once the position has asked to close.
      const eb = ETHER / 100n;
      const rb = (15n * ETHER) / 1000n;
      for (const short of [0n, 1n]) {
        const { perp, alice, keeper, long, index, line, penalty } = await lone(eb, rb, [7n, 1n]);
        expect(line).to.be.gt(MARGIN);
        const add = line - MARGIN - short;
        await perp.connect(alice).addMargin(long.id, add);
        await perp.connect(alice).requestClose(long.id);
        const view = await perp.previewPosition(long.id);
        expect(view.equity).to.equal(line - short);
        expect(view.closeout).to.equal(short === 1n);
        expect(view.liquidatable).to.equal(short === 1n);
        if (short === 0n) {
          await expect(perp.connect(keeper).liquidate(long.id))
            .to.be.revertedWithCustomError(perp, "CloseAlreadyRequested")
            .withArgs(long.id);
        } else {
          await expect(perp.connect(keeper).liquidate(long.id))
            .to.emit(perp, "PositionLiquidated")
            .withArgs(long.id, alice.address, keeper.address, line - 1n, penalty, line - 1n - penalty, index);
        }
      }
    });

    it("leaves the readings of its notice in the pot like any other request, each paid in full until the close is due", async function () {
      // The only request there is. Every block is a bucket, the notice is five of them and the
      // window one: six readings.
      const eb = ETHER / 100n;
      const rb = (15n * ETHER) / 1000n;
      const { perp, keeper, carol, long } = await lone(eb, rb, [2n, 1n]);
      const given = await (await perp.connect(keeper).liquidate(long.id)).wait();
      const at = BigInt(given.blockNumber);
      expect((await perp.getPosition(long.id)).closeFromBlock).to.equal(at + 5n);
      expect(await perp.readingPot()).to.equal(6n * rb);
      const before = await perp.marginBalance(carol.address);
      for (let i = 1n; i <= 7n; i++) {
        // poke(0) executes nothing: the close stays in the queue.
        const receipt = await (await perp.connect(carol).poke(0)).wait();
        expect(BigInt(receipt.blockNumber)).to.equal(at + i);
        expect(readsOf(perp, receipt)[0].args.paid, `block ${i} after the notice`).to.equal(i <= 6n ? rb : 0n);
      }
      expect((await perp.marginBalance(carol.address)) - before).to.equal(6n * rb);
      expect(await perp.readingPot()).to.equal(0n);
      expect(await perp.queuedRequests()).to.equal(1n);
      await expectSolvent(perp);
    });

    it("takes no more than the side's pot can pay after the whole price of the request", async function () {
      // 0.001 a request, nine tenths of it for readings.
      const eb = ETHER / 10_000n;
      const rb = (15n * ETHER) / 100_000n;
      const [, alice, bob, keeper, carol, drainer] = await ethers.getSigners();
      const perp = await deployPerp({ fundingK: 0n, executionBounty: eb, readingBounty: rb });
      const p = await paramsOf(perp);
      const price = requestPrice(p);
      expect(price).to.equal(ETHER / 1000n);
      // A short of five units at the minimum and one of one unit with 0.6 coin, against a long
      // of six. At 2.7 times the index the first is under water and has emptied most of the
      // pot; the second is at 40% of notional, worth more than the pot holds.
      const thin = await open(perp, alice, false, 5n * UNIT, { executor: drainer });
      const fat = await open(perp, carol, false, UNIT, { margin: (6n * ETHER) / 10n, executor: drainer });
      await open(perp, bob, true, 6n * UNIT, { margin: 20n * ETHER, executor: drainer });
      await perp.setDifficulty((DEFAULT_DIFFICULTY * 10n) / 27n);
      while ((await perp.readingPot()) > 0n) await perp.connect(drainer).poke(0);
      await perp.connect(drainer).poke(0);
      expect(await perp.previewEquity(thin.id)).to.be.lt(0n);
      const pot = (await perp.getMarket()).shortPot;
      const view = await perp.previewPosition(fat.id);
      const line = mulDiv(view.notional, p.closeoutMarginRatio, WAD);
      const penalty = penaltyOf(UNIT, await perp.getIndex(), p);
      expect(view.equity - line).to.be.gt(pot);
      expect(view.closeValue).to.equal(pot);
      expect(view.closeout).to.equal(false);
      expect(pot - price).to.be.lt(penalty);
      // With the execution bounty alone the pot could have paid more.
      expect(pot - eb).to.be.gt(pot - price);
      expect(pot - price).to.equal(min(penalty, view.closeValue - price, BigInt(view.equity) - price - line));

      await perp.connect(keeper).liquidate(fat.id);
      expect(await perp.marginBalance(keeper.address)).to.equal(pot - price);
      expect((await perp.getMarket()).shortPot).to.equal(0n);
      expect(await perp.readingPot()).to.equal(6n * rb);
      await expectSolvent(perp);
    });
  });
});

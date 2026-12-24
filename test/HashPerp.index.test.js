const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  WAD,
  UNIT,
  DEFAULT_DIFFICULTY,
  params,
  deployPerp,
  paramsOf,
  blockReward,
  hashprice,
  meanHashprice,
  inverseOf,
  fundingRateOf,
  fundingOwed,
  initialMargin,
  eventsOf,
  sameBlock,
  mineTo,
} = require("./helpers");

// The index of v0.4.0: the mean of one over difficulty across a window of readings, one reading
// for each bucket of blocks, taken by the first call in the bucket. Most other tests run with a
// window of one block, where the index is the block's own; these run with a real window.

const GAS = { gasLimit: 3_000_000n };
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

// Buckets of four blocks, a window of five of them, and an index once three have a reading.
const SHAPE = { readingBlocks: 4n, windowReadings: 5n, minReadings: 3n, noticeBlocks: 20n };
const B = SHAPE.readingBlocks;
/** The number the contract gives the bucket of a block: buckets are counted from one. */
const bucketOf = (block) => block / B + 1n;

/** Deploys in the first block of a bucket, at the default difficulty. */
async function deployAtBucketStart(overrides = {}) {
  await mineTo(((await latest()) / B + 1n) * B);
  const perp = await deployPerp({ ...SHAPE, ...overrides });
  const at = await latest();
  expect(at % B).to.equal(0n);
  return { perp, at, p: await paramsOf(perp) };
}

/**
 * Sets difficulty and makes a call, both in the first block of the bucket `ahead` buckets after
 * the current one. The call is `poke(0)` unless another is given.
 */
async function readAhead(perp, ahead, difficulty, call) {
  const target = ((await latest()) / B + BigInt(ahead)) * B;
  await mineTo(target);
  const [, receipt] = await sameBlock([() => perp.setDifficulty(difficulty, GAS), call ?? (() => perp.poke(0, GAS))]);
  expect(BigInt(receipt.blockNumber)).to.equal(target);
  return receipt;
}

const D = [
  DEFAULT_DIFFICULTY,
  2_400_000_000_000_000n,
  1_700_000_000_000_000n,
  2_900_000_000_000_001n,
  1_234_567_890_123_457n,
];

describe("HashPerp index: a mean over a window of readings", function () {
  describe("readings", function () {
    it("takes one reading for each bucket, from the first call in it", async function () {
      const { perp, at, p } = await deployAtBucketStart();
      // Deployment is the first reading, and one is not enough for an index here.
      let window = await perp.window();
      expect(window.bucket).to.equal(bucketOf(at));
      expect(window.count).to.equal(1n);
      expect(window.sum).to.equal(inverseOf(D[0]));
      const first = hashprice(blockReward(at, p.eraLength), D[0], p.unitHashrate);
      expect(await perp.lastIndex()).to.equal(first);
      expect((await perp.getMarket()).ready).to.equal(false);

      // A later call in the same bucket reads nothing, whatever difficulty has done.
      const [, same] = await sameBlock([() => perp.setDifficulty(D[1], GAS), () => perp.poke(0, GAS)]);
      expect(eventsOf(perp, same, "DifficultyRead")).to.have.length(0);
      expect((await perp.window()).count).to.equal(1n);

      // The first call in the next bucket does. Two readings are still not an index.
      let receipt = await readAhead(perp, 1, D[1]);
      let [read] = eventsOf(perp, receipt, "DifficultyRead");
      expect(read.args.bucket).to.equal(bucketOf(at) + 1n);
      expect(read.args.difficulty).to.equal(D[1]);
      expect(read.args.readings).to.equal(2n);
      expect(eventsOf(perp, receipt, "Accrued")).to.have.length(0);
      expect(await perp.lastIndex()).to.equal(first);
      expect(await perp.lastAccrualBlock()).to.equal(at);

      // The third makes one: the mean of the three, at this block's reward.
      receipt = await readAhead(perp, 1, D[2]);
      [read] = eventsOf(perp, receipt, "DifficultyRead");
      expect(read.args.readings).to.equal(3n);
      const block = BigInt(receipt.blockNumber);
      const mean = meanHashprice(blockReward(block, p.eraLength), D.slice(0, 3), p.unitHashrate);
      const [accrued] = eventsOf(perp, receipt, "Accrued");
      expect(accrued.args.index).to.equal(mean);
      expect(accrued.args.difficulty).to.equal(D[2]);
      expect(await perp.lastIndex()).to.equal(mean);
      expect(await perp.lastAccrualBlock()).to.equal(block);
      const sum = D.slice(0, 3).reduce((a, d) => a + inverseOf(d), 0n);
      expect(await perp.lastInverse()).to.equal((sum + 1n) / 3n);
      window = await perp.window();
      expect(window.count).to.equal(3n);
      expect(window.sum).to.equal(sum);
      // The mean of one over difficulty is not one over the mean difficulty.
      const ofMean = hashprice(blockReward(block, p.eraLength), (D[0] + D[1] + D[2]) / 3n, p.unitHashrate);
      expect(mean).to.be.gt(ofMean);

      // Each reading is where its bucket puts it.
      for (const [i, d] of D.slice(0, 3).entries()) {
        const bucket = bucketOf(at) + BigInt(i);
        const stored = await perp.reading(bucket % SHAPE.windowReadings);
        expect(stored.bucket).to.equal(bucket);
        expect(stored.inverse).to.equal(inverseOf(d));
      }
    });

    it("drops a reading as its bucket leaves the window", async function () {
      const { perp, p } = await deployAtBucketStart();
      for (const d of D.slice(1)) await readAhead(perp, 1, d);
      expect((await perp.window()).count).to.equal(5n);
      const full = meanHashprice(blockReward(await latest(), p.eraLength), D, p.unitHashrate);
      expect(await perp.lastIndex()).to.equal(full);

      // The sixth bucket takes the slot of the first, and the first reading with it.
      const sixth = 3_333_333_333_333_333n;
      await readAhead(perp, 1, sixth);
      const window = await perp.window();
      expect(window.count).to.equal(5n);
      expect(window.sum).to.equal([...D.slice(1), sixth].reduce((a, d) => a + inverseOf(d), 0n));
      expect(await perp.lastIndex()).to.equal(
        meanHashprice(blockReward(await latest(), p.eraLength), [...D.slice(1), sixth], p.unitHashrate),
      );
    });

    it("after a silence shorter than the window, drops the readings that left during it", async function () {
      const { perp, p } = await deployAtBucketStart();
      for (const d of D.slice(1)) await readAhead(perp, 1, d);
      // Two buckets pass with no call. The call in the third finds a window of five buckets
      // of which three have a reading: the last two from before, and its own.
      const after = 2_222_222_222_222_222n;
      await readAhead(perp, 3, after);
      const window = await perp.window();
      expect(window.count).to.equal(3n);
      const kept = [D[3], D[4], after];
      expect(window.sum).to.equal(kept.reduce((a, d) => a + inverseOf(d), 0n));
      expect(await perp.lastIndex()).to.equal(
        meanHashprice(blockReward(await latest(), p.eraLength), kept, p.unitHashrate),
      );
    });

    it("after a silence of a window or more, starts again from nothing", async function () {
      const { perp, p } = await deployAtBucketStart();
      for (const d of D.slice(1)) await readAhead(perp, 1, d);
      const before = await perp.lastIndex();
      const accruedAt = await perp.lastAccrualBlock();

      // Five buckets on, every reading has left. The call's own is the only one.
      await readAhead(perp, 5, 9_000_000_000_000_000n);
      expect((await perp.window()).count).to.equal(1n);
      expect(await perp.lastIndex()).to.equal(before);
      expect(await perp.lastAccrualBlock()).to.equal(accruedAt);
      let market = await perp.getMarket();
      expect(market.ready).to.equal(false);
      expect(market.readings).to.equal(1n);
      expect(market.index).to.equal(before);
      expect(await perp.getIndex()).to.equal(before);

      // The slots still hold the old readings. None of them is counted again as the window
      // fills, and none is taken away twice once it is full.
      const fresh = [9_000_000_000_000_000n];
      for (let i = 0; i < 7; i++) {
        const d = 4_000_000_000_000_000n + BigInt(i) * 123_456_789_012_345n;
        await readAhead(perp, 1, d);
        fresh.push(d);
        const kept = fresh.slice(-5);
        const window = await perp.window();
        expect(window.count).to.equal(BigInt(kept.length));
        expect(window.sum).to.equal(kept.reduce((a, x) => a + inverseOf(x), 0n));
        market = await perp.getMarket();
        expect(market.ready).to.equal(kept.length >= 3);
        if (kept.length >= 3) {
          expect(await perp.lastIndex()).to.equal(
            meanHashprice(blockReward(await latest(), p.eraLength), kept, p.unitHashrate),
          );
        }
      }
    });

    it("shows in its views the reading a call in this block would take", async function () {
      const { perp, p } = await deployAtBucketStart({ minReadings: 2n });
      const target = ((await latest()) / B + 1n) * B;
      await mineTo(target);
      // Difficulty changes in the first block of a bucket and nothing calls the contract.
      await perp.setDifficulty(D[1]);
      expect(await latest()).to.equal(target);
      const reward = blockReward(target, p.eraLength);
      const mean = meanHashprice(reward, [D[0], D[1]], p.unitHashrate);
      const market = await perp.getMarket();
      expect(market.index).to.equal(mean);
      expect(market.readings).to.equal(2n);
      expect(market.ready).to.equal(true);
      expect(market.difficulty).to.equal(D[1]);
      expect(market.spotIndex).to.equal(hashprice(reward, D[1], p.unitHashrate));
      expect(await perp.getIndex()).to.equal(mean);
      // Storage has none of it until a call is made.
      expect((await perp.window()).count).to.equal(1n);
      await perp.poke(0);
      expect(await perp.lastIndex()).to.equal(mean);
      expect((await perp.window()).count).to.equal(2n);
    });

    it("leaves a call in the block of deployment with the reading deployment took", async function () {
      await mineTo(((await latest()) / B + 1n) * B);
      const [deployer, alice] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory("HashPerpHarness");
      const address = ethers.getCreateAddress({ from: deployer.address, nonce: await deployer.getNonce() });
      const perp = Factory.attach(address);
      const tx = await Factory.getDeployTransaction(params(SHAPE));
      const receipts = await sameBlock(
        [
          // Room for the instrumented bytecode of a coverage run as well.
          () => deployer.sendTransaction({ ...tx, gasLimit: 15_000_000n }),
          () => perp.connect(alice).poke(5, GAS),
          () => perp.connect(alice).requestOpen(true, UNIT, WAD, { value: WAD, ...GAS }),
        ],
        { mayRevert: true },
      );
      expect(receipts.map((r) => r.status)).to.deep.equal([1, 1, 0]);
      expect(eventsOf(perp, receipts[1], "DifficultyRead")).to.have.length(0);
      expect((await perp.window()).count).to.equal(1n);
      await expect(perp.connect(alice).requestOpen(true, UNIT, WAD, { value: WAD }))
        .to.be.revertedWithCustomError(perp, "IndexNotReady")
        .withArgs(1n, 3n);
    });
  });

  describe("without enough readings there is no index", function () {
    async function quiet() {
      const [, alice, bob, keeper, carol] = await ethers.getSigners();
      for (const s of [alice, bob, keeper, carol]) await setBalance(s.address, 10n ** 24n);
      const { perp, p } = await deployAtBucketStart({ executionBounty: 10n ** 15n });
      await readAhead(perp, 1, D[0]);
      await readAhead(perp, 1, D[0]);
      const index = await perp.lastIndex();
      // Two longs' worth against one short's, so that funding runs.
      const margin = 2n * initialMargin(2n * UNIT, index, p);
      const value = margin + p.executionBounty;
      await perp.connect(alice).requestOpen(true, 2n * UNIT, margin, { value });
      await perp.connect(bob).requestOpen(false, UNIT, margin, { value });
      // A reading in every bucket while the notice runs, then both become active.
      for (let i = 0; i < 6; i++) await readAhead(perp, 1, D[0], () => perp.connect(keeper).poke(5, GAS));
      expect(await perp.queuedRequests()).to.equal(0n);
      const [long, short] = [1n, 2n];
      await perp.connect(alice).requestClose(long, { value: p.executionBounty });
      const accruedAt = await perp.lastAccrualBlock();
      const equity = await perp.previewEquity(long);

      // Nobody calls for a window and more. The close has fallen due meanwhile.
      await mine(Number(B * (SHAPE.windowReadings + 2n)));
      expect(await perp.dueRequests()).to.equal(1n);
      return { perp, p, alice, bob, keeper, carol, long, short, index, margin, accruedAt, equity };
    }

    it("a poke only reads: nothing is executed and nothing accrues", async function () {
      const { perp, keeper, index, accruedAt, equity, long } = await quiet();
      let market = await perp.getMarket();
      expect(market.ready).to.equal(false);
      expect(market.readings).to.equal(1n);
      expect(market.index).to.equal(index);
      // Positions are shown as of the last block there was an index in.
      expect(await perp.previewEquity(long)).to.equal(equity);

      const paid = await perp.marginBalance(keeper.address);
      const result = await perp.connect(keeper).poke.staticCall(5);
      expect(result.index).to.equal(index);
      expect(result.executed).to.equal(0n);
      const receipt = await (await perp.connect(keeper).poke(5)).wait();
      expect(eventsOf(perp, receipt, "DifficultyRead")).to.have.length(1);
      expect(eventsOf(perp, receipt, "RequestExecuted")).to.have.length(0);
      expect(eventsOf(perp, receipt, "Accrued")).to.have.length(0);
      expect(await perp.lastAccrualBlock()).to.equal(accruedAt);
      expect(await perp.queuedRequests()).to.equal(1n);
      expect(await perp.marginBalance(keeper.address)).to.equal(paid);
      market = await perp.getMarket();
      expect(market.ready).to.equal(false);
      expect(await perp.previewEquity(long)).to.equal(equity);
    });

    it("refuses what needs an index: a request to open, margin out, a liquidation", async function () {
      const { perp, alice, bob, carol, long, short, margin } = await quiet();
      await expect(perp.connect(carol).requestOpen(true, UNIT, margin, { value: margin + 10n ** 15n }))
        .to.be.revertedWithCustomError(perp, "IndexNotReady")
        .withArgs(1n, 3n);
      await expect(perp.connect(bob).removeMargin(short, 1n))
        .to.be.revertedWithCustomError(perp, "IndexNotReady")
        .withArgs(1n, 3n);
      await expect(perp.connect(carol).liquidate(long))
        .to.be.revertedWithCustomError(perp, "IndexNotReady")
        .withArgs(1n, 3n);
      // A refused call leaves no reading behind.
      expect((await perp.window()).count).to.equal(5n);
      expect(await perp.connect(alice).getIndex()).to.equal(await perp.lastIndex());
    });

    it("still takes what needs none: a request to close, margin in, deposits and withdrawals", async function () {
      const { perp, p, bob, carol, short, accruedAt } = await quiet();
      await expect(perp.connect(bob).requestClose(short, { value: p.executionBounty })).to.emit(perp, "CloseRequested");
      // The close that was due stays queued: there is no index to execute it at.
      expect(await perp.queuedRequests()).to.equal(2n);
      expect(await perp.dueRequests()).to.equal(1n);

      const pot = (await perp.shortSide()).pot;
      await expect(perp.connect(bob).addMargin(short, 7n, { value: 7n })).to.emit(perp, "MarginAdded");
      expect((await perp.shortSide()).pot).to.equal(pot + 7n);
      await perp.connect(carol).deposit({ value: 1000n });
      await expect(perp.connect(carol).withdraw(400n)).to.changeEtherBalance(carol, 400n);
      expect(await perp.marginBalance(carol.address)).to.equal(600n);
      expect(await perp.lastAccrualBlock()).to.equal(accruedAt);
      expect(await perp.queuedRequests()).to.equal(2n);
    });

    it("once the readings are there, executes what waited and accrues the whole silence", async function () {
      const { perp, p, alice, keeper, long, index, accruedAt } = await quiet();
      await readAhead(perp, 1, D[0], () => perp.connect(keeper).poke(5, GAS));
      await readAhead(perp, 1, D[0], () => perp.connect(keeper).poke(5, GAS));
      expect(await perp.queuedRequests()).to.equal(1n);
      expect(await perp.lastAccrualBlock()).to.equal(accruedAt);
      const longPot = (await perp.longSide()).pot;
      const paid = await perp.marginBalance(keeper.address);

      const receipt = await readAhead(perp, 1, D[0], () => perp.connect(keeper).poke(5, GAS));
      const block = BigInt(receipt.blockNumber);
      expect(await perp.lastAccrualBlock()).to.equal(block);
      // Difficulty never moved, so all that changed hands is funding: for every block since the
      // last one there was an index in, on the matched size.
      const [accrued] = eventsOf(perp, receipt, "Accrued");
      expect(accrued.args.index).to.equal(index);
      const rate = fundingRateOf(2n * UNIT, UNIT, p);
      expect(rate).to.be.gt(0n);
      const funding = fundingOwed(UNIT, rate, block - accruedAt, index, p);
      expect(funding).to.be.gt(0n);
      expect(accrued.args.netToLongs).to.equal(-funding);

      const [closed] = eventsOf(perp, receipt, "PositionClosed");
      expect(closed.args.id).to.equal(long);
      expect(closed.args.index).to.equal(index);
      expect(eventsOf(perp, receipt, "RequestExecuted")).to.have.length(1);
      expect(await perp.marginBalance(keeper.address)).to.equal(paid + p.executionBounty);
      expect(await perp.queuedRequests()).to.equal(0n);
      expect((await perp.longSide()).pot).to.equal(0n);
      // The long was the only position on its side and is paid all its side held.
      expect(await perp.marginBalance(alice.address)).to.equal(longPot - funding);
    });
  });

  describe("parameters", function () {
    it("refuses a window the contract could not keep", async function () {
      const Factory = await ethers.getContractFactory("HashPerpHarness");
      const bad = [
        { readingBlocks: 0n },
        { minReadings: 0n },
        { windowReadings: 0n },
        { windowReadings: 3n, minReadings: 4n },
        { readingBlocks: 1n, windowReadings: 257n, minReadings: 1n, noticeBlocks: 1000n },
        // A window longer than the notice.
        { readingBlocks: 4n, windowReadings: 5n, noticeBlocks: 19n },
      ];
      for (const overrides of bad) {
        await expect(
          Factory.deploy(params({ ...SHAPE, ...overrides })),
          JSON.stringify(overrides, (_, v) => `${v}`),
        ).to.be.revertedWithCustomError(Factory, "InvalidParams");
      }
    });

    it("accepts the largest window, and one as long as the notice", async function () {
      const perp = await deployPerp({ readingBlocks: 2n, windowReadings: 256n, minReadings: 256n, noticeBlocks: 512n });
      expect(await perp.WINDOW_READINGS()).to.equal(256n);
      expect(await perp.READING_BLOCKS()).to.equal(2n);
      expect(await perp.MIN_READINGS()).to.equal(256n);
      expect((await perp.getMarket()).ready).to.equal(false);
    });
  });
});

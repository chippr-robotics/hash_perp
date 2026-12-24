// Review of v0.4.0, I-2. What the constructor makes of parameter sets for the window, and what
// the ones it accepts but the deployment script refuses do to a market.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine } = require("@nomicfoundation/hardhat-network-helpers");
const {
  params,
  deployPerp,
  paramsOf,
  blockReward,
  hashprice,
  DEFAULT_DIFFICULTY,
  eventsOf,
  sameBlock,
  mineTo,
} = require("./helpers");

const GAS = { gasLimit: 3_000_000n };
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

describe("HashPerp v0.4.0: parameters of the window", function () {
  it("refuses a readingBlocks so large that the window's length overflows, by name", async function () {
    const Factory = await ethers.getContractFactory("HashPerpHarness");
    await expect(
      Factory.deploy(params({ readingBlocks: 2n ** 255n, windowReadings: 2n, minReadings: 1n })),
    ).to.be.revertedWithCustomError(Factory, "InvalidParams");
  });

  it("minReadings == windowReadings deploys: one bucket without a call costs a whole window of index", async function () {
    const R = 2n;
    const W = 8n;
    await mineTo(((await latest()) / R + 1n) * R);
    const perp = await deployPerp({ readingBlocks: R, windowReadings: W, minReadings: W, noticeBlocks: 2n * R * W });
    const pokeAhead = async (ahead) => {
      await mineTo(((await latest()) / R + BigInt(ahead)) * R);
      await (await perp.poke(0)).wait();
      return (await perp.getMarket()).ready;
    };
    for (let i = 0; i < 7; i++) await pokeAhead(1);
    expect((await perp.getMarket()).ready).to.equal(true);
    // One bucket is missed. Every bucket after it is read.
    const seen = [];
    seen.push(await pokeAhead(2));
    for (let i = 0; i < 7; i++) seen.push(await pokeAhead(1));
    console.log(`      ready in the eight buckets after the missed one: ${seen.map((r) => (r ? 1 : 0)).join(" ")}`);
    expect(seen).to.deep.equal([false, false, false, false, false, false, false, true]);
  });

  it("minReadings == 1 deploys: after a silence one call sets the index from the block it chose and settles at it", async function () {
    const [, alice, bob, keeper] = await ethers.getSigners();
    const R = 4n;
    const W = 8n;
    const perp = await deployPerp({ readingBlocks: R, windowReadings: W, minReadings: 1n, noticeBlocks: 2n * R * W });
    const p = await paramsOf(perp);
    const index0 = await perp.lastIndex();
    const margin = 3n * index0;
    await perp.connect(alice).requestOpen(true, 10n ** 18n, margin, { value: margin });
    await perp.connect(bob).requestOpen(false, 10n ** 18n, margin, { value: margin });
    // A reading in every bucket of the notice, then both are active on a full window.
    for (let i = 0; i < 17; i++) {
      await mineTo(((await latest()) / R + 1n) * R);
      await perp.connect(keeper).poke(5);
    }
    expect((await perp.getMarket()).readings).to.equal(W);
    expect((await perp.getMarket()).longOpenInterest).to.equal(10n ** 18n);
    const potBefore = (await perp.longSide()).pot;

    // Silence of a window. Difficulty dips by 8% for one block; the long's owner calls in it.
    await mine(Number(R * W));
    const dip = (DEFAULT_DIFFICULTY * 92n) / 100n;
    const [, receipt] = await sameBlock([() => perp.setDifficulty(dip, GAS), () => perp.connect(alice).poke(0, GAS)]);
    const block = BigInt(receipt.blockNumber);
    const [accrued] = eventsOf(perp, receipt, "Accrued");
    // The index is that one block's, and the whole 8.7% moved between the pots in the same call.
    expect(accrued.args.index).to.equal(hashprice(blockReward(block, p.eraLength), dip, p.unitHashrate));
    expect((await perp.getMarket()).readings).to.equal(1n);
    const gained = (await perp.longSide()).pot - potBefore;
    console.log(`      one reading: index ${index0} -> ${accrued.args.index}, longs' pot +${gained}`);
    expect(gained).to.be.gt((index0 * 8n) / 100n);
  });
});

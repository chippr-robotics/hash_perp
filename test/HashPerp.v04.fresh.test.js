// Finding I-1(c) (test gap). The guard `r.bucket != 0` in _read (HashPerp.sol:904) matters only for
// a contract deployed within the first WINDOW_READINGS buckets of a chain: bucket number W maps
// to slot 0, and a slot never written reads as bucket 0, so `0 + W == W` would take a reading
// that never existed out of the count. No test in the repository reaches it: with the guard
// removed the whole behavioural suite passes (REPORT.md), and this file fails.
//
// Passes on the contract as it is. Run this file on its own: it resets the chain to block 0.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { params, blockReward, meanHashprice, inverseOf, DEFAULT_DIFFICULTY, mineTo } = require("./helpers");

describe("HashPerp v0.4.0: a slot never written, on a young chain", function () {
  it("is not taken out of the window when bucket number W begins", async function () {
    await network.provider.send("hardhat_reset");
    const R = 4n;
    const W = 5n;
    const p = params({ readingBlocks: R, windowReadings: W, minReadings: 1n, noticeBlocks: 20n });
    const perp = await (await ethers.getContractFactory("HashPerpHarness")).deploy(p);
    await perp.waitForDeployment();
    const at = BigInt(await ethers.provider.getBlockNumber());
    expect(at / R + 1n).to.be.lt(W); // deployed before bucket W

    // The next call is in bucket W (blocks 16..19): slot 0, never written.
    await mineTo((W - 1n) * R + 1n);
    const d = 3_000_000_000_000_000n;
    await perp.setRawDifficulty(d); // mined in block 17
    await perp.poke(0); // block 18, bucket 5
    const block = BigInt(await ethers.provider.getBlockNumber());
    expect(block / R + 1n).to.equal(W);

    const w = await perp.window();
    expect(w.count, "readings: the deployment's and this one").to.equal(2n);
    expect(w.sum).to.equal(inverseOf(DEFAULT_DIFFICULTY) + inverseOf(d));
    expect(await perp.lastIndex()).to.equal(
      meanHashprice(blockReward(block, p.eraLength), [DEFAULT_DIFFICULTY, d], p.unitHashrate),
    );
  });
});

// Finding I-1(a) (test gap). mechanism.md s.7: "A block whose difficulty reads zero uses up its bucket
// without a reading." No test in the repository exercises that rule in a ring of more than one
// slot: HashPerpHarness turns a difficulty of 0 into the default, the fuzz harness and the
// differential test never go below 1e9, and the one real-opcode test that reads zero runs with a
// window of one, where the eviction loop is never entered.
//
// This file passes on the contract as it is. With line 911 of HashPerp.sol mutated to
//     if (difficulty == 0) return (w, true);
// (mutant #230 of scripts/audit/mutation.js) the repository's behavioural suite still passes and
// this file fails: the mutant stores a reading for the zero bucket that the window never counted,
// and takes it out of the count a window later (see REPORT.md for both outputs).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { params, deployPerp, blockReward, meanHashprice, inverseOf, eventsOf, sameBlock, mineTo } = require("./helpers");

const GAS = { gasLimit: 3_000_000n };
const R = 4n;
const W = 5n;
const latest = async () => BigInt(await ethers.provider.getBlockNumber());

describe("HashPerp v0.4.0: a zero difficulty in a ring of several slots", function () {
  it("the harness reports zero only when asked for exactly that", async function () {
    const perp = await deployPerp();
    await perp.setDifficulty(0n);
    expect((await perp.getMarket()).difficulty).to.equal(await perp.DEFAULT_DIFFICULTY());
    await perp.setRawDifficulty(0n);
    expect((await perp.getMarket()).difficulty).to.equal(0n);
  });

  it("uses up the bucket, leaves the slot alone, and a window later nothing is taken out for it", async function () {
    await mineTo(((await latest()) / R + 1n) * R);
    const Factory = await ethers.getContractFactory("HashPerpHarness");
    const p = params({ readingBlocks: R, windowReadings: W, minReadings: 1n, noticeBlocks: 20n });
    const perp = await Factory.deploy(p);
    await perp.waitForDeployment();
    const first = (await latest()) / R + 1n; // bucket of deployment

    const readAhead = async (ahead, difficulty) => {
      const target = ((await latest()) / R + BigInt(ahead)) * R;
      await mineTo(target);
      const [, receipt] = await sameBlock([() => perp.setRawDifficulty(difficulty, GAS), () => perp.poke(0, GAS)]);
      return receipt;
    };
    const d = (i) => 2_000_000_000_000_000n + BigInt(i) * 111_111_111_111_111n;

    // Buckets first .. first+4 read d(0) .. d(4).
    await perp.setRawDifficulty(d(0));
    for (let i = 1; i <= 4; i++) await readAhead(1, d(i));
    let w = await perp.window();
    expect(w.count).to.equal(5n);

    // Bucket first+5: the first call finds a difficulty of zero.
    const slot = (first + 5n) % W;
    const before = await perp.reading(slot);
    expect(before.bucket).to.equal(first);
    const zero = await readAhead(1, 0n);
    w = await perp.window();
    expect(w.bucket).to.equal(first + 5n);
    expect(w.count).to.equal(4n); // d(0) left, nothing came
    expect(w.sum).to.equal([1, 2, 3, 4].reduce((a, i) => a + inverseOf(d(i)), 0n));
    const after = await perp.reading(slot);

    // A later call in the same bucket, with a difficulty, reads nothing: the bucket is used up.
    await perp.setRawDifficulty(d(9));
    const later = await (await perp.poke(0)).wait();
    expect((await perp.window()).count).to.equal(4n);

    // Five more buckets, each read. As bucket first+10 begins, bucket first+5 leaves the window:
    // it never had a reading, so nothing may be taken out of the count for it.
    for (let i = 6; i <= 10; i++) await readAhead(1, d(i));
    w = await perp.window();
    expect(w.bucket).to.equal(first + 10n);
    expect(w.count, "count after the zero bucket has left the window").to.equal(5n);
    expect(w.sum).to.equal([6, 7, 8, 9, 10].reduce((a, i) => a + inverseOf(d(i)), 0n));
    expect(await perp.lastIndex()).to.equal(
      meanHashprice(blockReward(await latest(), p.eraLength), [6, 7, 8, 9, 10].map(d), p.unitHashrate),
    );
    // The zero bucket left its slot alone: it still held the reading that had left.
    expect(after.bucket).to.equal(first);
    expect(after.inverse).to.equal(before.inverse);
    // And neither call in the zero bucket reported a reading.
    expect(eventsOf(perp, zero, "DifficultyRead")).to.have.length(0);
    expect(eventsOf(perp, later, "DifficultyRead")).to.have.length(0);
  });
});

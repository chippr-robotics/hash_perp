const { expect } = require("chai");
const { ethers } = require("hardhat");
const { WAD, blockReward, hashprice } = require("./helpers");

describe("Hashprice", function () {
  let lib;

  before(async function () {
    lib = await (await ethers.getContractFactory("HashpriceHarness")).deploy();
  });

  describe("era", function () {
    it("puts block 0 and blocks 1..eraLength in era 0", async function () {
      expect(await lib.era(0, 5_000_000)).to.equal(0);
      expect(await lib.era(1, 5_000_000)).to.equal(0);
      expect(await lib.era(5_000_000, 5_000_000)).to.equal(0);
    });

    it("starts each era one block after a multiple of the era length", async function () {
      expect(await lib.era(5_000_001, 5_000_000)).to.equal(1);
      expect(await lib.era(10_000_000, 5_000_000)).to.equal(1);
      expect(await lib.era(10_000_001, 5_000_000)).to.equal(2);
      expect(await lib.era(2_000_001, 2_000_000)).to.equal(1);
    });
  });

  describe("blockReward", function () {
    // The ECIP-1017 schedule as published: 5, 4, 3.2, 2.56, 2.048, 1.6384, 1.31072 ETC.
    const schedule = ["5", "4", "3.2", "2.56", "2.048", "1.6384", "1.31072"];

    schedule.forEach((reward, era) => {
      it(`pays ${reward} ETC in era ${era}`, async function () {
        const first = BigInt(era) * 5_000_000n + 1n;
        const last = (BigInt(era) + 1n) * 5_000_000n;
        expect(await lib.blockReward(first, 5_000_000)).to.equal(ethers.parseEther(reward));
        expect(await lib.blockReward(last, 5_000_000)).to.equal(ethers.parseEther(reward));
      });
    });

    it("uses the 2,000,000 block era on Mordor", async function () {
      expect(await lib.blockReward(2_000_000, 2_000_000)).to.equal(ethers.parseEther("5"));
      expect(await lib.blockReward(2_000_001, 2_000_000)).to.equal(ethers.parseEther("4"));
      expect(await lib.blockReward(16_000_001, 2_000_000)).to.equal((5n * WAD * 4n ** 8n) / 5n ** 8n);
    });

    it("truncates once, like the clients, in late eras", async function () {
      for (const era of [20n, 50n, 96n, 110n]) {
        const height = era * 5_000_000n + 1n;
        expect(await lib.blockReward(height, 5_000_000)).to.equal(blockReward(height, 5_000_000n));
      }
    });

    it("is zero past the last era it evaluates", async function () {
      expect(await lib.blockReward(111n * 5_000_000n + 1n, 5_000_000)).to.equal(0);
      expect(await lib.blockReward(ethers.MaxUint256, 1)).to.equal(0);
    });
  });

  describe("inverse and fromInverse", function () {
    const ONE = 1n << 160n;
    const nearest = (a, b) => (a + b / 2n) / b;
    const index = async (reward, difficulty, unit) => lib.fromInverse(reward, await lib.inverse(difficulty), unit);

    it("takes one over a difficulty, scaled by 2^160 and rounded to the nearest", async function () {
      expect(await lib.inverse(1)).to.equal(ONE);
      expect(await lib.inverse(2)).to.equal(ONE / 2n);
      for (const d of [3n, 7n, 2_300_000_000_000_000n, 2n ** 128n - 1n]) {
        expect(await lib.inverse(d)).to.equal(nearest(ONE, d));
      }
      // 2^160 / 3 leaves a third and is rounded down; 2^161 / 3 leaves two thirds and is rounded up.
      expect(await lib.inverse(3)).to.equal(ONE / 3n);
      expect(await lib.inverse(3n * 2n ** 100n)).to.equal(ONE / (3n * 2n ** 100n));
      expect(await lib.inverse(6n)).to.equal(ONE / 6n + 1n);
    });

    it("rounds a half up and anything under it down, to nothing in the end", async function () {
      expect(await lib.inverse(2n * ONE)).to.equal(1n);
      expect(await lib.inverse(2n * ONE + 1n)).to.equal(0n);
      expect(await lib.inverse(2n * ONE - 1n)).to.equal(1n);
      expect(await lib.inverse(ethers.MaxUint256)).to.equal(0n);
    });

    it("returns zero for zero difficulty instead of reverting", async function () {
      expect(await lib.inverse(0)).to.equal(0n);
      expect(await index(ethers.parseEther("5"), 0n, 10n ** 9n)).to.equal(0n);
    });

    it("is 86400 * unit * reward * inverse / 2^160, to the nearest wei", async function () {
      const cases = [
        [ethers.parseEther("1.6384"), 2_300_000_000_000_000n, 10n ** 9n],
        [ethers.parseEther("5"), 216_000_000n, 1000n],
        [ethers.parseEther("2.048"), 13n * 10n ** 15n, 10n ** 6n],
        [1n, 7n, 1n],
      ];
      for (const [reward, difficulty, unit] of cases) {
        const inverse = nearest(ONE, difficulty);
        const expected = nearest(86_400n * unit * reward * inverse, ONE);
        expect(await lib.fromInverse(reward, inverse, unit)).to.equal(expected);
        expect(expected).to.equal(hashprice(reward, difficulty, unit));
        // Within a wei of the plain quotient.
        expect(expected).to.be.closeTo((86_400n * unit * reward) / difficulty, 1n);
      }
      // About 0.0615 ETC per GH/s per day at 2.3 PH difficulty.
      expect(await index(...cases[0])).to.be.closeTo(ethers.parseEther("0.0615"), ethers.parseEther("0.0001"));
    });

    it("rounds a half wei up and anything under it down", async function () {
      // 86400 * 2^152 / 2^160 = 337.5.
      expect(await lib.fromInverse(1, 1n << 152n, 1)).to.equal(338n);
      expect(await lib.fromInverse(1, (1n << 152n) - 1n, 1)).to.equal(337n);
      expect(await lib.fromInverse(1, (1n << 152n) + 1n, 1)).to.equal(338n);
    });

    it("equals blocksPerDay * reward / networkHashrate for any block time", async function () {
      // hashrate = difficulty / T and blocksPerDay = 86400 / T: T cancels.
      const reward = ethers.parseEther("2.048");
      const difficulty = 13n * 10n ** 15n;
      const unit = 10n ** 9n;
      const viaBlockTime = (T) => (((86_400n * reward) / T) * unit * T) / difficulty;
      const direct = await index(reward, difficulty, unit);
      for (const T of [10n, 13n, 15n]) {
        expect(direct).to.be.closeTo(viaBlockTime(T), direct / 10n ** 12n);
      }
    });

    it("halves when difficulty doubles and scales with the unit", async function () {
      const reward = ethers.parseEther("5");
      const a = await index(reward, 10n ** 15n, 10n ** 9n);
      expect(await index(reward, 2n * 10n ** 15n, 10n ** 9n)).to.be.closeTo(a / 2n, 1n);
      expect(await index(reward, 10n ** 15n, 10n ** 6n)).to.be.closeTo(a / 1000n, 1n);
    });

    it("is exact at a difficulty of one and does not overflow at the largest inputs", async function () {
      expect(await index(ethers.parseEther("5"), 1n, 10n ** 18n)).to.equal(86_400n * 10n ** 18n * 5n * WAD);
      // The mean of 256 readings of the largest inverse there is.
      expect(await lib.fromInverse(ethers.parseEther("5"), ONE, 10n ** 18n)).to.equal(86_400n * 10n ** 18n * 5n * WAD);
    });
  });
});

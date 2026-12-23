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

  describe("index", function () {
    it("is 86400 * unit * reward / difficulty", async function () {
      const reward = ethers.parseEther("1.6384");
      const difficulty = 2_300_000_000_000_000n;
      const unit = 10n ** 9n;
      const expected = (86_400n * unit * reward) / difficulty;
      expect(await lib.index(reward, difficulty, unit)).to.equal(expected);
      expect(expected).to.equal(hashprice(reward, difficulty, unit));
      // About 0.0615 ETC per GH/s per day at 2.3 PH difficulty.
      expect(expected).to.be.closeTo(ethers.parseEther("0.0615"), ethers.parseEther("0.0001"));
    });

    it("equals blocksPerDay * reward / networkHashrate for any block time", async function () {
      // hashrate = difficulty / T and blocksPerDay = 86400 / T: T cancels.
      const reward = ethers.parseEther("2.048");
      const difficulty = 13n * 10n ** 15n;
      const unit = 10n ** 9n;
      const viaBlockTime = (T) => (((86_400n * reward) / T) * unit * T) / difficulty;
      const direct = await lib.index(reward, difficulty, unit);
      for (const T of [10n, 13n, 15n]) {
        expect(direct).to.be.closeTo(viaBlockTime(T), direct / 10n ** 12n);
      }
    });

    it("halves when difficulty doubles and scales with the unit", async function () {
      const reward = ethers.parseEther("5");
      const a = await lib.index(reward, 10n ** 15n, 10n ** 9n);
      expect(await lib.index(reward, 2n * 10n ** 15n, 10n ** 9n)).to.equal(a / 2n);
      expect(await lib.index(reward, 10n ** 15n, 10n ** 6n)).to.equal(a / 1000n);
    });

    it("returns zero for zero difficulty instead of reverting", async function () {
      expect(await lib.index(ethers.parseEther("5"), 0, 10n ** 9n)).to.equal(0);
    });

    it("does not overflow at the largest inputs the contract accepts", async function () {
      expect(await lib.index(ethers.parseEther("5"), 1, 10n ** 18n)).to.equal(86_400n * 10n ** 18n * 5n * WAD);
    });
  });
});

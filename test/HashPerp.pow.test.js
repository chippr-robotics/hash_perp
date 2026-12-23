const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const { params, blockReward, hashprice } = require("./helpers");

// The production contract, not the harness: these tests drive the DIFFICULTY opcode itself.
// Hardhat runs post-merge rules, where opcode 0x44 returns the block's prevrandao, and lets a test
// set that value. On ETC the same opcode returns the proof-of-work difficulty.
describe("HashPerp on the DIFFICULTY opcode", function () {
  let snapshot;

  beforeEach(async function () {
    snapshot = await takeSnapshot();
  });

  afterEach(async function () {
    await snapshot.restore();
  });

  async function setDifficulty(value) {
    await network.provider.send("hardhat_setPrevRandao", [ethers.toBeHex(value, 32)]);
  }

  async function mixHashOf(blockNumber) {
    const block = await network.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blockNumber), false]);
    return BigInt(block.mixHash);
  }

  it("refuses to deploy where the opcode is a random beacon", async function () {
    const Factory = await ethers.getContractFactory("HashPerp");
    for (const beacon of [2n ** 128n, ethers.MaxUint256]) {
      await setDifficulty(beacon);
      await expect(Factory.deploy(params())).to.be.revertedWithCustomError(Factory, "NotProofOfWork");
    }
  });

  it("deploys at the largest difficulty it accepts", async function () {
    const largest = 2n ** 128n - 1n;
    await setDifficulty(largest);
    // With the largest unit the index is still above zero there.
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(params({ unitHashrate: 10n ** 18n }));
    expect(await perp.lastDifficulty()).to.equal(largest);
    const at = BigInt(await ethers.provider.getBlockNumber());
    const index = hashprice(blockReward(at, 5_000_000n), largest, 10n ** 18n);
    expect(index).to.be.gt(0n);
    expect(await perp.lastIndex()).to.equal(index);
  });

  it("refuses to deploy where the index would start at zero", async function () {
    const Factory = await ethers.getContractFactory("HashPerp");
    // A difficulty too large for the unit, and an era length that has already run the reward out.
    await setDifficulty(2n ** 128n - 1n);
    await expect(Factory.deploy(params())).to.be.revertedWithCustomError(Factory, "IndexUnavailable");
    await setDifficulty(3_000_000_000_000_000n);
    await expect(Factory.deploy(params({ eraLength: 1n }))).to.be.revertedWithCustomError(Factory, "IndexUnavailable");
    // The smallest index there is: one wei.
    const next = BigInt(await ethers.provider.getBlockNumber()) + 1n;
    await setDifficulty(86_400n * 10n ** 9n * blockReward(next, 5_000_000n));
    const perp = await Factory.deploy(params());
    expect(await perp.lastIndex()).to.equal(1n);
  });

  it("refuses to deploy at zero difficulty", async function () {
    await setDifficulty(0n);
    const Factory = await ethers.getContractFactory("HashPerp");
    await expect(Factory.deploy(params())).to.be.revertedWithCustomError(Factory, "NotProofOfWork");
  });

  it("starts from the opcode's value and follows it", async function () {
    const p = params();
    const first = 3_000_000_000_000_000n;
    await setDifficulty(first);
    const Factory = await ethers.getContractFactory("HashPerp");
    const perp = await Factory.deploy(p);
    await perp.waitForDeployment();
    const deployedAt = BigInt(perp.deploymentTransaction().blockNumber ?? (await ethers.provider.getBlockNumber()));
    expect(await mixHashOf(deployedAt)).to.equal(first);
    expect(await perp.lastDifficulty()).to.equal(first);
    expect(await perp.lastIndex()).to.equal(hashprice(blockReward(deployedAt, p.eraLength), first, p.unitHashrate));

    const second = 4_500_000_000_000_000n;
    await setDifficulty(second);
    await perp.poke(0);
    const block = BigInt(await ethers.provider.getBlockNumber());
    expect(await mixHashOf(block)).to.equal(second);
    expect(await perp.lastDifficulty()).to.equal(second);
    expect(await perp.lastIndex()).to.equal(hashprice(blockReward(block, p.eraLength), second, p.unitHashrate));
  });

  it("holds the index when the opcode reports zero after deployment", async function () {
    const first = 3_000_000_000_000_000n;
    await setDifficulty(first);
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(params());
    await perp.waitForDeployment();
    const index = await perp.lastIndex();
    await setDifficulty(0n);
    await perp.poke(0);
    expect(await perp.lastDifficulty()).to.equal(first);
    expect(await perp.lastIndex()).to.equal(index);
    expect((await perp.getMarket()).difficulty).to.equal(first);
  });

  it("runs a request through its notice on the opcode's own difficulty", async function () {
    const [alice, bob, keeper] = await ethers.getSigners();
    const first = 3_000_000_000_000_000n;
    const p = params({ fundingK: 0n, executionBounty: 10n ** 15n });
    await setDifficulty(first);
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(p);
    await perp.waitForDeployment();
    const index = await perp.lastIndex();
    const size = 10n ** 18n;
    const margin = 2n * index;
    // Hardhat derives each block's value from the last, so it is set again before every block.
    await setDifficulty(first);
    await perp.connect(alice).requestOpen(true, size, margin, { value: margin + p.executionBounty });
    await setDifficulty(first);
    await perp.connect(bob).requestOpen(false, size, margin, { value: margin + p.executionBounty });
    for (let i = 0n; i < p.noticeBlocks; i++) {
      await setDifficulty(first);
      await network.provider.send("evm_mine", []);
    }
    await setDifficulty(first);
    await perp.connect(keeper).poke(2);
    expect((await perp.getMarket()).longOpenInterest).to.equal(size);
    expect((await perp.getMarket()).shortOpenInterest).to.equal(size);

    // Difficulty falls by a quarter: the index rises by a third, and the long is paid by the short.
    const second = (first * 3n) / 4n;
    await setDifficulty(second);
    await perp.connect(keeper).poke(0);
    const block = BigInt(await ethers.provider.getBlockNumber());
    const moved = hashprice(blockReward(block, p.eraLength), second, p.unitHashrate);
    expect(await perp.lastIndex()).to.equal(moved);
    expect(await perp.previewEquity(1)).to.equal(margin + (moved - index));
    expect(await perp.previewEquity(2)).to.equal(margin - (moved - index));
    expect(await perp.marginBalance(keeper.address)).to.equal(2n * p.executionBounty);
  });
});

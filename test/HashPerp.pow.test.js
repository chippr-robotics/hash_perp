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
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(params());
    expect(await perp.emaDifficulty()).to.equal(largest);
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
    expect(await perp.emaDifficulty()).to.equal(first);
    expect(await perp.lastIndex()).to.equal(hashprice(blockReward(deployedAt, p.eraLength), first, p.unitHashrate));

    const second = 4_500_000_000_000_000n;
    await setDifficulty(second);
    await perp.poke();
    const block = BigInt(await ethers.provider.getBlockNumber());
    expect(await mixHashOf(block)).to.equal(second);
    // The window is one block, so the average is the opcode's value.
    expect(await perp.emaDifficulty()).to.equal(second);
    expect(await perp.lastIndex()).to.equal(hashprice(blockReward(block, p.eraLength), second, p.unitHashrate));
  });

  it("holds the average when the opcode reports zero after deployment", async function () {
    const first = 3_000_000_000_000_000n;
    await setDifficulty(first);
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(params());
    await perp.waitForDeployment();
    await setDifficulty(0n);
    await perp.poke();
    expect(await perp.emaDifficulty()).to.equal(first);
  });
});

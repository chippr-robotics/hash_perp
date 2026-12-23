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
    expect(await perp.emaDifficulty()).to.equal(largest);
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

  it("charges no lead when the opcode reports zero", async function () {
    const [alice, bob, carol] = await ethers.getSigners();
    const first = 3_000_000_000_000_000n;
    await setDifficulty(first);
    const p = params({ feeRatio: 10n ** 16n, emaWindowBlocks: 270n });
    const perp = await (await ethers.getContractFactory("HashPerp")).deploy(p);
    await perp.waitForDeployment();
    const size = 10n ** 18n;
    const index = await perp.lastIndex();
    const up = (a, b) => (a + b - 1n) / b;
    const flatOn = (exposure, at) => up(up(exposure * at, 10n ** 18n) * p.feeRatio, 10n ** 18n);
    const flatAt = (at) => flatOn(size, at);
    const value = 4n * index;
    const eventOf = async (tx, name) => {
      const receipt = await (await tx).wait();
      return receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l?.name === name).args;
    };
    // Hardhat derives each block's value from the last, so it is set again before every block.
    await setDifficulty(first);
    await perp.connect(alice).openPosition(true, size, 2n * index, 0, ethers.MaxUint256, 0, { value });

    // With a difficulty to read, a short that arrives when the index is about to fall pays for
    // the fall: at twice the difficulty the index would be half.
    await setDifficulty(first * 2n);
    const withLead = await eventOf(
      perp.connect(bob).openPosition(false, size, 2n * index, 0, ethers.MaxUint256, ethers.MaxUint256, { value }),
      "PositionOpened",
    );
    const fallen = await perp.lastIndex();
    expect(withLead.feeToLongs).to.equal(flatAt(fallen) + (fallen - index / 2n));

    // With none there is nothing to measure the lead against, and the flat fee stands: for a
    // short entering, which would otherwise be charged the whole index, and for a long leaving.
    await setDifficulty(0n);
    const entering = await eventOf(
      perp.connect(carol).openPosition(false, size, 2n * index, 0, ethers.MaxUint256, ethers.MaxUint256, { value }),
      "PositionOpened",
    );
    expect(await perp.lastIndex()).to.equal(fallen);
    // Carol takes half of Bob's unit of the match.
    expect([entering.feeToLongs, entering.feeToShorts]).to.deep.equal([0n, flatOn(size / 2n, fallen)]);
    await setDifficulty(0n);
    const leaving = await eventOf(perp.connect(alice).closePosition(1, 0), "PositionClosed");
    expect([leaving.feeToLongs, leaving.feeToShorts]).to.deep.equal([0n, flatAt(fallen)]);
  });
});

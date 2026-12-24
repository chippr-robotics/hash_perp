const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const {
  DEFAULT_FACTORY,
  DEFAULT_SALT_LABEL,
  FACTORY_RUNTIME_CODE,
  FACTORY_CREATION_CODE,
  PARAM_KEYS,
  loadParams,
  checkParams,
  requestPrice,
  resolveSalt,
  plan,
} = require("../scripts/deploy/create2");
const { inverseOf } = require("./helpers");

describe("CREATE2 deployment", function () {
  let snapshot;

  beforeEach(async function () {
    snapshot = await takeSnapshot();
  });

  afterEach(async function () {
    await snapshot.restore();
  });

  for (const name of ["mordor", "etc"]) {
    it(`has a complete, valid parameter file for ${name}`, async function () {
      const params = loadParams(name);
      expect(Object.keys(params)).to.deep.equal(PARAM_KEYS);
      // The constructor accepts them.
      const perp = await (await ethers.getContractFactory("HashPerpHarness")).deploy(params);
      expect(await perp.ERA_LENGTH()).to.equal(name === "mordor" ? 2_000_000n : 5_000_000n);
      expect(await perp.UNIT_HASHRATE()).to.equal(name === "mordor" ? 10n ** 3n : 10n ** 9n);
      // About a day on ETC; about an hour on Mordor, where the deployment is a functional test.
      expect(await perp.NOTICE_BLOCKS()).to.equal(name === "mordor" ? 300n : 13_200n);
      // The notice is two of the index's windows or more.
      const window = (await perp.READING_BLOCKS()) * (await perp.WINDOW_READINGS());
      expect(window).to.equal(name === "mordor" ? 150n : 6_400n);
      expect(window * 2n).to.be.lte(await perp.NOTICE_BLOCKS());
      expect(await perp.MIN_READINGS()).to.equal(name === "mordor" ? 3n : 24n);
      expect(await perp.EXECUTION_BOUNTY()).to.equal(name === "mordor" ? 10n ** 15n : 2n * 10n ** 15n);
      // A reading is paid for, and a request pays for those of its notice and of one window:
      // 98 buckets on ETC, 45 on Mordor.
      expect(await perp.READING_BOUNTY()).to.equal(name === "mordor" ? 2n * 10n ** 13n : 3n * 10n ** 14n);
      expect(await perp.REQUEST_PRICE()).to.equal(
        name === "mordor" ? 10n ** 15n + 45n * 2n * 10n ** 13n : 2n * 10n ** 15n + 98n * 3n * 10n ** 14n,
      );
      expect(await perp.REQUEST_PRICE()).to.equal(requestPrice(params));
    });
  }

  it("refuses parameters that pass the constructor and make a market nobody should use", function () {
    const good = loadParams("etc");
    expect(checkParams(good)).to.deep.equal([]);
    const cases = {
      "noticeBlocks is below 100": { noticeBlocks: 99n, readingBlocks: 4n, windowReadings: 8n, minReadings: 2n },
      "noticeBlocks is below twice the index window": { noticeBlocks: 2n * 200n * 32n - 1n },
      "the index window holds fewer than 8 readings": { windowReadings: 7n, minReadings: 5n },
      "minReadings is below 2": { minReadings: 1n },
      "minNotional is below 0.01 coin": {
        minNotional: 10n ** 16n - 1n,
        executionBounty: 10n ** 14n,
        readingBounty: 10n ** 12n,
      },
      "the close-out margin is above half of maintenance": {
        closeoutMarginRatio: good.maintenanceMarginRatio / 2n + 1n,
      },
      "the close-out margin is below twice the penalty": {
        closeoutMarginRatio: good.liquidationPenaltyRatio * 2n - 1n,
      },
      "initial margin is below notional: a short's loss is unbounded": { initialMarginRatio: 10n ** 18n - 1n },
      "the liquidation penalty is below 0.1%": { liquidationPenaltyRatio: 10n ** 15n - 1n },
      "maintenance margin is below 1% of notional": {
        maintenanceMarginRatio: 10n ** 16n - 1n,
        closeoutMarginRatio: 4n * 10n ** 15n,
        liquidationPenaltyRatio: 10n ** 15n,
      },
      "fundingIntervalBlocks is below 100": { fundingIntervalBlocks: 99n },
      "fundingCap is above 10% per interval": { fundingCap: 10n ** 17n + 1n },
      "executionBounty is zero": { executionBounty: 0n },
      "readingBounty is zero": { readingBounty: 0n },
      "the price of a request is above a tenth of minNotional": {
        executionBounty: good.minNotional / 10n - 98n * good.readingBounty + 1n,
      },
    };
    for (const [problem, overrides] of Object.entries(cases)) {
      expect(checkParams({ ...good, ...overrides }), problem).to.deep.equal([problem]);
    }
    // At the limits themselves there is nothing to report.
    expect(
      checkParams({
        ...good,
        noticeBlocks: 100n,
        readingBlocks: 6n,
        windowReadings: 8n,
        minReadings: 2n,
        minNotional: 10n ** 16n,
        // 100 blocks of notice in buckets of 6, and a window of 8: 24 readings.
        executionBounty: 10n ** 15n - 24n * 10n ** 13n,
        readingBounty: 10n ** 13n,
        closeoutMarginRatio: good.maintenanceMarginRatio / 2n,
        liquidationPenaltyRatio: good.maintenanceMarginRatio / 4n,
        initialMarginRatio: 10n ** 18n,
        fundingIntervalBlocks: 100n,
        fundingCap: 10n ** 17n,
      }),
    ).to.deep.equal([]);
    expect(
      checkParams({
        ...good,
        maintenanceMarginRatio: 10n ** 16n,
        closeoutMarginRatio: 5n * 10n ** 15n,
        liquidationPenaltyRatio: 10n ** 15n,
        executionBounty: 1n,
      }),
    ).to.deep.equal([]);
  });

  it("rejects a parameter file that is missing", function () {
    expect(() => loadParams("nowhere")).to.throw(/No parameter file/);
  });

  it("hashes a text salt and passes a 32-byte salt through", function () {
    expect(resolveSalt(ethers, undefined)).to.equal(ethers.id(DEFAULT_SALT_LABEL));
    expect(resolveSalt(ethers, "another")).to.equal(ethers.id("another"));
    const raw = ethers.id("raw");
    expect(resolveSalt(ethers, raw)).to.equal(raw);
  });

  it("deploys to the planned address through the deterministic deployment proxy", async function () {
    const params = loadParams("mordor");
    const salt = resolveSalt(ethers, undefined);
    const p = await plan(ethers, { params, factory: DEFAULT_FACTORY, salt });

    await network.provider.send("hardhat_setCode", [DEFAULT_FACTORY, FACTORY_RUNTIME_CODE]);
    await network.provider.send("hardhat_setPrevRandao", [ethers.toBeHex(3_000_000_000n, 32)]);
    const [deployer] = await ethers.getSigners();
    expect(await ethers.provider.getCode(p.address)).to.equal("0x");
    await (await deployer.sendTransaction({ to: DEFAULT_FACTORY, data: ethers.concat([salt, p.initCode]) })).wait();

    const perp = await ethers.getContractAt("HashPerp", p.address);
    expect(await ethers.provider.getCode(p.address)).to.not.equal("0x");
    const stored = await perp.getParams();
    for (const key of PARAM_KEYS) expect(stored[key], key).to.equal(params[key]);
    expect(await perp.lastInverse()).to.equal(inverseOf(3_000_000_000n));
  });

  it("gives a different address for a different salt, factory or parameter", async function () {
    const params = loadParams("mordor");
    const salt = resolveSalt(ethers, undefined);
    const base = await plan(ethers, { params, factory: DEFAULT_FACTORY, salt });
    const again = await plan(ethers, { params, factory: DEFAULT_FACTORY, salt });
    expect(again.address).to.equal(base.address);

    const otherSalt = await plan(ethers, { params, factory: DEFAULT_FACTORY, salt: ethers.id("other") });
    const otherFactory = await plan(ethers, { params, factory: ethers.ZeroAddress.replace(/0$/, "1"), salt });
    const otherParams = await plan(ethers, {
      params: { ...params, minNotional: params.minNotional + 1n },
      factory: DEFAULT_FACTORY,
      salt,
    });
    expect(new Set([base.address, otherSalt.address, otherFactory.address, otherParams.address]).size).to.equal(4);
  });

  it("carries a factory creation code that installs the proxy's runtime code", async function () {
    const [deployer] = await ethers.getSigners();
    const receipt = await (await deployer.sendTransaction({ data: FACTORY_CREATION_CODE })).wait();
    expect(await ethers.provider.getCode(receipt.contractAddress)).to.equal(FACTORY_RUNTIME_CODE);
  });
});

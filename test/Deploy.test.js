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
  resolveSalt,
  plan,
} = require("../scripts/deploy/create2");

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
    });
  }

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
    expect(await perp.emaDifficulty()).to.equal(3_000_000_000n);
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

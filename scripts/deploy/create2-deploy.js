// Deploys HashPerp through a CREATE2 factory, so the address is fixed by the bytecode, the
// constructor parameters and the salt, and is known before anything is sent.
//
//   npx hardhat run scripts/deploy/create2-deploy.js                    # print the plan, send nothing
//   npx hardhat run scripts/deploy/create2-deploy.js --network mordor   # deploy
//
// Environment:
//   DEPLOYER_PRIVATE_KEY  account that pays for the deployment (read by hardhat.config.js)
//   HASHPERP_PARAMS       parameter file name under scripts/deploy/params (default: the network name,
//                         or "mordor" on the in-process network)
//   CREATE2_SALT          32-byte hex, or any text to be hashed (default: "chippr.hash-perp.v0.3.0")
//   CREATE2_FACTORY       factory address (default: Arachnid's deterministic deployment proxy)
//   DEPLOY_FACTORY=1      deploy a copy of that proxy first when the chain has none at CREATE2_FACTORY.
//                         The copy's address depends on the deployer, so the HashPerp address will too.
//   DRY_RUN=1             on a live network: print the plan and the chain checks, send nothing
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const hre = require("hardhat");
const { DEFAULT_FACTORY, FACTORY_CREATION_CODE, loadParams, requestPrice, resolveSalt, plan } = require("./create2");

const root = path.resolve(__dirname, "..", "..");

function unitLabel(unitHashrate) {
  return (
    { 1000: "kH/s", 1000000: "MH/s", 1000000000: "GH/s", 1000000000000: "TH/s" }[Number(unitHashrate)] ??
    `${unitHashrate} H/s`
  );
}

/** ECIP-1017 reward and the index the contract would start at, from the latest block header. */
async function chainCheck(ethers, params) {
  const block = await ethers.provider.send("eth_getBlockByNumber", ["latest", false]);
  const number = BigInt(block.number);
  const difficulty = BigInt(block.difficulty);
  const era = number === 0n ? 0n : (number - 1n) / params.eraLength;
  const reward = (5n * 10n ** 18n * 4n ** era) / 5n ** era;
  const index = difficulty === 0n ? 0n : (86_400n * params.unitHashrate * reward) / difficulty;
  // What one side can hold at its limit, in coin and in block rewards. The second is what to
  // weigh against a miner's cost of moving the index (docs/security.md, trust assumptions).
  const capNotional = (params.maxOpenInterest * index) / 10n ** 18n;
  // The index's window and the notice in hours, at the chain's block time over the last notice.
  // The window is there to average out the day, so on a chain meant to hold value it has to be
  // a day long.
  const windowBlocks = params.readingBlocks * params.windowReadings;
  let blockSeconds = null;
  if (number > params.noticeBlocks) {
    const past = await ethers.provider.send("eth_getBlockByNumber", [
      ethers.toQuantity(number - params.noticeBlocks),
      false,
    ]);
    blockSeconds = Number(BigInt(block.timestamp) - BigInt(past.timestamp)) / Number(params.noticeBlocks);
  }
  const hours = (blocks) => (blockSeconds === null ? null : (Number(blocks) * blockSeconds) / 3600);
  return {
    number,
    difficulty,
    era,
    reward,
    index,
    blockSeconds,
    windowBlocks,
    windowHours: hours(windowBlocks),
    noticeHours: hours(params.noticeBlocks),
    readyHours: hours(params.readingBlocks * (params.minReadings - 1n)),
    capNotional,
    capInRewards: capNotional / reward,
    proofOfWork: difficulty > 0n && difficulty < 2n ** 128n,
  };
}

async function main() {
  const { ethers, network } = hre;
  const live = network.name !== "hardhat";
  const paramsName = process.env.HASHPERP_PARAMS || (live ? network.name : "mordor");
  const params = loadParams(paramsName);
  const salt = resolveSalt(ethers, process.env.CREATE2_SALT);
  let factory = process.env.CREATE2_FACTORY || DEFAULT_FACTORY;

  let p = await plan(ethers, { params, factory, salt });
  console.log(`Network          ${network.name}`);
  console.log(`Parameters       scripts/deploy/params/${paramsName}.json`);
  for (const [key, value] of Object.entries(params)) console.log(`  ${key.padEnd(24)} ${value}`);
  console.log(`Factory          ${p.factory}`);
  console.log(`Salt             ${p.salt}`);
  console.log(`Init code hash   ${p.initCodeHash}`);
  console.log(`HashPerp address ${p.address}`);

  if (!live) {
    console.log("\nNo network given: nothing was sent. Add --network mordor to deploy.");
    return p;
  }

  const check = await chainCheck(ethers, params);
  console.log(`\nLatest block     ${check.number} (era ${check.era}, reward ${ethers.formatEther(check.reward)})`);
  console.log(`Difficulty       ${check.difficulty}`);
  console.log(
    `This block       ${ethers.formatEther(check.index)} per ${unitLabel(params.unitHashrate)} per day ` +
      "(the index is the mean of such figures over its window)",
  );
  if (check.blockSeconds !== null) {
    const h = (x) => `${x.toFixed(1)} hours`;
    console.log(`Block time       ${check.blockSeconds.toFixed(2)} s over the last ${params.noticeBlocks} blocks`);
    console.log(
      `Index window     ${check.windowBlocks} blocks, ${h(check.windowHours)}: ${params.windowReadings} readings, ` +
        `one for each ${params.readingBlocks} blocks`,
    );
    console.log(`Notice           ${params.noticeBlocks} blocks, ${h(check.noticeHours)}`);
    console.log(
      `A request costs  ${ethers.formatEther(requestPrice(params))} at most: ${ethers.formatEther(params.executionBounty)} ` +
        `to whoever executes it, and what the pot is short of ${ethers.formatEther(params.readingBounty)} for each of the ` +
        `${params.noticeBlocks / params.readingBlocks + params.windowReadings} readings of a notice and one window`,
    );
    console.log(
      `First index      once ${params.minReadings} buckets have been called in: ${h(check.readyHours)} after ` +
        "deployment at the earliest. Nothing can be opened before.",
    );
    if (Math.abs(check.windowHours - 24) > 1.2) {
      console.log(
        "WARNING: the index's window is more than 5% off 24 hours at this block time. An index over such a " +
          "window carries the hour of the day (docs/mechanism.md, section 1). Acceptable for a functional " +
          "test only.",
      );
    }
  }
  if (!check.proofOfWork) {
    throw new Error(
      "The latest block's difficulty is zero or not a proof-of-work value. The constructor would revert.",
    );
  }
  if (check.index === 0n) {
    throw new Error("The index rounds to zero with these parameters. Raise unitHashrate.");
  }
  console.log(
    `Limit per side   ${ethers.formatEther(check.capNotional)} of notional at that index, ` +
      `about ${check.capInRewards} block rewards`,
  );
  if (check.capNotional < 10n * params.minNotional) {
    throw new Error(
      "maxOpenInterest holds fewer than ten positions of the smallest size at this index. Nobody could open one.",
    );
  }
  if (check.capInRewards > 500n) {
    console.log(
      "WARNING: a side can hold more than 500 block rewards of notional. Above roughly a window's worth " +
        `(${check.windowBlocks}) a miner is paid to pause hashrate before its own close (docs/security.md). ` +
        "Lower maxOpenInterest.",
    );
  }

  const existing = await ethers.provider.getCode(p.address);
  if (existing !== "0x") {
    console.log("\nAlready deployed at that address. Recording it.");
    return record(p, params, paramsName, null);
  }
  const factoryExists = (await ethers.provider.getCode(factory)) !== "0x";
  console.log(`Factory code     ${factoryExists ? "present" : "ABSENT on this chain"}`);
  if (process.env.DRY_RUN) {
    if (!factoryExists) {
      console.log("Set CREATE2_FACTORY to an existing proxy, or DEPLOY_FACTORY=1 (which changes the address above).");
    }
    console.log("\nDRY_RUN set: nothing was sent.");
    return p;
  }

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer account. Set DEPLOYER_PRIVATE_KEY.");
  console.log(
    `Deployer         ${deployer.address} (${ethers.formatEther(await ethers.provider.getBalance(deployer.address))})`,
  );

  if (!factoryExists) {
    if (!process.env.DEPLOY_FACTORY) {
      throw new Error(
        `No CREATE2 factory at ${factory} on ${network.name}. Set CREATE2_FACTORY to one that takes ` +
          "`salt ++ initCode`, or set DEPLOY_FACTORY=1 to deploy a copy of the proxy from this account.",
      );
    }
    const tx = await deployer.sendTransaction({ data: FACTORY_CREATION_CODE });
    const receipt = await tx.wait();
    factory = receipt.contractAddress;
    p = await plan(ethers, { params, factory, salt });
    console.log(`Deployed a factory at ${factory}. HashPerp address is now ${p.address}`);
  }

  const tx = await deployer.sendTransaction({ to: factory, data: ethers.concat([salt, p.initCode]) });
  console.log(`\nSent ${tx.hash}`);
  const receipt = await tx.wait();
  if ((await ethers.provider.getCode(p.address)) === "0x") {
    throw new Error(`Transaction ${tx.hash} was mined but there is no code at ${p.address}.`);
  }
  console.log(`Deployed in block ${receipt.blockNumber}, gas used ${receipt.gasUsed}`);
  return record(p, params, paramsName, receipt);
}

/** The parsed file, or undefined if it does not exist. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function record(p, params, paramsName, receipt) {
  const { network, config } = hre;
  const file = path.join(root, "deployments", `${network.name}.json`);
  const previous = readJson(file) ?? {};
  const sameAddress = previous.address === p.address;
  const compiler = config.solidity.compilers[0];
  const deployment = {
    network: network.name,
    chainId: network.config.chainId,
    address: p.address,
    deployedAtBlock: receipt ? receipt.blockNumber : sameAddress ? previous.deployedAtBlock : null,
    transactionHash: receipt ? receipt.hash : sameAddress ? previous.transactionHash : null,
    factory: p.factory,
    salt: p.salt,
    initCodeHash: p.initCodeHash,
    paramsFile: `scripts/deploy/params/${paramsName}.json`,
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v.toString()])),
    compiler: {
      version: compiler.version,
      evmVersion: compiler.settings.evmVersion,
      optimizerRuns: compiler.settings.optimizer.runs,
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`Wrote ${path.relative(root, file)}`);
  execFileSync(process.execPath, [path.join(root, "scripts", "utils", "sync-frontend-contracts.js")], {
    stdio: "inherit",
  });
  console.log(
    `\nVerify the source:\n  HASHPERP_PARAMS=${paramsName} npx hardhat verify --network ${network.name} ` +
      `--constructor-args scripts/deploy/constructor-args.js ${p.address}`,
  );
  return { ...p, deployment };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main, chainCheck };

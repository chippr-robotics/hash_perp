// Deploys the test harness (HashPerp with a settable difficulty) to a local Hardhat node and records
// the address where the frontend's local mode looks for it. Development and end-to-end tests only.
//
//   npx hardhat node
//   npx hardhat run scripts/dev/deploy-local.js --network localhost
//   cd frontend && VITE_CHAIN=local npm run dev
const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");

// Mordor's parameters, with a notice short enough to wait out by hand: on a local chain a block is
// made per transaction, so five blocks are five transactions or one `hardhat_mine`.
const LOCAL_NOTICE_BLOCKS = 5;
const params = { ...require("../deploy/params/mordor.json"), noticeBlocks: String(LOCAL_NOTICE_BLOCKS) };

// With the era-0 reward of 5 coins and a unit of 1 kH/s this difficulty puts the index at exactly 2.
const LOCAL_DIFFICULTY = 216_000_000n;
// Blocks made one at a time after deployment, so the chart has a history to read.
const HISTORY_BLOCKS = 64;

async function main() {
  if (hre.network.config.chainId !== undefined && hre.network.config.chainId !== 31337) {
    throw new Error("deploy-local.js deploys a test harness and only runs against a local Hardhat node.");
  }

  const factory = await hre.ethers.getContractFactory("HashPerpHarness");
  const perp = await factory.deploy(params);
  await perp.waitForDeployment();
  const address = await perp.getAddress();
  const deployedAtBlock = await hre.ethers.provider.getBlockNumber();

  // The index is the block's own difficulty, so setting it is all there is to do. The blocks after
  // it are mined one at a time: Hardhat keeps no queryable state for blocks made in bulk by
  // hardhat_mine, and the frontend's chart reads the contract at past blocks.
  await (await perp.setDifficulty(LOCAL_DIFFICULTY)).wait();
  for (let i = 0; i < HISTORY_BLOCKS; i++) await hre.network.provider.send("evm_mine");
  await (await perp.poke(0)).wait();

  const out = path.resolve(__dirname, "..", "..", "frontend", "src", "contracts", "deployments.local.json");
  fs.writeFileSync(out, `${JSON.stringify({ 31337: { network: "localhost", address, deployedAtBlock } }, null, 2)}\n`);

  console.log(`HashPerpHarness deployed at ${address} (block ${deployedAtBlock})`);
  console.log(`Index: ${hre.ethers.formatEther(await perp.getIndex())} per unit per day`);
  console.log(`Notice: ${LOCAL_NOTICE_BLOCKS} blocks`);
  console.log(`Wrote ${path.relative(process.cwd(), out)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

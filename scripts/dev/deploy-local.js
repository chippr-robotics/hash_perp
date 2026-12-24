// Deploys the test harness (HashPerp with a settable difficulty) to a local Hardhat node and records
// the address where the frontend's local mode looks for it. Development and end-to-end tests only.
//
//   npx hardhat node
//   npx hardhat run scripts/dev/deploy-local.js --network localhost
//   cd frontend && VITE_CHAIN=local npm run dev
const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");

// Mordor's parameters, with a notice and a window short enough to work through by hand: on a local
// chain a block is made per transaction, so eight blocks are eight transactions or one
// `hardhat_mine`. The index is the mean of the readings in a window, and the contract requires the
// window to fit inside the notice, so Mordor's window of 15 buckets of 10 blocks cannot be kept
// with a notice of eight. Here a bucket is two blocks and the window four of them, eight blocks,
// and two readings are enough for an index. A bucket of two blocks, not one, keeps "this bucket
// already has its reading" a state the page can be seen in.
const LOCAL = { noticeBlocks: 8, readingBlocks: 2, windowReadings: 4, minReadings: 2 };
const params = {
  ...require("../deploy/params/mordor.json"),
  ...Object.fromEntries(Object.entries(LOCAL).map(([key, value]) => [key, String(value)])),
};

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

  // The contract takes its first reading when it is deployed, at the harness's default difficulty.
  // Every block after this one carries a call, so every bucket gets a reading at the difficulty set
  // here; after four buckets the first reading has left the window, and the index, their mean, is
  // exactly the round value above. The calls are `poke(0)`, which takes a reading and does nothing
  // else. The blocks are made one at a time, one per call: Hardhat keeps no queryable state for
  // blocks made in bulk by hardhat_mine, and the frontend's chart reads the contract at past blocks.
  await (await perp.setDifficulty(LOCAL_DIFFICULTY)).wait();
  for (let i = 0; i < HISTORY_BLOCKS; i++) await (await perp.poke(0)).wait();

  const market = await perp.getMarket();
  const [executionBounty, readingBounty, requestPrice] = await Promise.all([
    perp.EXECUTION_BOUNTY(),
    perp.READING_BOUNTY(),
    perp.REQUEST_PRICE(),
  ]);
  if (!market.ready || market.readings !== BigInt(LOCAL.windowReadings)) {
    throw new Error(
      `the window holds ${market.readings} readings after ${HISTORY_BLOCKS} blocks; expected ${LOCAL.windowReadings} and an index`,
    );
  }

  const out = path.resolve(__dirname, "..", "..", "frontend", "src", "contracts", "deployments.local.json");
  fs.writeFileSync(out, `${JSON.stringify({ 31337: { network: "localhost", address, deployedAtBlock } }, null, 2)}\n`);

  console.log(`HashPerpHarness deployed at ${address} (block ${deployedAtBlock})`);
  console.log(`Index: ${hre.ethers.formatEther(await perp.getIndex())} per unit per day`);
  console.log(
    `Notice: ${LOCAL.noticeBlocks} blocks. Window: ${LOCAL.windowReadings} buckets of ${LOCAL.readingBlocks} blocks, ${market.readings} readings in it, ${LOCAL.minReadings} needed`,
  );
  // A request tops the readings pot up to a reading for each bucket of its notice and of one
  // window more, so that is the most it costs besides its execution bounty.
  console.log(
    `Price of a request, at most: ${hre.ethers.formatEther(requestPrice)} = execution bounty ${hre.ethers.formatEther(executionBounty)} + a full readings pot, ${LOCAL.noticeBlocks / LOCAL.readingBlocks + LOCAL.windowReadings} readings at ${hre.ethers.formatEther(readingBounty)}. Now: ${hre.ethers.formatEther(market.requestPrice)}. Readings pot: ${hre.ethers.formatEther(market.readingPot)}; requests top it up and fundReadings adds to it`,
  );
  console.log(`Wrote ${path.relative(process.cwd(), out)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

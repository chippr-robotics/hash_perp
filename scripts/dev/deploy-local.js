// Deploys the test harness (HashPerp with a settable difficulty) to a local Hardhat node and records
// the address where the frontend's local mode looks for it. Development and end-to-end tests only.
//
//   npx hardhat node
//   npx hardhat run scripts/dev/deploy-local.js --network localhost
//   cd frontend && VITE_CHAIN=local npm run dev
const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");

const params = require("../deploy/params/mordor.json");

// With the era-0 reward of 5 coins and a unit of 1 kH/s this difficulty puts the index at exactly 2.
const LOCAL_DIFFICULTY = 216_000_000n;

const distance = (ema) => (ema > LOCAL_DIFFICULTY ? ema - LOCAL_DIFFICULTY : LOCAL_DIFFICULTY - ema);

async function main() {
  if (hre.network.config.chainId !== undefined && hre.network.config.chainId !== 31337) {
    throw new Error("deploy-local.js deploys a test harness and only runs against a local Hardhat node.");
  }

  const factory = await hre.ethers.getContractFactory("HashPerpHarness");
  const perp = await factory.deploy(params);
  await perp.waitForDeployment();
  const address = await perp.getAddress();
  const deployedAtBlock = await hre.ethers.provider.getBlockNumber();

  // Let the moving average settle on the local difficulty before anyone trades. One call moves
  // the average by what `emaSampleCapBlocks` blocks would have, however long the gap, so this
  // takes a few hundred calls that far apart; the blocks between them are made in bulk.
  await (await perp.setDifficulty(LOCAL_DIFFICULTY)).wait();
  const gap = hre.ethers.toQuantity(BigInt(params.emaSampleCapBlocks) - 1n);
  let calls = 0;
  for (let ema = await perp.emaDifficulty(); distance(ema) > 16n; ema = await perp.emaDifficulty()) {
    if (++calls > 2000) throw new Error("the moving average has not settled");
    await hre.network.provider.send("hardhat_mine", [gap]);
    await (await perp.poke()).wait();
  }
  // Rounding stops the average a few units short. One sample chosen for the purpose lands it
  // exactly: the harness's difficulty is set, and two blocks later the average moves by
  // `floor((ema - sample) * weight)`, which is made to equal what is left.
  const ema = await perp.emaDifficulty();
  if (ema !== LOCAL_DIFFICULTY) {
    const WAD = 10n ** 18n;
    const base = WAD - WAD / BigInt(params.emaWindowBlocks);
    const weight = WAD - (base * base) / WAD;
    const reach = (distance(ema) * WAD + weight - 1n) / weight;
    await (await perp.setDifficulty(ema > LOCAL_DIFFICULTY ? ema - reach : ema + reach)).wait();
    await (await perp.poke()).wait();
    await (await perp.setDifficulty(LOCAL_DIFFICULTY)).wait();
  }
  if ((await perp.emaDifficulty()) !== LOCAL_DIFFICULTY)
    throw new Error("the moving average did not land on the local difficulty");
  // The last window is mined one block at a time: Hardhat keeps no queryable state for blocks
  // made in bulk by hardhat_mine, and the frontend's chart reads the contract at past blocks.
  for (let i = 0; i <= Number(params.emaWindowBlocks); i++) await hre.network.provider.send("evm_mine");
  await (await perp.poke()).wait();

  const out = path.resolve(__dirname, "..", "..", "frontend", "src", "contracts", "deployments.local.json");
  fs.writeFileSync(out, `${JSON.stringify({ 31337: { network: "localhost", address, deployedAtBlock } }, null, 2)}\n`);

  console.log(`HashPerpHarness deployed at ${address} (block ${deployedAtBlock})`);
  console.log(`Index: ${hre.ethers.formatEther(await perp.getIndex())} per unit per day`);
  console.log(`Wrote ${path.relative(process.cwd(), out)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

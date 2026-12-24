// CREATE2 helpers shared by the deploy script and its test.
const fs = require("node:fs");
const path = require("node:path");

// Arachnid's deterministic deployment proxy. Calldata is `salt (32 bytes) ++ initCode`; it returns
// the 20-byte address it created. https://github.com/Arachnid/deterministic-deployment-proxy
const DEFAULT_FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const FACTORY_RUNTIME_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const FACTORY_CREATION_CODE = `0x604580600e600039806000f350fe${FACTORY_RUNTIME_CODE.slice(2)}`;

const DEFAULT_SALT_LABEL = "chippr.hash-perp.v0.4.0";

// In the order of the contract's `Params` struct.
const PARAM_KEYS = [
  "eraLength",
  "unitHashrate",
  "noticeBlocks",
  "readingBlocks",
  "windowReadings",
  "minReadings",
  "fundingIntervalBlocks",
  "initialMarginRatio",
  "maintenanceMarginRatio",
  "closeoutMarginRatio",
  "liquidationPenaltyRatio",
  "premiumScale",
  "fundingK",
  "fundingCap",
  "minNotional",
  "maxOpenInterest",
  "executionBounty",
  "readingBounty",
];

/** Reads scripts/deploy/params/<name>.json and returns the constructor struct as bigints. */
function loadParams(name) {
  const file = path.join(__dirname, "params", `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`No parameter file for "${name}" at ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const missing = PARAM_KEYS.filter((k) => raw[k] === undefined);
  const extra = Object.keys(raw).filter((k) => !PARAM_KEYS.includes(k));
  if (missing.length || extra.length) {
    throw new Error(`${file}: missing [${missing.join(", ")}], unknown [${extra.join(", ")}]`);
  }
  const params = Object.fromEntries(PARAM_KEYS.map((k) => [k, BigInt(raw[k])]));
  const problems = checkParams(params);
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return params;
}

const WAD = 10n ** 18n;

/**
 * What a parameter set must satisfy before it is deployed, beyond what the constructor enforces.
 * The constructor refuses values that break the contract's arithmetic; these refuse values that
 * make a market nobody should use. Returns the problems found.
 */
function checkParams(p) {
  const problems = [];
  // The notice is what keeps a trade from using what block times already say about difficulty.
  // A few blocks of it is no notice.
  if (p.noticeBlocks < 100n) problems.push("noticeBlocks is below 100");
  // The index is a mean over a window and lags difficulty by it. A request made when a change
  // of hashrate shows must be executed after the mean has caught up: two windows.
  if (p.noticeBlocks < 2n * p.readingBlocks * p.windowReadings)
    problems.push("noticeBlocks is below twice the index window");
  // A mean of a few readings is the choice of whoever made them.
  if (p.windowReadings < 8n) problems.push("the index window holds fewer than 8 readings");
  if (p.minReadings < 2n) problems.push("minReadings is below 2");
  // Below this a liquidation bounty does not pay for its gas, and the position is never removed.
  if (p.minNotional < WAD / 100n) problems.push("minNotional is below 0.01 coin");
  if (p.initialMarginRatio < WAD) problems.push("initial margin is below notional: a short's loss is unbounded");
  // Without a bounty nobody removes a position that has gone under.
  if (p.liquidationPenaltyRatio < WAD / 1000n) problems.push("the liquidation penalty is below 0.1%");
  if (p.maintenanceMarginRatio < WAD / 100n) problems.push("maintenance margin is below 1% of notional");
  // Below the close-out margin a position is removed without notice. The line has to be far
  // below maintenance, or letting a position fall to it is a way out on the day; and far enough
  // above the penalty that a position removed there still pays its liquidator and has a cushion.
  // Together these keep the penalty to a quarter of maintenance at most.
  if (p.closeoutMarginRatio * 2n > p.maintenanceMarginRatio)
    problems.push("the close-out margin is above half of maintenance");
  if (p.closeoutMarginRatio < p.liquidationPenaltyRatio * 2n)
    problems.push("the close-out margin is below twice the penalty");
  // Funding is capped per interval: a short interval makes the cap a rate per block.
  if (p.fundingIntervalBlocks < 100n) problems.push("fundingIntervalBlocks is below 100");
  if (p.fundingCap > WAD / 10n) problems.push("fundingCap is above 10% per interval");
  // Requests are executed by whoever is paid to: with no bounty the queue waits for a volunteer.
  if (p.executionBounty === 0n) problems.push("executionBounty is zero");
  // Readings are taken by whoever is paid to: with no bounty the index waits for a volunteer,
  // and a market with one reader can be stopped by it.
  if (p.readingBounty === 0n) problems.push("readingBounty is zero");
  // A position pays the price of a request twice, to open and to close. It must stay small
  // beside the smallest position.
  if (requestPrice(p) * 10n > p.minNotional) problems.push("the price of a request is above a tenth of minNotional");
  return problems;
}

/** The most a request costs besides margin: its execution, and the readings of a notice and a window. */
function requestPrice(p) {
  return p.executionBounty + p.readingBounty * (p.noticeBlocks / p.readingBlocks + p.windowReadings);
}

function resolveSalt(ethers, value) {
  if (!value) return ethers.id(DEFAULT_SALT_LABEL);
  return ethers.isHexString(value, 32) ? value : ethers.id(value);
}

/** Init code, its hash and the address CREATE2 gives it. Pure: needs no network. */
async function plan(ethers, { params, factory, salt }) {
  const Factory = await ethers.getContractFactory("HashPerp");
  const deployTx = await Factory.getDeployTransaction(params);
  const initCode = deployTx.data;
  const initCodeHash = ethers.keccak256(initCode);
  return {
    factory: ethers.getAddress(factory),
    salt,
    initCode,
    initCodeHash,
    address: ethers.getCreate2Address(factory, salt, initCodeHash),
  };
}

module.exports = {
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
};

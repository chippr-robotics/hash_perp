// CREATE2 helpers shared by the deploy script and its test.
const fs = require("node:fs");
const path = require("node:path");

// Arachnid's deterministic deployment proxy. Calldata is `salt (32 bytes) ++ initCode`; it returns
// the 20-byte address it created. https://github.com/Arachnid/deterministic-deployment-proxy
const DEFAULT_FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const FACTORY_RUNTIME_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const FACTORY_CREATION_CODE = `0x604580600e600039806000f350fe${FACTORY_RUNTIME_CODE.slice(2)}`;

const DEFAULT_SALT_LABEL = "chippr.hash-perp.v0.2.0";

const PARAM_KEYS = [
  "eraLength",
  "unitHashrate",
  "emaWindowBlocks",
  "emaSampleCapBlocks",
  "fundingIntervalBlocks",
  "initialMarginRatio",
  "maintenanceMarginRatio",
  "liquidationPenaltyRatio",
  "premiumScale",
  "fundingK",
  "fundingCap",
  "minNotional",
  "feeRatio",
  "maxOpenInterest",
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
  // A short window is the caller's block, not an average.
  if (p.emaWindowBlocks < 16n) problems.push("emaWindowBlocks is below 16");
  // One sample must not be able to stand for the whole window.
  if (p.emaSampleCapBlocks * 4n > p.emaWindowBlocks)
    problems.push("emaSampleCapBlocks is above a quarter of the window");
  // Below this a liquidation bounty does not pay for its gas, and the position is never removed.
  if (p.minNotional < WAD / 100n) problems.push("minNotional is below 0.01 coin");
  // A position just past maintenance must keep most of what it is worth.
  if (p.liquidationPenaltyRatio * 4n > p.maintenanceMarginRatio)
    problems.push("the penalty is above a quarter of maintenance");
  if (p.initialMarginRatio < WAD) problems.push("initial margin is below notional: a short's loss is unbounded");
  // A sample that stands for almost nothing leaves the average where it started.
  if (p.emaSampleCapBlocks * 32n < p.emaWindowBlocks)
    problems.push("emaSampleCapBlocks is below a thirty-second of the window");
  // Without a bounty nobody removes a position that has gone under.
  if (p.liquidationPenaltyRatio < WAD / 1000n) problems.push("the liquidation penalty is below 0.1%");
  if (p.maintenanceMarginRatio < WAD / 100n) problems.push("maintenance margin is below 1% of notional");
  // Funding is capped per interval: a short interval makes the cap a rate per block.
  if (p.fundingIntervalBlocks < 100n) problems.push("fundingIntervalBlocks is below 100");
  if (p.fundingCap > WAD / 10n) problems.push("fundingCap is above 10% per interval");
  return problems;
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
  resolveSalt,
  plan,
};

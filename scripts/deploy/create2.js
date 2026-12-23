// CREATE2 helpers shared by the deploy script and its test.
const fs = require("node:fs");
const path = require("node:path");

// Arachnid's deterministic deployment proxy. Calldata is `salt (32 bytes) ++ initCode`; it returns
// the 20-byte address it created. https://github.com/Arachnid/deterministic-deployment-proxy
const DEFAULT_FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const FACTORY_RUNTIME_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const FACTORY_CREATION_CODE = `0x604580600e600039806000f350fe${FACTORY_RUNTIME_CODE.slice(2)}`;

const DEFAULT_SALT_LABEL = "chippr.hash-perp.v0.1.0";

const PARAM_KEYS = [
  "eraLength",
  "unitHashrate",
  "emaWindowBlocks",
  "fundingIntervalBlocks",
  "initialMarginRatio",
  "maintenanceMarginRatio",
  "liquidationPenaltyRatio",
  "premiumScale",
  "fundingK",
  "fundingCap",
  "minNotional",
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
  return Object.fromEntries(PARAM_KEYS.map((k) => [k, BigInt(raw[k])]));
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
  resolveSalt,
  plan,
};

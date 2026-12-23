require("@nomicfoundation/hardhat-toolbox");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");

const SOLC_VERSION = "0.8.28";
const SOLC_LONG_VERSION = "0.8.28+commit.7893614a";

// Offline / sandboxed builds: point HASHPERP_SOLC_PATH at a native solc 0.8.28 binary and Hardhat
// uses it instead of downloading one. CI and ordinary checkouts leave it unset.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  const local = process.env.HASHPERP_SOLC_PATH;
  if (local && args.solcVersion === SOLC_VERSION) {
    return { compilerPath: local, isSolcJs: false, version: SOLC_VERSION, longVersion: SOLC_LONG_VERSION };
  }
  return runSuper();
});

const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;
const accounts = deployerKey ? [deployerKey] : [];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: SOLC_VERSION,
    settings: {
      // ETC and Mordor run the Spiral fork (Shanghai without withdrawals). Never raise this past what
      // the target chain executes: Cancun opcodes (MCOPY, TSTORE) are invalid there.
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 10_000 },
      // Deterministic bytecode for CREATE2: no metadata hash, so the address depends on code and
      // constructor arguments only, not on file paths or comments.
      metadata: { bytecodeHash: "none", useLiteralContent: true },
    },
  },
  networks: {
    hardhat: {
      hardfork: "shanghai",
      allowUnlimitedContractSize: false,
    },
    mordor: {
      url: process.env.MORDOR_RPC_URL || "https://rpc.mordor.etccooperative.org",
      chainId: 63,
      accounts,
    },
    etc: {
      url: process.env.ETC_RPC_URL || "https://etc.rivet.link",
      chainId: 61,
      accounts,
    },
  },
  etherscan: {
    apiKey: { mordor: "blockscout", etc: "blockscout" },
    customChains: [
      {
        network: "mordor",
        chainId: 63,
        urls: { apiURL: "https://etc-mordor.blockscout.com/api", browserURL: "https://etc-mordor.blockscout.com" },
      },
      {
        network: "etc",
        chainId: 61,
        urls: { apiURL: "https://etc.blockscout.com/api", browserURL: "https://etc.blockscout.com" },
      },
    ],
  },
  sourcify: { enabled: false },
  gasReporter: { enabled: process.env.REPORT_GAS === "true", currency: "USD" },
  mocha: { timeout: 120_000 },
};

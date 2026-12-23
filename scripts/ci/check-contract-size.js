// Fails if HashPerp's runtime bytecode exceeds the EIP-170 limit the chain enforces.
const { deployedBytecode } = require("../../artifacts/contracts/HashPerp.sol/HashPerp.json");

const LIMIT = 24_576;
const size = (deployedBytecode.length - 2) / 2;
console.log(`HashPerp runtime bytecode: ${size} bytes (limit ${LIMIT}, ${((size / LIMIT) * 100).toFixed(1)}%)`);
process.exit(size > LIMIT ? 1 : 0);

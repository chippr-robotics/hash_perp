// Constructor arguments for `hardhat verify --constructor-args`. HASHPERP_PARAMS names the file
// under scripts/deploy/params (default: mordor).
const { loadParams, PARAM_KEYS } = require("./create2");

const params = loadParams(process.env.HASHPERP_PARAMS || "mordor");
module.exports = [PARAM_KEYS.map((key) => params[key].toString())];

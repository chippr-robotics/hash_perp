// Shared helpers for the proof-of-concept tests in this directory. Not a test file itself.
const { ethers } = require("hardhat");
const { setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, UNIT, MAX_UINT, DEFAULT_DIFFICULTY, deployPerp, open, paramsOf, mine } = require("../helpers");

/** The parameters in scripts/deploy/params/etc.json (helpers.js defaults differ in window/interval). */
const MAINNET = Object.freeze({
  emaWindowBlocks: 270n,
  fundingIntervalBlocks: 270n,
  minNotional: 10n ** 16n,
});

async function actors(n = 6) {
  const signers = (await ethers.getSigners()).slice(0, n);
  for (const s of signers) await setBalance(s.address, 10n ** 27n);
  return signers;
}

/** Opens with an explicit margin multiple of entry notional (in percent), mined in the next block. */
async function openAt(perp, signer, isLong, size, marginPct = 150n) {
  const index = await perp.getIndex();
  const notional = (size * index + WAD - 1n) / WAD;
  // A hair above the ratio so that a one-block index move cannot trip the requirement.
  const margin = (notional * marginPct) / 100n + 10n ** 12n;
  return open(perp, signer, isLong, size, { margin });
}

/** Wei the account could withdraw right now. */
async function free(perp, signer) {
  return perp.marginBalance(signer.address);
}

function fmt(wei, digits = 6) {
  const s = ethers.formatEther(wei);
  const [a, b = ""] = s.split(".");
  return `${a}.${b.padEnd(digits, "0").slice(0, digits)}`;
}

/** value / base as a percentage string with 4 decimals. */
function pct(value, base) {
  const scaled = (value * 1_000_000n) / base;
  return `${Number(scaled) / 10_000}%`;
}

async function blockNumber() {
  return BigInt(await ethers.provider.getBlockNumber());
}

module.exports = {
  WAD,
  UNIT,
  MAX_UINT,
  DEFAULT_DIFFICULTY,
  MAINNET,
  deployPerp,
  open,
  openAt,
  paramsOf,
  mine,
  actors,
  free,
  fmt,
  pct,
  blockNumber,
};

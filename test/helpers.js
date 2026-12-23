const { ethers } = require("hardhat");
const { mine } = require("@nomicfoundation/hardhat-network-helpers");

const WAD = 10n ** 18n;
const ACC = 10n ** 36n;
const UNIT = WAD; // one hashrate unit of size
const DEFAULT_DIFFICULTY = 2_000_000_000_000_000n;
const MAX_UINT = ethers.MaxUint256;

/** Mainnet-shaped parameters with a one-block average, so the index follows difficulty exactly. */
const BASE_PARAMS = Object.freeze({
  eraLength: 5_000_000n,
  unitHashrate: 10n ** 9n,
  emaWindowBlocks: 1n,
  // No cap on what one sample stands for by default, so that a test can let the average settle
  // with one call.
  emaSampleCapBlocks: 2n ** 32n,
  fundingIntervalBlocks: 100n,
  initialMarginRatio: (WAD * 150n) / 100n,
  maintenanceMarginRatio: (WAD * 85n) / 100n,
  liquidationPenaltyRatio: (WAD * 5n) / 100n,
  premiumScale: WAD / 10n,
  fundingK: WAD / 8n,
  fundingCap: WAD / 100n,
  minNotional: 10n ** 15n,
  // No fee by default, so that tests of everything else see round numbers.
  feeRatio: 0n,
  maxOpenInterest: 10n ** 30n,
});

function params(overrides = {}) {
  return { ...BASE_PARAMS, ...overrides };
}

async function deployPerp(overrides = {}) {
  const Factory = await ethers.getContractFactory("HashPerpHarness");
  const perp = await Factory.deploy(params(overrides));
  await perp.waitForDeployment();
  return perp;
}

function mulDiv(a, b, c) {
  return (a * b) / c;
}

function mulDivUp(a, b, c) {
  const product = a * b;
  return product % c === 0n ? product / c : product / c + 1n;
}

function blockReward(blockNumber, eraLength) {
  const era = blockNumber === 0n ? 0n : (blockNumber - 1n) / eraLength;
  if (era > 110n) return 0n;
  return (5n * WAD * 4n ** era) / 5n ** era;
}

function hashprice(reward, difficulty, unitHashrate) {
  return difficulty === 0n ? 0n : (86_400n * unitHashrate * reward) / difficulty;
}

function skewOf(longOi, shortOi) {
  const total = longOi + shortOi;
  if (total === 0n) return 0n;
  return longOi >= shortOi ? ((longOi - shortOi) * WAD) / total : -(((shortOi - longOi) * WAD) / total);
}

function fundingRateOf(longOi, shortOi, p) {
  const skew = skewOf(longOi, shortOi);
  const magnitude = skew >= 0n ? skew : -skew;
  const premium = (magnitude * p.premiumScale) / WAD;
  let rate = (premium * p.fundingK) / WAD;
  if (rate > p.fundingCap) rate = p.fundingCap;
  return skew >= 0n ? rate : -rate;
}

/** Wei the heavier side owes on `matched` size for `elapsed` blocks. */
function fundingOwed(matched, rate, elapsed, index, p) {
  return (matched * rate * elapsed * index) / (WAD * WAD * p.fundingIntervalBlocks);
}

function notionalOf(size, index) {
  return mulDivUp(size, index, WAD);
}

function initialMargin(size, index, p) {
  return mulDivUp(notionalOf(size, index), p.initialMarginRatio, WAD);
}

/** Equity below this is liquidatable. Rounded down twice, as the contract does. */
function maintenanceMargin(size, index, p) {
  return (((size * index) / WAD) * p.maintenanceMarginRatio) / WAD;
}

function penaltyOf(size, index, p) {
  return (((size * index) / WAD) * p.liquidationPenaltyRatio) / WAD;
}

/** The flat part of the fee on `size` units of exposure at `index`. */
function entryFee(size, index, p) {
  return mulDivUp(notionalOf(size, index), p.feeRatio, WAD);
}

/** (1 - 1/window)^n at 18 decimals, as the contract computes it. */
function decay(n, window) {
  let base = WAD - WAD / window;
  let result = WAD;
  while (n !== 0n && result !== 0n) {
    if (n & 1n) result = (result * base) / WAD;
    base = (base * base) / WAD;
    n >>= 1n;
  }
  return result;
}

/** The average after `elapsed` blocks at `difficulty`. */
function nextEma(ema, difficulty, elapsed, window) {
  if (difficulty === 0n) return ema;
  const weight = WAD - decay(elapsed, window);
  return difficulty >= ema ? ema + ((difficulty - ema) * weight) / WAD : ema - ((ema - difficulty) * weight) / WAD;
}

/** Opens a position, paying its margin and its entry fee in msg.value. */
async function open(perp, signer, isLong, size, { margin } = {}) {
  // The transaction is mined one block ahead, so price the margin generously and let the
  // remainder stay in the margin balance.
  const index = await perp.getIndex();
  const p = await paramsOf(perp);
  const locked = margin ?? initialMargin(size, index, p) + 10n ** 12n;
  // The fee is quoted a block early and can move with the average, so allow a little more. What
  // is not charged stays in the margin balance.
  const [toLongs, toShorts] = await perp.previewEntryFee(isLong, size);
  const value = locked + ((toLongs + toShorts) * 51n) / 50n;
  const tx = await perp.connect(signer).openPosition(isLong, size, locked, 0n, MAX_UINT, MAX_UINT, { value });
  const receipt = await tx.wait();
  const event = receipt.logs.map((l) => perp.interface.parseLog(l)).find((l) => l && l.name === "PositionOpened");
  return {
    id: event.args.id,
    margin: locked,
    index: event.args.index,
    notional: event.args.entryNotional,
    fee: event.args.feeToLongs + event.args.feeToShorts,
    feeToLongs: event.args.feeToLongs,
    feeToShorts: event.args.feeToShorts,
    receipt,
  };
}

async function paramsOf(perp) {
  const p = await perp.getParams();
  return {
    eraLength: p.eraLength,
    unitHashrate: p.unitHashrate,
    emaWindowBlocks: p.emaWindowBlocks,
    emaSampleCapBlocks: p.emaSampleCapBlocks,
    fundingIntervalBlocks: p.fundingIntervalBlocks,
    initialMarginRatio: p.initialMarginRatio,
    maintenanceMarginRatio: p.maintenanceMarginRatio,
    liquidationPenaltyRatio: p.liquidationPenaltyRatio,
    premiumScale: p.premiumScale,
    fundingK: p.fundingK,
    fundingCap: p.fundingCap,
    minNotional: p.minNotional,
    feeRatio: p.feeRatio,
    maxOpenInterest: p.maxOpenInterest,
  };
}

async function balanceOf(address) {
  return ethers.provider.getBalance(address);
}

module.exports = {
  WAD,
  ACC,
  UNIT,
  DEFAULT_DIFFICULTY,
  MAX_UINT,
  BASE_PARAMS,
  params,
  deployPerp,
  mulDiv,
  mulDivUp,
  blockReward,
  hashprice,
  skewOf,
  fundingRateOf,
  fundingOwed,
  notionalOf,
  initialMargin,
  maintenanceMargin,
  penaltyOf,
  entryFee,
  decay,
  nextEma,
  open,
  paramsOf,
  balanceOf,
  mine,
};

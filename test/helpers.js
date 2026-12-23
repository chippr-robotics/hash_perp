const { ethers } = require("hardhat");
const { mine } = require("@nomicfoundation/hardhat-network-helpers");

const WAD = 10n ** 18n;
const ACC = 10n ** 36n;
const UNIT = WAD; // one hashrate unit of size
const DEFAULT_DIFFICULTY = 2_000_000_000_000_000n;
const MAX_UINT = ethers.MaxUint256;

/** Mainnet-shaped parameters with a short notice and no bounty, so that tests see round numbers. */
const BASE_PARAMS = Object.freeze({
  eraLength: 5_000_000n,
  unitHashrate: 10n ** 9n,
  noticeBlocks: 5n,
  fundingIntervalBlocks: 100n,
  initialMarginRatio: (WAD * 150n) / 100n,
  maintenanceMarginRatio: (WAD * 85n) / 100n,
  closeoutMarginRatio: WAD / 4n,
  liquidationPenaltyRatio: (WAD * 5n) / 100n,
  premiumScale: WAD / 10n,
  fundingK: WAD / 8n,
  fundingCap: WAD / 100n,
  minNotional: 10n ** 15n,
  maxOpenInterest: 10n ** 30n,
  executionBounty: 0n,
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

/** The events of one name in a receipt, parsed. */
function eventsOf(perp, receipt, name) {
  return receipt.logs.map((l) => perp.interface.parseLog(l)).filter((l) => l && l.name === name);
}

/** Requests a position, paying its margin and the execution bounty in msg.value. */
async function request(perp, signer, isLong, size, { margin } = {}) {
  // The transaction is mined one block ahead. Difficulty only changes when a test sets it, so the
  // index it will see is the one a view shows now.
  const index = await perp.getIndex();
  const p = await paramsOf(perp);
  const locked = margin ?? initialMargin(size, index, p);
  const tx = await perp.connect(signer).requestOpen(isLong, size, locked, { value: locked + p.executionBounty });
  const receipt = await tx.wait();
  const [event] = eventsOf(perp, receipt, "PositionRequested");
  return { id: event.args.id, margin: locked, activeFromBlock: event.args.activeFromBlock, receipt };
}

/** Mines up to the block before the one the oldest request falls due in, so the next call executes it. */
async function mineToDue(perp) {
  const market = await perp.getMarket();
  if (market.queuedRequests === 0n) return;
  const latest = BigInt(await ethers.provider.getBlockNumber());
  const blocks = market.nextExecutableFromBlock - 1n - latest;
  if (blocks > 0n) await mine(blocks);
}

/** Waits out the notice of every queued request and executes them all. */
async function settleQueue(perp, executor) {
  let receipt = null;
  for (;;) {
    const queued = await perp.queuedRequests();
    if (queued === 0n) return receipt;
    const requests = await perp.getRequests(queued - 1n, 1n);
    const latest = BigInt(await ethers.provider.getBlockNumber());
    const blocks = requests[0].executableFromBlock - 1n - latest;
    if (blocks > 0n) await mine(blocks);
    const caller = executor ?? (await ethers.getSigners())[19];
    receipt = await (await perp.connect(caller).poke(queued)).wait();
  }
}

/**
 * Requests a position and waits out its notice, so that it is active when this returns. Every
 * other queued request is executed on the way.
 */
async function open(perp, signer, isLong, size, options = {}) {
  const requested = await request(perp, signer, isLong, size, options);
  const receipt = await settleQueue(perp, options.executor);
  const event = eventsOf(perp, receipt, "PositionOpened").find((e) => e.args.id === requested.id);
  return { ...requested, index: event.args.index, receipt };
}

/** Requests the close of a position and waits out its notice. Returns what the close paid. */
async function close(perp, signer, id, options = {}) {
  const p = await paramsOf(perp);
  await (await perp.connect(signer).requestClose(id, { value: p.executionBounty })).wait();
  const receipt = await settleQueue(perp, options.executor);
  const event = eventsOf(perp, receipt, "PositionClosed").find((e) => e.args.id === id);
  return { paid: event.args.paid, equity: event.args.equity, index: event.args.index, receipt };
}

async function paramsOf(perp) {
  const p = await perp.getParams();
  return {
    eraLength: p.eraLength,
    unitHashrate: p.unitHashrate,
    noticeBlocks: p.noticeBlocks,
    fundingIntervalBlocks: p.fundingIntervalBlocks,
    initialMarginRatio: p.initialMarginRatio,
    maintenanceMarginRatio: p.maintenanceMarginRatio,
    closeoutMarginRatio: p.closeoutMarginRatio,
    liquidationPenaltyRatio: p.liquidationPenaltyRatio,
    premiumScale: p.premiumScale,
    fundingK: p.fundingK,
    fundingCap: p.fundingCap,
    minNotional: p.minNotional,
    maxOpenInterest: p.maxOpenInterest,
    executionBounty: p.executionBounty,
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
  eventsOf,
  request,
  mineToDue,
  settleQueue,
  open,
  close,
  paramsOf,
  balanceOf,
  mine,
};

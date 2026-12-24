const { ethers, network } = require("hardhat");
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
  // One reading of one block: the index is the block's own, as most tests want it.
  readingBlocks: 1n,
  windowReadings: 1n,
  minReadings: 1n,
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
  readingBounty: 0n,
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

const INVERSE_ONE = 1n << 160n;
const roundDiv = (a, b) => (a + b / 2n) / b;

/** A difficulty as the contract stores a reading of it. */
const inverseOf = (difficulty) => roundDiv(INVERSE_ONE, difficulty);

/** The index at one difficulty, as the contract computes it from a single reading. */
function hashprice(reward, difficulty, unitHashrate) {
  return difficulty === 0n ? 0n : meanHashprice(reward, [difficulty], unitHashrate);
}

/** What a request costs besides margin: its execution, and the readings of its notice and a window. */
function requestPrice(p) {
  return p.executionBounty + p.readingBounty * (p.noticeBlocks / p.readingBlocks + p.windowReadings);
}

/** The index at an inverse difficulty, or at the mean of several. */
function indexAt(reward, inverse, unitHashrate) {
  return roundDiv(86_400n * unitHashrate * reward * inverse, INVERSE_ONE);
}

/** The index at the mean of several readings of difficulty. */
function meanHashprice(reward, difficulties, unitHashrate) {
  const sum = difficulties.reduce((a, d) => a + roundDiv(INVERSE_ONE, d), 0n);
  return indexAt(reward, roundDiv(sum, BigInt(difficulties.length)), unitHashrate);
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
  const tx = await perp.connect(signer).requestOpen(isLong, size, locked, { value: locked + requestPrice(p) });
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

/**
 * Calls until the window holds enough readings for an index: one call, then one in each bucket
 * that follows. With a window of one reading the first call is enough.
 */
async function makeReady(perp, caller) {
  const blocks = await perp.READING_BLOCKS();
  for (;;) {
    await (await perp.connect(caller).poke(0)).wait();
    if ((await perp.getMarket()).ready) return;
    const next = BigInt(await ethers.provider.getBlockNumber()) + 1n;
    const wait = blocks - (next % blocks);
    if (wait < blocks) await mine(wait);
  }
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
    if (!(await perp.getMarket()).ready) await makeReady(perp, caller);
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
  await (await perp.connect(signer).requestClose(id, { value: requestPrice(p) })).wait();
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
    readingBlocks: p.readingBlocks,
    windowReadings: p.windowReadings,
    minReadings: p.minReadings,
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
    readingBounty: p.readingBounty,
  };
}

/** Sends several transactions and mines them in one block, in the order given. */
async function sameBlock(sends, { mayRevert = false } = {}) {
  await network.provider.send("evm_setAutomine", [false]);
  const txs = [];
  try {
    for (const send of sends) txs.push(await send());
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
  await mine(1);
  const receipts = [];
  for (const tx of txs) receipts.push(await ethers.provider.getTransactionReceipt(tx.hash));
  if (new Set(receipts.map((r) => r.blockNumber)).size !== 1) throw new Error("not mined in one block");
  if (!mayRevert && receipts.some((r) => r.status !== 1)) throw new Error("a transaction in the block reverted");
  return receipts;
}

/** Mines up to the block before `target`, so that the next block mined is `target`. */
async function mineTo(target) {
  const blocks = target - 1n - BigInt(await ethers.provider.getBlockNumber());
  if (blocks < 0n) throw new Error(`block ${target} has passed`);
  if (blocks > 0n) await mine(blocks);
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
  meanHashprice,
  inverseOf,
  INVERSE_ONE,
  skewOf,
  fundingRateOf,
  fundingOwed,
  notionalOf,
  initialMargin,
  maintenanceMargin,
  penaltyOf,
  eventsOf,
  sameBlock,
  mineTo,
  makeReady,
  requestPrice,
  indexAt,
  request,
  mineToDue,
  settleQueue,
  open,
  close,
  paramsOf,
  balanceOf,
  mine,
};

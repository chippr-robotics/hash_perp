// Shared by the replays written for the economic review of v0.4.0
// (HashPerp.timestamps.test.js, HashPerp.standstill.test.js): the contract at the
// parameters of scripts/deploy/params/etc.json, on the harness whose difficulty a test sets.
"use strict";
const { ethers, network } = require("hardhat");
const { setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { WAD, UNIT, DEFAULT_DIFFICULTY, deployPerp, paramsOf, mine, eventsOf } = require("./helpers");
const { loadParams } = require("../scripts/deploy/create2");

const GAS = { gasLimit: 3_000_000n };
const DAY = 6400;
const BUCKET = 200;
const blockNumber = async () => BigInt(await ethers.provider.getBlockNumber());
const scaled = (multiple) => (DEFAULT_DIFFICULTY * BigInt(Math.round(multiple * 1e12))) / 10n ** 12n;
const pct = (x, of, digits = 2) => `${(Number((x * 10_000_000n) / of) / 100_000).toFixed(digits)}%`;

/**
 * Readings are unpaid unless a replay asks for them to be paid (`readingBounty: PAID_READING`):
 * most of these replays measure what the index does to a position, and a bounty credited to
 * whoever calls first in a bucket would be in every figure.
 */
const PAID_READING = loadParams("etc").readingBounty;

async function etc(overrides = {}) {
  const signers = (await ethers.getSigners()).slice(0, 8);
  for (const s of signers) await setBalance(s.address, 10n ** 27n);
  const perp = await deployPerp({ ...loadParams("etc"), readingBounty: 0n, ...overrides });
  // Offsets are counted from the first block of a bucket.
  const t0 = (((await blockNumber()) + 1n) / 200n + 1n) * 200n;
  return { perp, signers, p: await paramsOf(perp), t0 };
}

async function mineTo(target) {
  const blocks = target - 1n - (await blockNumber());
  if (blocks < 0n) throw new Error(`block ${target} has passed`);
  if (blocks > 0n) await mine(blocks);
}

/** Sends transactions and mines them in one block, in order. Returns receipts (status may be 0). */
async function sameBlock(sends) {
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
  return receipts;
}

/**
 * Walks from offset `from` to `to` (blocks after t0). `calls(o)` returns the list of sends for
 * block o, or null for a block nobody calls in. Blocks visited: every `step`-th offset and every
 * key of `extra`. Difficulty is set to `difficulty(o)` in each visited block before the calls.
 */
async function walk({ perp, t0 }, from, to, difficulty, calls, { step = BUCKET, extra = [], each = null } = {}) {
  const marks = new Set(extra.filter((o) => o >= from && o <= to));
  for (let o = Math.ceil(from / step) * step; o <= to; o += step) marks.add(o);
  for (const o of [...marks].sort((a, b) => a - b)) {
    const sends = calls(o);
    if (!sends || sends.length === 0) continue;
    await mineTo(t0 + BigInt(o));
    const receipts = await sameBlock([() => perp.setDifficulty(scaled(difficulty(o)), GAS), ...sends]);
    if (each) await each(o, receipts.slice(1));
  }
}

module.exports = {
  ethers,
  WAD,
  UNIT,
  GAS,
  DAY,
  BUCKET,
  PAID_READING,
  blockNumber,
  scaled,
  pct,
  etc,
  mineTo,
  sameBlock,
  walk,
  eventsOf,
  mine,
};

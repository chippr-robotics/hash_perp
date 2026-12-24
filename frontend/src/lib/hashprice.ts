// Hashprice at one block's difficulty, mirrored from contracts/libraries/Hashprice.sol so the page
// can compute it from block headers alone. The contract's index is the mean of this over the
// readings in its window, and the page reads that from the contract. Everything is bigint; nothing
// here rounds through a float.

export const INITIAL_REWARD = 5n * 10n ** 18n;
export const SECONDS_PER_DAY = 86_400n;
const MAX_ERA = 110n;

/** ECIP-1017 era of a block. Block 0 and blocks 1..eraLength are era 0. */
export function era(blockNumber: bigint, eraLength: bigint): bigint {
  return blockNumber === 0n ? 0n : (blockNumber - 1n) / eraLength;
}

/** Base block reward in wei at a height: 5 ETC × (4/5)^era, one truncating division. */
export function blockReward(blockNumber: bigint, eraLength: bigint): bigint {
  const e = era(blockNumber, eraLength);
  if (e > MAX_ERA) return 0n;
  return (INITIAL_REWARD * 4n ** e) / 5n ** e;
}

/** First block of the next era: where the reward steps down by a fifth. */
export function nextEraBlock(blockNumber: bigint, eraLength: bigint): bigint {
  return (era(blockNumber, eraLength) + 1n) * eraLength + 1n;
}

/** Wei earned per day by `unitHashrate` hashes per second at a difficulty. */
export function hashprice(reward: bigint, difficulty: bigint, unitHashrate: bigint): bigint {
  if (difficulty === 0n) return 0n;
  return (SECONDS_PER_DAY * unitHashrate * reward) / difficulty;
}

/** Network hashrate in hashes per second, from difficulty and an observed block time in milliseconds. */
export function networkHashrate(difficulty: bigint, blockTimeMs: bigint): bigint {
  if (blockTimeMs <= 0n) return 0n;
  return (difficulty * 1000n) / blockTimeMs;
}

const UNIT_LABELS: ReadonlyArray<readonly [bigint, string]> = [
  [1n, "H/s"],
  [10n ** 3n, "kH/s"],
  [10n ** 6n, "MH/s"],
  [10n ** 9n, "GH/s"],
  [10n ** 12n, "TH/s"],
  [10n ** 15n, "PH/s"],
  [10n ** 18n, "EH/s"],
];

/** Label for a contract unit of `unitHashrate` hashes per second. */
export function unitLabel(unitHashrate: bigint): string {
  const exact = UNIT_LABELS.find(([scale]) => scale === unitHashrate);
  return exact ? exact[1] : `${unitHashrate.toString()} H/s`;
}

/** A hashrate in H/s with the largest prefix that keeps the number at or above 1. */
export function formatHashrate(hashesPerSecond: bigint, digits = 2): string {
  let chosen = UNIT_LABELS[0]!;
  for (const entry of UNIT_LABELS) {
    if (hashesPerSecond >= entry[0]) chosen = entry;
  }
  const [scale, label] = chosen;
  const scaled = Number((hashesPerSecond * 10_000n) / scale) / 10_000;
  return `${scaled.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${label}`;
}

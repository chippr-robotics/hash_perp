// The contract's funding, scaling and margin arithmetic, mirrored for previews. The contract is the
// authority; these functions only tell the user what a transaction is expected to do.

export const WAD = 10n ** 18n;

/** The contract's deployment parameters, in the order of its `Params` struct. */
export type Params = {
  eraLength: bigint;
  unitHashrate: bigint;
  noticeBlocks: bigint;
  /** Blocks in a bucket. The first call in a bucket takes its reading of difficulty. */
  readingBlocks: bigint;
  /** Buckets in the window the index is the mean of. */
  windowReadings: bigint;
  /** Readings the window must hold for there to be an index. */
  minReadings: bigint;
  fundingIntervalBlocks: bigint;
  initialMarginRatio: bigint;
  maintenanceMarginRatio: bigint;
  closeoutMarginRatio: bigint;
  liquidationPenaltyRatio: bigint;
  premiumScale: bigint;
  fundingK: bigint;
  fundingCap: bigint;
  minNotional: bigint;
  maxOpenInterest: bigint;
  /** Wei a request pays to whoever executes it. */
  executionBounty: bigint;
  /** Wei paid to whoever takes a bucket's reading, while the readings pot holds it. */
  readingBounty: bigint;
};

type PriceParams = Pick<Params, "noticeBlocks" | "readingBlocks" | "windowReadings" | "executionBounty" | "readingBounty">;

/** Buckets a request leaves the pot holding a reading for: those of its notice, and one window more. */
export function readingsPaidFor(p: Pick<Params, "noticeBlocks" | "readingBlocks" | "windowReadings">): bigint {
  return p.noticeBlocks / p.readingBlocks + p.windowReadings;
}

/** A full readings pot: what every request leaves in it, and the most one pays into it. */
export function fullPot(p: PriceParams): bigint {
  return p.readingBounty * readingsPaidFor(p);
}

/** The most a request costs besides margin: the contract's `REQUEST_PRICE`. */
export function maxRequestPrice(p: PriceParams): bigint {
  return p.executionBounty + fullPot(p);
}

/**
 * What a request costs besides margin when the pot holds `readingPot` and the request's own call
 * is first credited `pays` for a reading: the execution bounty, and what the pot is then short of
 * full. Mirrors `getMarket().requestPrice`, for the block a transaction sent now is mined in.
 */
export function requestPriceAt(readingPot: bigint, pays: bigint, p: PriceParams): bigint {
  const left = readingPot - min(pays, readingPot);
  const full = fullPot(p);
  return p.executionBounty + (left < full ? full - left : 0n);
}

/**
 * What a call in the next block would be credited for taking its bucket's reading: the bounty, or
 * what the pot still holds, and nothing where the bucket has its reading. `hasReading` is the
 * window's, for the next block; where the readings are not known bucket by bucket, the contract's
 * own figure for the latest block is used.
 */
export function readingPays(
  market: { readingPot: bigint; readingDue: bigint },
  p: Pick<Params, "readingBounty">,
  hasReading: boolean | undefined,
): bigint {
  if (hasReading === undefined) return market.readingDue;
  return hasReading ? 0n : min(p.readingBounty, market.readingPot);
}

/** Requests `poke` is asked to execute from this page. */
export const POKE_REQUESTS = 8n;

type WindowParams = Pick<Params, "readingBlocks" | "windowReadings">;

/** The bucket a block is in. Buckets are numbered from one, as the contract numbers them. */
export function bucketOf(blockNumber: bigint, readingBlocks: bigint): bigint {
  return blockNumber / readingBlocks + 1n;
}

/** The first block of a bucket. */
export function bucketStart(bucket: bigint, readingBlocks: bigint): bigint {
  return (bucket - 1n) * readingBlocks;
}

/** Blocks the window spans: every reading in the index was taken within this many blocks. */
export function windowBlocks(p: WindowParams): bigint {
  return p.readingBlocks * p.windowReadings;
}

/**
 * The window as a transaction sent now would find it. It is mined in the block after `blockNumber`
 * at the earliest, so that block's bucket is the one that counts.
 */
export type WindowState = {
  /** Bucket of the next block. */
  bucket: bigint;
  /** First block of the bucket after it, and how many blocks that is after `blockNumber`. */
  nextBucketBlock: bigint;
  blocksUntilNextBucket: bigint;
  /** Whether each bucket of the window has a reading, oldest first. Undefined when the readings are not known. */
  cells: boolean[] | undefined;
  /** How many of them do: the readings the window holds before a call in the next block adds one. */
  held: number | undefined;
  /** Whether the next block's bucket already has its reading: a call in it would take none. */
  hasReading: boolean | undefined;
};

/** `readBuckets`: buckets that have a reading, from the contract's DifficultyRead events. */
export function windowState(blockNumber: bigint, p: WindowParams, readBuckets?: ReadonlyArray<bigint>): WindowState {
  const next = blockNumber + 1n;
  const bucket = bucketOf(next, p.readingBlocks);
  const nextBucketBlock = bucketStart(bucket + 1n, p.readingBlocks);
  const base = { bucket, nextBucketBlock, blocksUntilNextBucket: nextBucketBlock - blockNumber };
  if (!readBuckets) return { ...base, cells: undefined, held: undefined, hasReading: undefined };
  const read = new Set(readBuckets.map(String));
  const cells: boolean[] = [];
  // Bucket `b` is in the window of bucket `bucket` when `b + windowReadings > bucket`.
  for (let b = bucket - p.windowReadings + 1n; b <= bucket; b++) cells.push(b >= 1n && read.has(b.toString()));
  return { ...base, cells, held: cells.filter(Boolean).length, hasReading: read.has(bucket.toString()) };
}

/**
 * How many buckets pass without an index, counted from the first bucket somebody calls in.
 *
 * `cells` is the window as `windowState` gives it: one entry per bucket, oldest first, the last
 * being the bucket a call now would be in. Nobody calls in the first `skip` buckets, starting with
 * that one; from then on somebody calls in every bucket. A bucket that went unread cannot be read
 * later and counts against the window until it leaves it, so this can be most of a window however
 * short the silence was. Zero means the first call finds an index.
 */
export function bucketsWithoutIndex(cells: ReadonlyArray<boolean>, minReadings: bigint, skip = 0): number {
  const window = [...cells];
  const needed = Number(minReadings);
  // After a window of buckets with a call in each, every bucket has a reading.
  for (let k = 0; k <= skip + window.length; k++) {
    if (k > 0) {
      window.shift();
      window.push(false);
    }
    if (k < skip) continue;
    window[window.length - 1] = true;
    if (window.filter(Boolean).length >= needed) return k - skip;
  }
  return window.length;
}

/** What the window of readings means for the index from here on. */
export type WindowOutlook = {
  /**
   * Readings the window can lose before there is no index: those it would hold after a call in the
   * next block, less the minimum. Negative while there is no index.
   */
  spare: bigint;
  /** Blocks left in this bucket in which a call can still take its reading. */
  blocksLeftInBucket: bigint;
  /**
   * Set when there is an index now and leaving this one bucket unread would end it: the number of
   * buckets it would then be gone for, with a call in every one of them. Having no reading to spare
   * is not enough: where the oldest bucket of the window is itself unread, it leaves as this one
   * goes unread and nothing is lost yet. `exact` is false when the readings are not known bucket by
   * bucket; the bucket is then taken to be unread and the number is the most it can be.
   */
  edge: { buckets: bigint; exact: boolean } | undefined;
  /**
   * Set while there is no index: how many buckets after this one must pass before there can be one
   * again, with a call in this bucket and in every one after it, and the first block of the bucket
   * it returns in. `exact` as above.
   */
  wait: { buckets: bigint; fromBlock: bigint; blocks: bigint; exact: boolean } | undefined;
};

/**
 * `market`: the contract's view at `blockNumber`. Its `readings` counts the reading a call in that
 * block would take, and is used where the window is not known bucket by bucket.
 */
export function windowOutlook(
  blockNumber: bigint,
  p: WindowParams & Pick<Params, "minReadings">,
  market: { ready: boolean; readings: bigint },
  window: WindowState,
): WindowOutlook {
  const known = window.cells !== undefined && window.held !== undefined && window.hasReading !== undefined;
  const counted = known ? BigInt(window.held! + (window.hasReading ? 0 : 1)) : market.readings;
  const spare = counted - p.minReadings;
  // The next block is in this bucket, and so is every block before the next bucket's first.
  const blocksLeftInBucket = window.blocksUntilNextBucket - 1n;
  const most = p.minReadings - 1n;

  let edge: WindowOutlook["edge"];
  let wait: WindowOutlook["wait"];
  if (market.ready) {
    if (known) {
      // The contract's view is of the latest block. Where that was the last of a bucket nobody
      // called in, the next call may already find no index (`spare` below zero): then this bucket
      // decides nothing, and the view says so a block later.
      const gone = window.hasReading || spare < 0n ? 0 : bucketsWithoutIndex(window.cells!, p.minReadings, 1);
      if (gone > 0) edge = { buckets: BigInt(gone), exact: true };
    } else if (spare <= 0n) {
      edge = { buckets: most, exact: false };
    }
  } else {
    const buckets = known ? BigInt(bucketsWithoutIndex(window.cells!, p.minReadings)) : most;
    const fromBlock = bucketStart(window.bucket + buckets, p.readingBlocks);
    wait = { buckets, fromBlock, blocks: max(0n, fromBlock - blockNumber), exact: known };
  }
  return { spare, blocksLeftInBucket, edge, wait };
}

export const abs = (x: bigint): bigint => (x < 0n ? -x : x);
export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export function mulDivUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const product = a * b;
  return product === 0n ? 0n : (product - 1n) / denominator + 1n;
}

/** (long − short) / (long + short), 18 decimals. Zero when there is no open interest. */
export function skew(longOi: bigint, shortOi: bigint): bigint {
  const total = longOi + shortOi;
  if (total === 0n) return 0n;
  return longOi >= shortOi ? ((longOi - shortOi) * WAD) / total : -(((shortOi - longOi) * WAD) / total);
}

/** Mark premium over the index, 18 decimals, signed. */
export function premium(longOi: bigint, shortOi: bigint, p: Pick<Params, "premiumScale">): bigint {
  const s = skew(longOi, shortOi);
  const magnitude = (abs(s) * p.premiumScale) / WAD;
  return s >= 0n ? magnitude : -magnitude;
}

/** Funding rate per interval, 18 decimals. Positive: longs pay shorts. */
export function fundingRate(
  longOi: bigint,
  shortOi: bigint,
  p: Pick<Params, "premiumScale" | "fundingK" | "fundingCap">,
): bigint {
  const pr = premium(longOi, shortOi, p);
  const rate = min((abs(pr) * p.fundingK) / WAD, p.fundingCap);
  return pr >= 0n ? rate : -rate;
}

/** Notional in wei of `size` (18 decimals) at `index`, rounded up as the contract does on entry. */
export function notional(size: bigint, index: bigint): bigint {
  return mulDivUp(size, index, WAD);
}

/** Margin the contract requires to request `size` at `index`: the initial ratio of notional, both rounded up. */
export function requiredMargin(size: bigint, index: bigint, initialMarginRatio: bigint): bigint {
  return mulDivUp(notional(size, index), initialMarginRatio, WAD);
}

/** Size that carries index exposure for a position of `size` on a side with `sideOi`. */
export function effectiveSize(size: bigint, sideOi: bigint, otherOi: bigint): bigint {
  if (sideOi === 0n) return 0n;
  return (size * min(sideOi, otherOi)) / sideOi;
}

/** Fraction of a side that is matched, 18 decimals. */
export function sideScale(sideOi: bigint, otherOi: bigint): bigint {
  if (sideOi === 0n) return 0n;
  return (min(sideOi, otherOi) * WAD) / sideOi;
}

/**
 * Wei per funding interval for one position, signed from the position's point of view (negative:
 * it pays). Funding accrues on the matched size: the heavier side pays the rate on what it has
 * exposed, and the lighter side receives it. Nothing moves while one side is empty.
 */
export function fundingPerInterval(
  isLong: boolean,
  size: bigint,
  longOi: bigint,
  shortOi: bigint,
  index: bigint,
  p: Pick<Params, "premiumScale" | "fundingK" | "fundingCap">,
): bigint {
  if (longOi === 0n || shortOi === 0n) return 0n;
  const rate = fundingRate(longOi, shortOi, p);
  if (rate === 0n) return 0n;
  const longsPay = rate > 0n;
  const payerOi = longsPay ? longOi : shortOi;
  const receiverOi = longsPay ? shortOi : longOi;
  const total = (min(longOi, shortOi) * abs(rate) * index) / (WAD * WAD);
  if (isLong === longsPay) return -((total * size) / payerOi);
  return (total * size) / receiverOi;
}

export type LiquidationMove = { kind: "none" } | { kind: "now" } | { kind: "move"; index: bigint; changeWad: bigint };

/**
 * The index at which equity reaches `ratio` of notional, holding the matched size constant and
 * ignoring funding. With the maintenance ratio it is where anyone can give notice for the position;
 * with the close-out ratio, where it is removed at once. The requirement follows the index as well:
 * it is `ratio` of `size × index`. So a position's distance from the line depends on how much of it
 * is exposed: equity moves with the exposed size, the requirement with the whole size.
 *
 * `none`: no index above zero takes it there. `now`: it is already below the line.
 */
export function liquidationMove(args: {
  isLong: boolean;
  size: bigint;
  effectiveSize: bigint;
  equity: bigint;
  ratio: bigint;
  index: bigint;
}): LiquidationMove {
  const { isLong, size, effectiveSize: eff, equity, ratio, index } = args;
  const required = (((size * index) / WAD) * ratio) / WAD;
  const buffer = equity - required;
  if (buffer < 0n) return { kind: "now" };
  if (index === 0n) return { kind: "none" };
  // Per unit of index: what equity gains, less what the requirement gains.
  const slope = (isLong ? eff : -eff) - (size * ratio) / WAD;
  if (slope === 0n) return { kind: "none" };
  const delta = (buffer * WAD) / abs(slope);
  if (slope > 0n) {
    // Safer as the index rises: reached by a fall.
    if (delta >= index) return { kind: "none" };
    return { kind: "move", index: index - delta, changeWad: -((delta * WAD) / index) };
  }
  return { kind: "move", index: index + delta, changeWad: (delta * WAD) / index };
}

/**
 * What `liquidate` would do to a position in this block.
 *
 * `none`: nothing, it reverts: the position is waiting to open, or is at or above maintenance.
 * `closing`: nothing, it reverts: the position is below maintenance and above close-out, and is
 * already closing. Notice is given once.
 * `notice`: the position stays open and is queued to close. `bounty` is credited to the caller, and
 * the position is left with `marginAfter`: its equity less that and less the price of the queued
 * request.
 * `remove`: the position is closed in this block. `bounty` is credited to the caller, `fromPot` of
 * it out of the side's pot because the position could not pay it, and `returned` to the owner.
 */
export type LiquidationOutcome =
  | { kind: "none" }
  | { kind: "closing" }
  | { kind: "notice"; bounty: bigint; marginAfter: bigint }
  | { kind: "remove"; bounty: bigint; fromPot: bigint; returned: bigint };

/**
 * Mirrors `liquidate`. `sidePot` is the pot of the position's side, and `closeValue` what the
 * position would be paid from it now: equity, floored at zero and capped at the pot.
 */
export function liquidationOutcome(
  v: { active: boolean; closeFromBlock: bigint; equity: bigint; closeValue: bigint; notional: bigint },
  sidePot: bigint,
  p: Pick<Params, "maintenanceMarginRatio" | "closeoutMarginRatio" | "liquidationPenaltyRatio"> & PriceParams,
  priceNow?: bigint,
): LiquidationOutcome {
  // A position given notice pays for the request that closes it, like any other. The rule leaves
  // room for the most a request can cost; the position then pays what one costs now.
  const price = maxRequestPrice(p);
  const paid = priceNow === undefined ? price : min(priceNow, price);
  if (!v.active) return { kind: "none" };
  if (v.equity >= (v.notional * p.maintenanceMarginRatio) / WAD) return { kind: "none" };
  const penalty = (v.notional * p.liquidationPenaltyRatio) / WAD;
  const line = (v.notional * p.closeoutMarginRatio) / WAD;
  const closing = v.closeFromBlock !== 0n;
  // What a notice could take from the position: no more than it would be paid, and not so much that it ends below its close-out
  // margin. It has to cover the request that will close it.
  const most = v.equity > line ? min(v.equity - line, v.closeValue) : 0n;
  // Removed at once below close-out, or, if it is not closing yet, when it cannot pay for that request and stay at the margin.
  const closeout = v.equity < line || (!closing && most < price);
  if (closeout) {
    const fromPosition = min(v.closeValue, penalty);
    const fromPot = min(penalty - fromPosition, sidePot - v.closeValue);
    return { kind: "remove", bounty: fromPosition + fromPot, fromPot, returned: v.closeValue - fromPosition };
  }
  if (closing) return { kind: "closing" };
  const bounty = min(penalty, most - price);
  return { kind: "notice", bounty, marginAfter: v.equity - bounty - paid };
}

/**
 * Where a position is in its life. `pending`: requested, waiting out its notice, on no side.
 * `active`: on its side with no close requested. `closing`: on its side, close requested and
 * waiting out its notice.
 */
export type PositionState = "pending" | "active" | "closing";

export type PositionStatus = {
  state: PositionState;
  /** First block the waiting request can be executed in. Undefined when nothing is waiting. */
  fromBlock?: bigint;
  /** Blocks until then, as of `blockNumber`. Zero when the request is due. */
  blocksLeft: bigint;
  /** The request's notice has run out: the next call that touches the market executes it. */
  due: boolean;
};

export function positionStatus(
  p: { active: boolean; activeFromBlock: bigint; closeFromBlock: bigint },
  blockNumber: bigint,
): PositionStatus {
  if (p.active && p.closeFromBlock === 0n) return { state: "active", blocksLeft: 0n, due: false };
  const fromBlock = p.active ? p.closeFromBlock : p.activeFromBlock;
  const blocksLeft = max(0n, fromBlock - blockNumber);
  return { state: p.active ? "closing" : "pending", fromBlock, blocksLeft, due: blocksLeft === 0n };
}

/** How many queued requests can be executed as of `blockNumber`. The queue is oldest first. */
export function dueRequests(requests: ReadonlyArray<{ executableFromBlock: bigint }>, blockNumber: bigint): number {
  return requests.filter((r) => r.executableFromBlock <= blockNumber).length;
}

/**
 * The index above which a position with `margin` and no profit or loss has less than `ratio` of its
 * notional: `margin / (ratio × size)`. A requested position has exactly its margin when it opens, so
 * with the maintenance ratio this is the index at which it would open with notice already possible,
 * and with the close-out ratio the index at which it would open only to be removed.
 */
export function marginLineIndex(size: bigint, margin: bigint, ratio: bigint): bigint | undefined {
  const perIndex = (size * ratio) / WAD;
  return perIndex === 0n ? undefined : (margin * WAD) / perIndex;
}

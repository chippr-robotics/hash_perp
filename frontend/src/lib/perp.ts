// The contract's funding, scaling and margin arithmetic, mirrored for previews. The contract is the
// authority; these functions only tell the user what a transaction is expected to do.

export const WAD = 10n ** 18n;

/** The contract's deployment parameters, in the order of its `Params` struct. */
export type Params = {
  eraLength: bigint;
  unitHashrate: bigint;
  noticeBlocks: bigint;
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
  executionBounty: bigint;
};

/** Requests `poke` is asked to execute from this page. */
export const POKE_REQUESTS = 8n;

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
 * the position is left with `marginAfter`: its equity less that and less the execution bounty of
 * the queued request.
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
  p: Pick<Params, "maintenanceMarginRatio" | "closeoutMarginRatio" | "liquidationPenaltyRatio" | "executionBounty">,
): LiquidationOutcome {
  if (!v.active) return { kind: "none" };
  if (v.equity >= (v.notional * p.maintenanceMarginRatio) / WAD) return { kind: "none" };
  const penalty = (v.notional * p.liquidationPenaltyRatio) / WAD;
  const line = (v.notional * p.closeoutMarginRatio) / WAD;
  const closing = v.closeFromBlock !== 0n;
  // What a notice could take from the position: no more than it would be paid, and not so much that it ends below its close-out
  // margin. It has to cover the request that will close it.
  const most = v.equity > line ? min(v.equity - line, v.closeValue) : 0n;
  // Removed at once below close-out, or, if it is not closing yet, when it cannot pay for that request and stay at the margin.
  const closeout = v.equity < line || (!closing && most < p.executionBounty);
  if (closeout) {
    const fromPosition = min(v.closeValue, penalty);
    const fromPot = min(penalty - fromPosition, sidePot - v.closeValue);
    return { kind: "remove", bounty: fromPosition + fromPot, fromPot, returned: v.closeValue - fromPosition };
  }
  if (closing) return { kind: "closing" };
  const bounty = min(penalty, most - p.executionBounty);
  return { kind: "notice", bounty, marginAfter: v.equity - bounty - p.executionBounty };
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

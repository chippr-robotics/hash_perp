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
 * The index at which equity reaches the maintenance margin, holding the matched size constant and
 * ignoring funding. The requirement follows the index as well: it is `maintenanceRatio` of
 * `size × index`. So a position's distance from liquidation depends on how much of it is exposed:
 * equity moves with the exposed size, the requirement with the whole size.
 *
 * `none`: no index above zero liquidates it. `now`: it is already below maintenance.
 */
export function liquidationMove(args: {
  isLong: boolean;
  size: bigint;
  effectiveSize: bigint;
  equity: bigint;
  maintenanceRatio: bigint;
  index: bigint;
}): LiquidationMove {
  const { isLong, size, effectiveSize: eff, equity, maintenanceRatio, index } = args;
  const required = (((size * index) / WAD) * maintenanceRatio) / WAD;
  const buffer = equity - required;
  if (buffer < 0n) return { kind: "now" };
  if (index === 0n) return { kind: "none" };
  // Per unit of index: what equity gains, less what the requirement gains.
  const slope = (isLong ? eff : -eff) - (size * maintenanceRatio) / WAD;
  if (slope === 0n) return { kind: "none" };
  const delta = (buffer * WAD) / abs(slope);
  if (slope > 0n) {
    // Safer as the index rises: liquidated by a fall.
    if (delta >= index) return { kind: "none" };
    return { kind: "move", index: index - delta, changeWad: -((delta * WAD) / index) };
  }
  return { kind: "move", index: index + delta, changeWad: (delta * WAD) / index };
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
 * The index above which a position with `margin` and no profit or loss is below its maintenance
 * margin: `margin / (maintenanceRatio × size)`. A requested position has exactly its margin when
 * it opens, so this is the index at which it would open liquidatable.
 */
export function maintenanceIndex(size: bigint, margin: bigint, maintenanceRatio: bigint): bigint | undefined {
  const perIndex = (size * maintenanceRatio) / WAD;
  return perIndex === 0n ? undefined : (margin * WAD) / perIndex;
}

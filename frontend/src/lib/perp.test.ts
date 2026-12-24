import { describe, expect, it } from "vitest";
import {
  WAD,
  bucketOf,
  bucketStart,
  bucketsWithoutIndex,
  dueRequests,
  effectiveSize,
  fundingPerInterval,
  fundingRate,
  liquidationMove,
  liquidationOutcome,
  fullPot,
  maxRequestPrice,
  readingPays,
  readingsPaidFor,
  requestPriceAt,
  marginLineIndex,
  mulDivUp,
  notional,
  positionStatus,
  premium,
  requiredMargin,
  sideScale,
  skew,
  windowBlocks,
  windowOutlook,
  windowState,
} from "./perp";

const p = { premiumScale: WAD / 10n, fundingK: WAD / 8n, fundingCap: WAD / 100n };
const u = (n: number) => BigInt(n) * WAD;

describe("skew and funding", () => {
  it("is zero when balanced or empty", () => {
    expect(skew(0n, 0n)).toBe(0n);
    expect(skew(u(5), u(5))).toBe(0n);
    expect(fundingRate(u(5), u(5), p)).toBe(0n);
  });

  it("is signed towards the heavier side", () => {
    expect(skew(u(3), u(1))).toBe(WAD / 2n);
    expect(skew(u(1), u(3))).toBe(-WAD / 2n);
    expect(premium(u(3), u(1), p)).toBe(WAD / 20n);
    expect(fundingRate(u(3), u(1), p)).toBe(WAD / 160n);
    expect(fundingRate(u(1), u(3), p)).toBe(-WAD / 160n);
  });

  it("clamps at the cap", () => {
    // Full skew: premium 10%, K·premium 1.25%, cap 1%.
    expect(fundingRate(u(1), 0n, p)).toBe(WAD / 100n);
    expect(fundingRate(0n, u(1), p)).toBe(-WAD / 100n);
  });

  it("charges the heavier side on the matched size and pays it to the lighter side", () => {
    const index = WAD; // 1 coin per unit per day
    const rate = fundingRate(u(3), u(1), p);
    const longPays = fundingPerInterval(true, u(3), u(3), u(1), index, p);
    const shortGets = fundingPerInterval(false, u(1), u(3), u(1), index, p);
    // One unit is matched, so one unit's notional carries the rate however large the long side is.
    expect(longPays).toBe(-(u(1) * rate) / WAD);
    expect(shortGets).toBe(-longPays);
    expect(fundingPerInterval(true, u(1), u(3), u(1), index, p)).toBe(longPays / 3n);
  });

  it("moves nothing while a side is empty", () => {
    expect(fundingPerInterval(true, u(3), u(3), 0n, WAD, p)).toBe(0n);
  });
});

describe("scaling", () => {
  it("scales the heavier side to the matched amount", () => {
    expect(sideScale(u(4), u(1))).toBe(WAD / 4n);
    expect(sideScale(u(1), u(4))).toBe(WAD);
    expect(sideScale(0n, u(4))).toBe(0n);
    expect(effectiveSize(u(2), u(4), u(1))).toBe(u(1) / 2n);
    expect(effectiveSize(u(1), u(1), u(4))).toBe(u(1));
  });
});

describe("notional", () => {
  it("rounds up like the contract", () => {
    expect(notional(1n, 1n)).toBe(1n);
    expect(notional(u(2), 3n * WAD)).toBe(6n * WAD);
    expect(mulDivUp(0n, 5n, 3n)).toBe(0n);
    expect(mulDivUp(10n, 1n, 3n)).toBe(4n);
  });
});

describe("margin for a request", () => {
  it("is the initial ratio of notional, rounded up twice like the contract", () => {
    // 5 units at an index of 2: notional 10, 150% of it is 15.
    expect(requiredMargin(u(5), 2n * WAD, (150n * WAD) / 100n)).toBe(15n * WAD);
    // 1 wei of size at an index of 1 wei: notional rounds up to 1 wei, and 150% of that to 2.
    expect(requiredMargin(1n, 1n, (150n * WAD) / 100n)).toBe(2n);
    expect(requiredMargin(0n, 2n * WAD, (150n * WAD) / 100n)).toBe(0n);
  });

  it("finds the index at which a position would open below maintenance", () => {
    // Margin 15.15 on 5 units, maintenance 85%: the requirement is 4.25 per unit of index.
    const at = marginLineIndex(u(5), (1515n * WAD) / 100n, (85n * WAD) / 100n);
    expect(at).toBe(((1515n * WAD) / 100n) * WAD / ((u(5) * 85n) / 100n));
    expect(at! > 3n * WAD && at! < 4n * WAD).toBe(true);
    expect(marginLineIndex(0n, WAD, (85n * WAD) / 100n)).toBeUndefined();
  });

  it("finds the index at which a position would open below close-out, well above the first", () => {
    // The same margin against 25%: 1.25 per unit of index, so 15.15 / 1.25 = 12.12.
    const at = marginLineIndex(u(5), (1515n * WAD) / 100n, WAD / 4n);
    expect(at).toBe((1212n * WAD) / 100n);
    expect(at! > marginLineIndex(u(5), (1515n * WAD) / 100n, (85n * WAD) / 100n)!).toBe(true);
  });
});

describe("position status", () => {
  const pending = { active: false, activeFromBlock: 105n, closeFromBlock: 0n };
  const open = { active: true, activeFromBlock: 105n, closeFromBlock: 0n };
  const closing = { active: true, activeFromBlock: 105n, closeFromBlock: 220n };

  it("counts down a requested position and reports it due from its block on", () => {
    expect(positionStatus(pending, 100n)).toEqual({ state: "pending", fromBlock: 105n, blocksLeft: 5n, due: false });
    expect(positionStatus(pending, 104n)).toEqual({ state: "pending", fromBlock: 105n, blocksLeft: 1n, due: false });
    expect(positionStatus(pending, 105n)).toEqual({ state: "pending", fromBlock: 105n, blocksLeft: 0n, due: true });
    expect(positionStatus(pending, 400n)).toEqual({ state: "pending", fromBlock: 105n, blocksLeft: 0n, due: true });
  });

  it("reports an open position with nothing waiting", () => {
    expect(positionStatus(open, 100n)).toEqual({ state: "active", blocksLeft: 0n, due: false });
    expect(positionStatus(open, 1_000n)).toEqual({ state: "active", blocksLeft: 0n, due: false });
  });

  it("counts down a close from the block it was requested for", () => {
    expect(positionStatus(closing, 200n)).toEqual({ state: "closing", fromBlock: 220n, blocksLeft: 20n, due: false });
    expect(positionStatus(closing, 220n)).toEqual({ state: "closing", fromBlock: 220n, blocksLeft: 0n, due: true });
  });
});

describe("request queue", () => {
  it("counts the requests whose block has come", () => {
    const queue = [{ executableFromBlock: 10n }, { executableFromBlock: 10n }, { executableFromBlock: 11n }, { executableFromBlock: 20n }];
    expect(dueRequests(queue, 9n)).toBe(0);
    expect(dueRequests(queue, 10n)).toBe(2);
    expect(dueRequests(queue, 11n)).toBe(3);
    expect(dueRequests(queue, 99n)).toBe(4);
    expect(dueRequests([], 99n)).toBe(0);
  });
});

describe("liquidation move", () => {
  const index = 10n * WAD;
  // One unit, fully exposed, maintenance 85% of notional at the index now.
  const base = { size: u(1), effectiveSize: u(1), ratio: (85n * WAD) / 100n, index };

  it("finds the short's index rise", () => {
    // Equity 15 falls by 1 per unit of index while the requirement, 8.5, rises by 0.85:
    // the buffer of 6.5 is gone after a rise of 6.5 / 1.85.
    const move = liquidationMove({ ...base, isLong: false, equity: 15n * WAD });
    const delta = (65n * WAD * 100n) / 1850n;
    expect(move).toEqual({ kind: "move", index: index + delta, changeWad: (delta * WAD) / index });
    expect(move.kind === "move" && move.changeWad).toBe(351351351351351351n);
  });

  it("reports a fully exposed long as safe from any fall", () => {
    // Equity falls by 1 per unit of index and the requirement by 0.85: at an index of zero there
    // is still 15 - 10 = 5 of equity against a requirement of nothing.
    expect(liquidationMove({ ...base, isLong: true, equity: 15n * WAD })).toEqual({ kind: "none" });
  });

  it("finds the index fall for a long with thin margin", () => {
    // Equity 9 against 8.5: the buffer of 0.5 closes at 0.15 per unit of index.
    const move = liquidationMove({ ...base, isLong: true, equity: 9n * WAD });
    const delta = (5n * WAD * 100n) / 150n;
    expect(move).toEqual({ kind: "move", index: index - delta, changeWad: -((delta * WAD) / index) });
  });

  it("finds the index rise that catches a long with little of its size exposed", () => {
    // A tenth exposed: equity gains 0.1 per unit of index, the requirement 0.85.
    const move = liquidationMove({ ...base, isLong: true, effectiveSize: u(1) / 10n, equity: 15n * WAD });
    const delta = (65n * WAD * 100n) / 750n;
    expect(move).toEqual({ kind: "move", index: index + delta, changeWad: (delta * WAD) / index });
  });

  it("finds the index rise for a position with no exposure", () => {
    // Equity stays at 15; the requirement reaches it at an index of 15 / 0.85.
    for (const isLong of [true, false]) {
      const move = liquidationMove({ ...base, isLong, effectiveSize: 0n, equity: 15n * WAD });
      expect(move).toEqual({
        kind: "move",
        index: index + (65n * WAD * 100n) / 850n,
        changeWad: (65n * WAD * 10n) / 850n,
      });
    }
  });

  it("reports a long whose equity and requirement move together", () => {
    expect(liquidationMove({ ...base, isLong: true, effectiveSize: (u(1) * 85n) / 100n, equity: 15n * WAD })).toEqual({
      kind: "none",
    });
  });

  it("reports positions already below maintenance, and a market without an index", () => {
    expect(liquidationMove({ ...base, isLong: true, equity: 8n * WAD })).toEqual({ kind: "now" });
    expect(liquidationMove({ ...base, isLong: false, equity: 15n * WAD, index: 0n })).toEqual({ kind: "none" });
  });

  it("puts the close-out line further away than the maintenance line", () => {
    // The same short against 25%: the buffer is 15 - 2.5 = 12.5 and closes at 1.25 per unit of index,
    // so the index has to double. Maintenance was reached after a rise of 35%.
    const move = liquidationMove({ ...base, ratio: WAD / 4n, isLong: false, equity: 15n * WAD });
    expect(move).toEqual({ kind: "move", index: 20n * WAD, changeWad: WAD });
    // Between the two lines: below maintenance now, and a further rise away from close-out.
    const between = { ...base, isLong: false, equity: 5n * WAD };
    expect(liquidationMove(between)).toEqual({ kind: "now" });
    expect(liquidationMove({ ...between, ratio: WAD / 4n })).toEqual({ kind: "move", index: 12n * WAD, changeWad: WAD / 5n });
  });
});

describe("what liquidate would do", () => {
  // Mordor's ratios: maintenance 85%, close-out 25%, penalty 5%. A request costs 0.002: 0.001 for
  // whoever executes it and 0.00002 for each of 50 readings, 40 buckets of notice and a window of 10.
  const params = {
    maintenanceMarginRatio: (85n * WAD) / 100n,
    closeoutMarginRatio: WAD / 4n,
    liquidationPenaltyRatio: WAD / 20n,
    noticeBlocks: 400n,
    readingBlocks: 10n,
    windowReadings: 10n,
    executionBounty: WAD / 1000n,
    readingBounty: WAD / 50_000n,
  };
  const c = (thousandths: number) => (BigInt(thousandths) * WAD) / 1000n;
  // A short of 2 units at an index of 3.4: notional 6.8, maintenance 5.78, close-out 1.7, penalty 0.34.
  const open = { active: true, closeFromBlock: 0n, notional: c(6800) };
  const pot = 100n * WAD;

  it("does nothing to a position waiting to open or at its maintenance margin", () => {
    expect(liquidationOutcome({ ...open, active: false, equity: c(1000), closeValue: c(1000) }, pot, params)).toEqual({ kind: "none" });
    expect(liquidationOutcome({ ...open, equity: c(5780), closeValue: c(5780) }, pot, params)).toEqual({ kind: "none" });
    expect(liquidationOutcome({ ...open, equity: c(5780) - 1n, closeValue: c(5780) - 1n }, pot, params).kind).toBe("notice");
  });

  it("gives notice between the two lines: the caller takes the penalty and the position pays for its request", () => {
    expect(maxRequestPrice(params)).toBe(c(2));
    // Equity 3.2: the penalty of 0.34 and the request's 0.002 leave 2.858.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(3200) }, pot, params)).toEqual({
      kind: "notice",
      bounty: c(340),
      marginAfter: c(2858),
    });
  });

  it("charges the position what a request costs now, and leaves room for the most it can cost", () => {
    // The pot is full: the request costs the execution bounty of 0.001 alone.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(3200) }, pot, params, c(1))).toEqual({
      kind: "notice",
      bounty: c(340),
      marginAfter: c(2859),
    });
    // The caller's share is still worked out from the most a request can cost, so the position keeps the difference.
    expect(liquidationOutcome({ ...open, equity: c(1900), closeValue: c(1900) }, pot, params, c(1))).toEqual({
      kind: "notice",
      bounty: c(198),
      marginAfter: c(1701),
    });
    // And the line for removal at once does not move with the pot.
    expect(liquidationOutcome({ ...open, equity: c(1702) - 1n, closeValue: c(1702) - 1n }, pot, params, c(1)).kind).toBe("remove");
    // A price above the most there can be is not believed.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(3200) }, pot, params, c(5))).toEqual({
      kind: "notice",
      bounty: c(340),
      marginAfter: c(2858),
    });
  });

  it("takes no more for notice than the position holds above its close-out margin", () => {
    // Close-out is 1.7. Equity 1.9: after the request, 0.198 is above it, less than the penalty of 0.34.
    expect(liquidationOutcome({ ...open, equity: c(1900), closeValue: c(1900) }, pot, params)).toEqual({
      kind: "notice",
      bounty: c(198),
      marginAfter: c(1700),
    });
    // Just enough for the request: notice, and nothing for the caller.
    expect(liquidationOutcome({ ...open, equity: c(1702), closeValue: c(1702) }, pot, params)).toEqual({
      kind: "notice",
      bounty: 0n,
      marginAfter: c(1700),
    });
    // One wei short of that, there is no notice to give: removal.
    expect(liquidationOutcome({ ...open, equity: c(1702) - 1n, closeValue: c(1702) - 1n }, pot, params).kind).toBe("remove");
    // A position that is closing has paid for its request: it stays down to the margin itself.
    expect(liquidationOutcome({ ...open, closeFromBlock: 120n, equity: c(1700), closeValue: c(1700) }, pot, params).kind).toBe("closing");
    expect(liquidationOutcome({ ...open, closeFromBlock: 120n, equity: c(1700) - 1n, closeValue: c(1700) - 1n }, pot, params).kind).toBe("remove");
  });

  it("gives notice once", () => {
    expect(liquidationOutcome({ ...open, closeFromBlock: 120n, equity: c(3200), closeValue: c(3200) }, pot, params)).toEqual({ kind: "closing" });
  });

  it("pays less than the penalty for notice when the side's pot cannot pay the position its equity", () => {
    // The pot holds 0.1, so the position is worth 0.1: the request is paid first, and the caller gets the rest.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(100) }, c(100), params)).toEqual({
      kind: "notice",
      bounty: c(98),
      marginAfter: c(3200) - c(98) - c(2),
    });
  });

  it("removes a position below close-out, closing or not, and splits what it is worth", () => {
    // Equity 1.258 at an index of 4.2: notional 8.4, close-out 2.1, penalty 0.42.
    const low = { ...open, notional: c(8400), equity: c(1258), closeValue: c(1258) };
    const removed = { kind: "remove", bounty: c(420), fromPot: 0n, returned: c(838) };
    expect(liquidationOutcome(low, pot, params)).toEqual(removed);
    expect(liquidationOutcome({ ...low, closeFromBlock: 120n }, pot, params)).toEqual(removed);
  });

  it("tops the bounty up from the side's pot when the position cannot pay it", () => {
    const low = { ...open, notional: c(8400) };
    // Worth 0.1: the other 0.32 of the penalty comes from the pot.
    expect(liquidationOutcome({ ...low, equity: c(100), closeValue: c(100) }, pot, params)).toEqual({ kind: "remove", bounty: c(420), fromPot: c(320), returned: 0n });
    // Under water: all of it comes from the pot, and no more than the pot holds.
    expect(liquidationOutcome({ ...low, equity: -c(500), closeValue: 0n }, pot, params)).toEqual({ kind: "remove", bounty: c(420), fromPot: c(420), returned: 0n });
    expect(liquidationOutcome({ ...low, equity: -c(500), closeValue: 0n }, c(50), params)).toEqual({ kind: "remove", bounty: c(50), fromPot: c(50), returned: 0n });
    expect(liquidationOutcome({ ...low, equity: -c(500), closeValue: 0n }, 0n, params)).toEqual({ kind: "remove", bounty: 0n, fromPot: 0n, returned: 0n });
  });

  it("removes a position that is above close-out but cannot pay for a request to close it", () => {
    // Equity 3.2 against a pot of 0.001: worth less than the price of a request, 0.002, so there is no notice to give.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(1) }, c(1), params)).toEqual({ kind: "remove", bounty: c(1), fromPot: 0n, returned: 0n });
    // Once it is closing it needs no request, and stays.
    expect(liquidationOutcome({ ...open, closeFromBlock: 120n, equity: c(3200), closeValue: c(1) }, c(1), params)).toEqual({ kind: "closing" });
  });
});

describe("what a request costs", () => {
  const mordor = { noticeBlocks: 300n, readingBlocks: 10n, windowReadings: 15n, executionBounty: WAD / 1000n, readingBounty: WAD / 50_000n };
  const etc = { noticeBlocks: 13_200n, readingBlocks: 200n, windowReadings: 32n, executionBounty: WAD / 500n, readingBounty: (3n * WAD) / 10_000n };

  it("is at most the execution bounty and a reading for each bucket of the notice and of one window", () => {
    expect(readingsPaidFor(mordor)).toBe(45n);
    expect(fullPot(mordor)).toBe((9n * WAD) / 10_000n);
    expect(maxRequestPrice(mordor)).toBe((19n * WAD) / 10_000n);
    expect(readingsPaidFor(etc)).toBe(98n);
    expect(maxRequestPrice(etc)).toBe((314n * WAD) / 10_000n);
  });

  it("is the execution bounty and what the pot is short of full", () => {
    const full = fullPot(mordor);
    const b = mordor.readingBounty;
    // An empty pot: the most a request costs.
    expect(requestPriceAt(0n, 0n, mordor)).toBe(maxRequestPrice(mordor));
    // A full pot, or more than full after somebody funded it: the execution bounty alone.
    expect(requestPriceAt(full, 0n, mordor)).toBe(mordor.executionBounty);
    expect(requestPriceAt(full + 7n, 0n, mordor)).toBe(mordor.executionBounty);
    // Three readings have been paid since the last request.
    expect(requestPriceAt(full - 3n * b, 0n, mordor)).toBe(mordor.executionBounty + 3n * b);
    // The request's own call takes a reading first, is credited for it, and then pays for it.
    expect(requestPriceAt(full, b, mordor)).toBe(mordor.executionBounty + b);
    expect(requestPriceAt(full + b, b, mordor)).toBe(mordor.executionBounty);
    // The last of a pot that holds less than a bounty goes to the reader.
    expect(requestPriceAt(7n, 7n, mordor)).toBe(maxRequestPrice(mordor));
    expect(requestPriceAt(0n, b, mordor)).toBe(maxRequestPrice(mordor));
  });

  it("counts whole buckets of the notice, as the contract's division does", () => {
    // Eight blocks of notice in buckets of two, and a window of four: the local chain.
    expect(readingsPaidFor({ noticeBlocks: 8n, readingBlocks: 2n, windowReadings: 4n })).toBe(8n);
    expect(readingsPaidFor({ noticeBlocks: 9n, readingBlocks: 2n, windowReadings: 4n })).toBe(8n);
    expect(readingsPaidFor({ noticeBlocks: 100n, readingBlocks: 6n, windowReadings: 8n })).toBe(24n);
  });

  it("is the execution bounty alone where readings are not paid for", () => {
    expect(maxRequestPrice({ ...mordor, readingBounty: 0n })).toBe(mordor.executionBounty);
    expect(requestPriceAt(0n, 0n, { ...mordor, readingBounty: 0n })).toBe(mordor.executionBounty);
  });
});

describe("what a reading pays", () => {
  const p = { readingBounty: 20n };

  it("pays the bounty from the pot, what is left of it, or nothing once the bucket is read", () => {
    expect(readingPays({ readingPot: 100n, readingDue: 0n }, p, false)).toBe(20n);
    expect(readingPays({ readingPot: 7n, readingDue: 0n }, p, false)).toBe(7n);
    expect(readingPays({ readingPot: 0n, readingDue: 0n }, p, false)).toBe(0n);
    expect(readingPays({ readingPot: 100n, readingDue: 20n }, p, true)).toBe(0n);
  });

  it("takes the contract's figure where the readings are not known bucket by bucket", () => {
    expect(readingPays({ readingPot: 100n, readingDue: 20n }, p, undefined)).toBe(20n);
    expect(readingPays({ readingPot: 100n, readingDue: 0n }, p, undefined)).toBe(0n);
  });
});

describe("the window of readings", () => {
  // ETC's parameter file: buckets of 200 blocks, 32 of them, at least 24 readings.
  const etc = { readingBlocks: 200n, windowReadings: 32n, minReadings: 24n };
  const local = { readingBlocks: 2n, windowReadings: 4n, minReadings: 2n };

  it("numbers buckets from one, as the contract does", () => {
    expect(bucketOf(0n, 200n)).toBe(1n);
    expect(bucketOf(199n, 200n)).toBe(1n);
    expect(bucketOf(200n, 200n)).toBe(2n);
    expect(bucketStart(1n, 200n)).toBe(0n);
    expect(bucketStart(2n, 200n)).toBe(200n);
    expect(bucketOf(bucketStart(77n, 200n), 200n)).toBe(77n);
    expect(windowBlocks(etc)).toBe(6_400n);
  });

  it("looks at the bucket of the block a transaction would be mined in", () => {
    // Latest block 399: the next block, 400, begins bucket 3, which runs to 599.
    const last = windowState(399n, etc);
    expect(last.bucket).toBe(3n);
    expect(last.nextBucketBlock).toBe(600n);
    expect(last.blocksUntilNextBucket).toBe(201n);
    // Latest block 598: the next block is the last of bucket 3.
    const end = windowState(598n, etc);
    expect(end.bucket).toBe(3n);
    expect(end.nextBucketBlock).toBe(600n);
    expect(end.blocksUntilNextBucket).toBe(2n);
  });

  it("says nothing about readings it was not given", () => {
    const state = windowState(10n, local);
    expect(state.cells).toBeUndefined();
    expect(state.held).toBeUndefined();
    expect(state.hasReading).toBeUndefined();
  });

  it("marks which buckets of the window have a reading, oldest first", () => {
    // Latest block 20, so the next is 21, in bucket 11. The window is buckets 8 to 11.
    const state = windowState(20n, local, [3n, 8n, 10n]);
    expect(state.bucket).toBe(11n);
    expect(state.cells).toEqual([true, false, true, false]);
    expect(state.held).toBe(2);
    expect(state.hasReading).toBe(false);
    expect(windowState(20n, local, [11n]).hasReading).toBe(true);
    expect(windowState(20n, local, [11n]).cells).toEqual([false, false, false, true]);
  });

  it("has no buckets before the first", () => {
    // Latest block 1: the next is 2, in bucket 2. Buckets 0 and below do not exist.
    expect(windowState(1n, local, [1n, 2n]).cells).toEqual([false, false, true, true]);
  });
});

describe("how long the index is gone", () => {
  const etc = { readingBlocks: 200n, windowReadings: 32n, minReadings: 24n };
  const local = { readingBlocks: 2n, windowReadings: 4n, minReadings: 2n };
  /** A window every bucket of which was read, then `missed` buckets nobody called in, the last being the current one. */
  const after = (missed: number, size = 32) => Array.from({ length: size }, (_, i) => i < size - missed);

  it("is not gone after eight missed buckets of ETC's 32", () => {
    // Seven behind and the current one unread: a call now makes 25 readings.
    expect(bucketsWithoutIndex(after(8), 24n)).toBe(0);
    // Eight behind and the current one unread: a call now makes 24, just enough.
    expect(bucketsWithoutIndex(after(9), 24n)).toBe(0);
  });

  it("is gone for 23 more buckets after nine missed, with a call in every one of them", () => {
    // Nine behind and the current one unread: a call now makes 23, and each bucket that follows
    // gains a reading and loses one, until the nine have left the window.
    expect(bucketsWithoutIndex(after(10), 24n)).toBe(23);
    // The same reached by leaving the ninth unread from one bucket earlier.
    expect(bucketsWithoutIndex(after(9), 24n, 1)).toBe(23);
    // A longer silence costs the same.
    expect(bucketsWithoutIndex(after(20), 24n)).toBe(23);
    expect(bucketsWithoutIndex(after(9), 24n, 12)).toBe(23);
  });

  it("is gone for one bucket fewer than the minimum once the whole window is empty", () => {
    expect(bucketsWithoutIndex(after(32), 24n)).toBe(23);
    expect(bucketsWithoutIndex(after(4, 4), 2n)).toBe(1);
    expect(bucketsWithoutIndex(after(4, 4), 1n)).toBe(0);
  });

  it("depends on which buckets were missed, not only on how many", () => {
    const run = (value: boolean, length: number) => Array.from({ length }, () => value);
    // 23 readings and a call now makes 24. The oldest bucket is unread and about to leave the
    // window: skipping this bucket costs nothing, because the next call still finds 24.
    const oldestUnread = [false, ...run(true, 23), ...run(false, 7), false];
    expect(oldestUnread).toHaveLength(32);
    expect(bucketsWithoutIndex(oldestUnread, 24n)).toBe(0);
    expect(bucketsWithoutIndex(oldestUnread, 24n, 1)).toBe(0);
    // The same count, but a reading leaves first and an unread bucket a bucket after it: skipping
    // this one loses the index for that one bucket.
    const readingLeavesFirst = [true, false, ...run(true, 22), ...run(false, 7), false];
    expect(readingLeavesFirst).toHaveLength(32);
    expect(bucketsWithoutIndex(readingLeavesFirst, 24n)).toBe(0);
    expect(bucketsWithoutIndex(readingLeavesFirst, 24n, 1)).toBe(1);
  });

  describe("outlook", () => {
    const read = (from: bigint, to: bigint) => Array.from({ length: Number(to - from + 1n) }, (_, i) => from + BigInt(i));

    it("counts the readings to spare and the blocks left in the bucket", () => {
      // Latest block 10,049: the next is in bucket 51 (blocks 10,000 to 10,199), which is unread.
      const window = windowState(10_049n, etc, read(20n, 50n));
      const outlook = windowOutlook(10_049n, etc, { ready: true, readings: 32n }, window);
      expect(outlook.spare).toBe(8n);
      expect(outlook.blocksLeftInBucket).toBe(150n);
      expect(outlook.edge).toBeUndefined();
      expect(outlook.wait).toBeUndefined();
      // The last block a call can take this bucket's reading in.
      expect(windowOutlook(10_198n, etc, { ready: true, readings: 32n }, windowState(10_198n, etc, read(20n, 50n))).blocksLeftInBucket).toBe(1n);
    });

    it("warns in the bucket that decides it, and only there", () => {
      // Buckets 20 to 42 read, 43 to 50 not: eight unread, and bucket 51 is the ninth.
      const window = windowState(10_049n, etc, read(20n, 42n));
      const outlook = windowOutlook(10_049n, etc, { ready: true, readings: 24n }, window);
      expect(outlook.spare).toBe(0n);
      expect(outlook.edge).toEqual({ buckets: 23n, exact: true });
      // One bucket earlier there is a reading to spare.
      const earlier = windowOutlook(9_849n, etc, { ready: true, readings: 25n }, windowState(9_849n, etc, read(19n, 42n)));
      expect(earlier.spare).toBe(1n);
      expect(earlier.edge).toBeUndefined();
      // The bucket went unread and the next call finds 23, while the view of the latest block,
      // the last of that bucket, still says there is an index: nothing is left to decide.
      const late = windowOutlook(10_199n, etc, { ready: true, readings: 24n }, windowState(10_199n, etc, read(20n, 42n)));
      expect(late.spare).toBe(-1n);
      expect(late.edge).toBeUndefined();
      // Once this bucket has its reading there is nothing to warn about.
      const taken = windowOutlook(10_049n, etc, { ready: true, readings: 24n }, windowState(10_049n, etc, [...read(20n, 42n), 51n]));
      expect(taken.spare).toBe(0n);
      expect(taken.edge).toBeUndefined();
    });

    it("does not warn where the bucket about to leave the window is itself unread", () => {
      // Bucket 20 unread, 21 to 43 read, 44 to 50 not: a call in bucket 51 makes 24. Left unread,
      // bucket 52's window has lost bucket 20 and a call in it still makes 24.
      const outlook = windowOutlook(10_049n, etc, { ready: true, readings: 24n }, windowState(10_049n, etc, read(21n, 43n)));
      expect(outlook.spare).toBe(0n);
      expect(outlook.edge).toBeUndefined();
    });

    it("says when an index can be back, with a call in every bucket from now", () => {
      // Buckets 20 to 41 read, 42 to 50 not: nine unread, bucket 51 current. A call now makes 23.
      const window = windowState(10_049n, etc, read(20n, 41n));
      const outlook = windowOutlook(10_049n, etc, { ready: false, readings: 23n }, window);
      expect(outlook.spare).toBe(-1n);
      expect(outlook.edge).toBeUndefined();
      // Bucket 74 is the first whose window no longer holds bucket 42.
      expect(outlook.wait).toEqual({ buckets: 23n, fromBlock: 14_600n, blocks: 4_551n, exact: true });
      // Eight unread and the view a block behind: a reading in this bucket is enough.
      const enough = windowOutlook(10_049n, etc, { ready: false, readings: 23n }, windowState(10_049n, etc, read(20n, 42n)));
      expect(enough.wait).toEqual({ buckets: 0n, fromBlock: 10_000n, blocks: 0n, exact: true });
      // Nothing in the window at all: the first reading, then 23 more buckets.
      const empty = windowOutlook(10_049n, etc, { ready: false, readings: 1n }, windowState(10_049n, etc, []));
      expect(empty.wait).toEqual({ buckets: 23n, fromBlock: 14_600n, blocks: 4_551n, exact: true });
    });

    it("falls back to the contract's count where the buckets are not known", () => {
      const window = windowState(10_049n, etc);
      expect(windowOutlook(10_049n, etc, { ready: true, readings: 26n }, window)).toMatchObject({ spare: 2n, edge: undefined, wait: undefined });
      expect(windowOutlook(10_049n, etc, { ready: true, readings: 24n }, window).edge).toEqual({ buckets: 23n, exact: false });
      expect(windowOutlook(10_049n, etc, { ready: false, readings: 5n }, window).wait).toEqual({ buckets: 23n, fromBlock: 14_600n, blocks: 4_551n, exact: false });
    });

    it("works on the local chain's window of four", () => {
      // Latest block 20: the next is in bucket 11, window 8 to 11. Only bucket 10 was read.
      const window = windowState(20n, local, [10n]);
      const outlook = windowOutlook(20n, local, { ready: true, readings: 2n }, window);
      expect(outlook.spare).toBe(0n);
      // Skip bucket 11 and read 12: buckets 10 and 12, still two. Nothing is lost.
      expect(outlook.edge).toBeUndefined();
      // Only bucket 8 was read: it leaves as bucket 12 begins, and one reading is not an index.
      const edge = windowOutlook(20n, local, { ready: true, readings: 2n }, windowState(20n, local, [8n]));
      expect(edge.edge).toEqual({ buckets: 1n, exact: true });
      expect(edge.blocksLeftInBucket).toBe(1n);
    });
  });
});

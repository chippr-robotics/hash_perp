import { describe, expect, it } from "vitest";
import {
  WAD,
  dueRequests,
  effectiveSize,
  fundingPerInterval,
  fundingRate,
  liquidationMove,
  liquidationOutcome,
  marginLineIndex,
  mulDivUp,
  notional,
  positionStatus,
  premium,
  requiredMargin,
  sideScale,
  skew,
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
  // Mordor's ratios: maintenance 85%, close-out 25%, penalty 5%, and a request costs 0.002.
  const params = {
    maintenanceMarginRatio: (85n * WAD) / 100n,
    closeoutMarginRatio: WAD / 4n,
    liquidationPenaltyRatio: WAD / 20n,
    executionBounty: WAD / 500n,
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
    // Equity 3.2: the penalty of 0.34 and the bounty of 0.002 leave 2.858.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(3200) }, pot, params)).toEqual({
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
    // Equity 3.2 against a pot of 0.001: worth less than the bounty of 0.002, so there is no notice to give.
    expect(liquidationOutcome({ ...open, equity: c(3200), closeValue: c(1) }, c(1), params)).toEqual({ kind: "remove", bounty: c(1), fromPot: 0n, returned: 0n });
    // Once it is closing it needs no request, and stays.
    expect(liquidationOutcome({ ...open, closeFromBlock: 120n, equity: c(3200), closeValue: c(1) }, c(1), params)).toEqual({ kind: "closing" });
  });
});

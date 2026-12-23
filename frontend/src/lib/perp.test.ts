import { describe, expect, it } from "vitest";
import {
  WAD,
  effectiveSize,
  fundingPerInterval,
  fundingRate,
  liquidationMove,
  mulDivUp,
  notional,
  premium,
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

describe("liquidation move", () => {
  const index = 10n * WAD;
  // One unit, fully exposed, maintenance 85% of notional at the index now.
  const base = { size: u(1), effectiveSize: u(1), maintenanceRatio: (85n * WAD) / 100n, index };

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
});

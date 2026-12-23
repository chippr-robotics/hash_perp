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
  const base = { effectiveSize: u(1), maintenanceMargin: (115n * 10n * WAD) / 100n, index };

  it("finds the short's index rise", () => {
    // Equity 15, maintenance 11.5, one exposed unit: 3.5 of index rise, 35%.
    const move = liquidationMove({ ...base, isLong: false, equity: 15n * WAD });
    expect(move).toEqual({ kind: "move", index: 135n * WAD / 10n, changeWad: (35n * WAD) / 100n });
  });

  it("finds the long's index fall", () => {
    const move = liquidationMove({ ...base, isLong: true, equity: 15n * WAD });
    expect(move).toEqual({ kind: "move", index: 65n * WAD / 10n, changeWad: -(35n * WAD) / 100n });
  });

  it("reports a long that cannot be liquidated above zero", () => {
    expect(liquidationMove({ ...base, isLong: true, equity: 30n * WAD })).toEqual({ kind: "none" });
  });

  it("reports unexposed and already-liquidatable positions", () => {
    expect(liquidationMove({ ...base, isLong: true, equity: 15n * WAD, effectiveSize: 0n })).toEqual({ kind: "unexposed" });
    expect(liquidationMove({ ...base, isLong: true, equity: 11n * WAD })).toEqual({ kind: "now" });
  });
});

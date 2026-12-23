import { describe, expect, it } from "vitest";
import { ACCRUAL_GAS_RESERVE, gasLimit } from "./gas";

describe("gas limit", () => {
  it("covers the failure seen on Mordor: estimated 222,162, needed 313,168", () => {
    expect(gasLimit(222_162n)).toBeGreaterThanOrEqual(313_168n);
  });

  it("covers a full accrual on top of the cheapest call", () => {
    // poke() when the market is already current costs about 28,000; with accrual, up to 130,000 more.
    expect(gasLimit(28_041n)).toBeGreaterThanOrEqual(28_041n + 130_000n);
  });

  it("adds the reserve and a fifth", () => {
    expect(gasLimit(100_000n)).toBe(120_000n + ACCRUAL_GAS_RESERVE);
    expect(gasLimit(0n)).toBe(ACCRUAL_GAS_RESERVE);
  });
});

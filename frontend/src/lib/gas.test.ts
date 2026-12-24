import { describe, expect, it } from "vitest";
import { ACCRUAL_GAS_RESERVE, READING_GAS_RESERVE, REQUESTS_PER_CALL, REQUEST_GAS_RESERVE, gasLimit, requestsExecutedBy } from "./gas";

describe("gas limit", () => {
  it("covers the failure seen on Mordor: estimated 222,162, needed 313,168", () => {
    expect(gasLimit(222_162n, 0n)).toBeGreaterThanOrEqual(313_168n);
  });

  it("covers a full accrual on top of the cheapest call", () => {
    // poke(0) when the market is already current costs about 28,000; with accrual, up to 130,000 more.
    expect(gasLimit(28_041n, 0n)).toBeGreaterThanOrEqual(28_041n + 130_000n);
  });

  it("adds the reserves and a fifth", () => {
    expect(gasLimit(100_000n, 0n)).toBe(120_000n + ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE);
    expect(gasLimit(0n, 0n)).toBe(ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE);
  });

  it("covers a reading the estimate left out", () => {
    // Measured on a local node with poke(0): unpaid, 14,901 one bucket on and 85,378 after 31
    // silent buckets of ETC's 32; paid to an account with no margin balance, 63,979 and 117,356.
    // The accrual reserve is not counted on to cover it: both can be missing at once.
    expect(READING_GAS_RESERVE).toBeGreaterThanOrEqual(117_356n);
    expect(gasLimit(28_041n, 0n)).toBeGreaterThanOrEqual(28_041n + 130_000n + 117_356n);
    // The reading is taken by every call, deposit and withdraw included.
    for (const requests of [0n, REQUESTS_PER_CALL, 8n]) {
      expect(gasLimit(0n, requests) - requests * REQUEST_GAS_RESERVE).toBe(ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE);
    }
  });

  it("leaves room for the requests a call can execute before it acts", () => {
    // Two requests that became due after the estimate added at most 185,000 when measured.
    expect(gasLimit(100_000n) - gasLimit(100_000n, 0n)).toBe(REQUESTS_PER_CALL * REQUEST_GAS_RESERVE);
    expect(REQUESTS_PER_CALL * REQUEST_GAS_RESERVE).toBeGreaterThanOrEqual(185_000n);
    expect(gasLimit(100_000n, 8n)).toBe(120_000n + ACCRUAL_GAS_RESERVE + READING_GAS_RESERVE + 8n * REQUEST_GAS_RESERVE);
  });

  it("knows which calls execute requests", () => {
    expect(requestsExecutedBy("deposit", [])).toBe(0n);
    expect(requestsExecutedBy("withdraw", [1n])).toBe(0n);
    // Funding the pot brings the market forward and takes a reading, and executes nothing.
    expect(requestsExecutedBy("fundReadings", [])).toBe(0n);
    expect(requestsExecutedBy("poke", [8n])).toBe(8n);
    expect(requestsExecutedBy("poke", [0n])).toBe(0n);
    for (const name of ["requestOpen", "requestClose", "addMargin", "removeMargin", "liquidate"]) {
      expect(requestsExecutedBy(name, [])).toBe(REQUESTS_PER_CALL);
    }
  });
});

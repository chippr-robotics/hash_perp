import { describe, expect, it } from "vitest";
import { blockReward, era, formatHashrate, hashprice, networkHashrate, nextEraBlock, unitLabel } from "./hashprice";

const ETC = 10n ** 18n;

describe("ECIP-1017 schedule", () => {
  it("puts era boundaries one block after each multiple of the era length", () => {
    expect(era(0n, 5_000_000n)).toBe(0n);
    expect(era(1n, 5_000_000n)).toBe(0n);
    expect(era(5_000_000n, 5_000_000n)).toBe(0n);
    expect(era(5_000_001n, 5_000_000n)).toBe(1n);
    expect(era(2_000_001n, 2_000_000n)).toBe(1n);
    expect(nextEraBlock(25_900_000n, 5_000_000n)).toBe(30_000_001n);
  });

  it("matches the published rewards", () => {
    expect(blockReward(1n, 5_000_000n)).toBe(5n * ETC);
    expect(blockReward(5_000_001n, 5_000_000n)).toBe(4n * ETC);
    expect(blockReward(10_000_001n, 5_000_000n)).toBe(32n * 10n ** 17n);
    expect(blockReward(25_000_001n, 5_000_000n)).toBe(16384n * 10n ** 14n);
    expect(blockReward(30_000_001n, 5_000_000n)).toBe(131072n * 10n ** 13n);
  });

  it("is zero far past the schedule", () => {
    expect(blockReward(111n * 5_000_000n + 1n, 5_000_000n)).toBe(0n);
  });
});

describe("hashprice", () => {
  it("is 86400 · unit · reward / difficulty", () => {
    // 1.6384 ETC, difficulty 2.2e15, per GH/s: 86400e9 · 1.6384e18 / 2.2e15.
    const reward = 16384n * 10n ** 14n;
    expect(hashprice(reward, 2_200_000_000_000_000n, 10n ** 9n)).toBe((86_400n * 10n ** 9n * reward) / 2_200_000_000_000_000n);
  });

  it("is zero at zero difficulty", () => {
    expect(hashprice(ETC, 0n, 10n ** 9n)).toBe(0n);
  });

  it("derives hashrate from difficulty and block time", () => {
    expect(networkHashrate(2_600_000_000_000_000n, 13_000n)).toBe(200_000_000_000_000n);
    expect(networkHashrate(1n, 0n)).toBe(0n);
  });
});

describe("labels", () => {
  it("names the contract unit", () => {
    expect(unitLabel(10n ** 6n)).toBe("MH/s");
    expect(unitLabel(10n ** 9n)).toBe("GH/s");
    expect(unitLabel(7n)).toBe("7 H/s");
  });

  it("scales a hashrate", () => {
    expect(formatHashrate(200_000_000_000_000n)).toBe("200.00 TH/s");
    expect(formatHashrate(1_500_000n)).toBe("1.50 MH/s");
    expect(formatHashrate(12n)).toBe("12.00 H/s");
  });
});

import { describe, expect, it } from "vitest";
import { formatBlocksDuration, formatCoin, formatCompact, formatIndex, formatFixed, formatPercent, formatSignedCoin, formatSize, parseAmount, shorten } from "./format";

const WAD = 10n ** 18n;

describe("formatFixed", () => {
  it("rounds half away from zero and groups thousands", () => {
    expect(formatCoin(1_234_567n * WAD + WAD / 2n, 2)).toBe("1,234,567.50");
    expect(formatCoin(123_456n * 10n ** 12n, 4)).toBe("0.1235");
    expect(formatCoin(-(15n * WAD) / 10n, 2)).toBe("−1.50");
    expect(formatCoin(-1n, 4)).toBe("0.0000");
    expect(formatFixed(5n, 0, 2)).toBe("5.00");
    expect(formatCoin(WAD * 3n, 0)).toBe("3");
  });

  it("signs gains", () => {
    expect(formatSignedCoin(WAD)).toBe("+1.0000");
    expect(formatSignedCoin(1n)).toBe("0.0000");
    expect(formatSignedCoin(-WAD)).toBe("−1.0000");
  });

  it("trims sizes", () => {
    expect(formatSize(25n * WAD)).toBe("25");
    expect(formatSize((5n * WAD) / 2n)).toBe("2.5");
    expect(formatSize(1_000n * WAD)).toBe("1,000");
  });

  it("formats ratios", () => {
    expect(formatPercent((15n * WAD) / 10n, 0)).toBe("150%");
    expect(formatPercent(WAD / 160n, 3)).toBe("0.625%");
    expect(formatPercent(WAD / 20n, 2, true)).toBe("+5.00%");
  });
});

describe("parseAmount", () => {
  it("accepts positive decimals", () => {
    expect(parseAmount("1.5")).toBe((15n * WAD) / 10n);
    expect(parseAmount(" 1,000 ")).toBe(1_000n * WAD);
    expect(parseAmount(".5")).toBe(WAD / 2n);
  });

  it("rejects everything else", () => {
    for (const bad of ["", ".", "0", "-1", "1e3", "abc", "1.0000000000000000001"]) {
      expect(parseAmount(bad)).toBeNull();
    }
  });
});

describe("formatIndex", () => {
  it("keeps four significant digits across magnitudes", () => {
    expect(formatIndex(2_412n * WAD)).toBe("2,412.00");
    expect(formatIndex(24_123_456n * 10n ** 12n)).toBe("24.1235");
    expect(formatIndex(61_512_345n * 10n ** 9n)).toBe("0.06151");
    expect(formatIndex(123_456n * 10n ** 9n)).toBe("0.00012346");
  });

  it("compacts large integers", () => {
    expect(formatCompact(2_000_000_000_000_000n)).toBe("2.00 P");
    expect(formatCompact(3_210_000_000n)).toBe("3.21 G");
    expect(formatCompact(45_600n)).toBe("45.6 k");
    expect(formatCompact(999n)).toBe("999");
  });
});

describe("misc", () => {
  it("shortens hex", () => {
    expect(shorten("0x1234567890abcdef1234567890abcdef12345678")).toBe("0x1234…5678");
  });

  it("describes block spans", () => {
    expect(formatBlocksDuration(270n, 13_000n)).toBe("about 59 min");
    expect(formatBlocksDuration(1n, 13_000n)).toBe("under a minute");
    expect(formatBlocksDuration(2_000n, 13_000n)).toBe("about 7.2 h");
  });
});

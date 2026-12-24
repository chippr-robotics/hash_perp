import { describe, expect, it } from "vitest";
import { describeRevert } from "./errors";

describe("the contract's errors in plain words", () => {
  it("says how many readings the index needs and has, and how often one can be taken", () => {
    // IndexNotReady(readings, required). ETC's buckets are 200 blocks: 45 minutes at 13.5 seconds.
    expect(describeRevert("IndexNotReady", [5n, 24n], "ETC", { readingBlocks: 200n, blockTimeMs: 13_500n })).toBe(
      "There is no index right now: it needs 24 readings and has 5. Anyone can take one: one call in each bucket of 200 blocks (about 45 min).",
    );
  });

  it("takes the bucket from the deployment, not from ETC", () => {
    expect(describeRevert("IndexNotReady", [1n, 3n], "METC", { readingBlocks: 10n, blockTimeMs: 13_000n })).toContain("one call in each bucket of 10 blocks (about 2 min)");
    expect(describeRevert("IndexNotReady", [0n, 1n], "ETH", { readingBlocks: 1n })).toContain("one call in each bucket of 1 block.");
  });

  it("does without the parameters when they have not been read", () => {
    expect(describeRevert("IndexNotReady", [1n, 2n], "ETC")).toBe(
      "There is no index right now: it needs 2 readings and has 1. Anyone can take one: one call in each bucket of blocks.",
    );
  });

  it("keeps the amounts of the errors that carry them", () => {
    expect(describeRevert("InsufficientMargin", [10n ** 18n, 2n * 10n ** 18n], "ETC")).toBe("Margin too low: 1.000000 ETC against 2.000000 ETC required at the index now.");
  });

  it("has nothing to say about an error it does not know", () => {
    expect(describeRevert("SomethingElse", [], "ETC")).toBeUndefined();
  });
});

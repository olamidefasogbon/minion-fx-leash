import { describe, expect, it } from "vitest";
import { blockRanges } from "../src/core/ranges.js";

describe("blockRanges", () => {
  it("covers the range exactly once, in pieces of at most the size", () => {
    const r = blockRanges(5n, 2504n, 1000n);
    expect(r).toEqual([[5n, 1004n], [1005n, 2004n], [2005n, 2504n]]);
  });
  it("handles a single block and an empty range", () => {
    expect(blockRanges(7n, 7n, 1000n)).toEqual([[7n, 7n]]);
    expect(blockRanges(8n, 7n, 1000n)).toEqual([]);
  });
  it("rejects a size below one", () => {
    expect(() => blockRanges(1n, 2n, 0n)).toThrow();
  });
});

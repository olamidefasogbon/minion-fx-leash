/** Splits an inclusive block range into pieces of at most `size` blocks (the Aevum RPC rejects eth_getLogs over 1,000). */
export function blockRanges(from: bigint, to: bigint, size: bigint): [bigint, bigint][] {
  if (size < 1n) throw new Error("size must be at least 1");
  const out: [bigint, bigint][] = [];
  for (let start = from; start <= to; start += size) {
    const end = start + size - 1n;
    out.push([start, end < to ? end : to]);
  }
  return out;
}

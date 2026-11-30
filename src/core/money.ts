/**
 * Integer money math. No floats near amounts.
 *
 * A "rate" is how many WHOLE units of the buy token you get for 1 WHOLE unit of the
 * sell token, scaled by RATE_SCALE (1e6). 1,500 NGN per USD is 1_500_000_000n.
 * Decimals differ per token, so every conversion takes both tokens' decimals.
 */
export const RATE_SCALE = 1_000_000n;
export const BPS = 10_000n;

export function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

export function convertAmount(amountIn: bigint, rate: bigint, decimalsIn: number, decimalsOut: number): bigint {
  return (amountIn * rate * pow10(decimalsOut)) / (RATE_SCALE * pow10(decimalsIn));
}

export function impliedRate(amountIn: bigint, amountOut: bigint, decimalsIn: number, decimalsOut: number): bigint {
  if (amountIn === 0n) return 0n;
  return (amountOut * RATE_SCALE * pow10(decimalsIn)) / (amountIn * pow10(decimalsOut));
}

export function bpsOf(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / BPS;
}

/** |a - b| / b in basis points. A zero reference counts as an enormous deviation. */
export function deviationBps(a: bigint, b: bigint): bigint {
  if (b === 0n) return BPS * 100n;
  const diff = a > b ? a - b : b - a;
  return (diff * BPS) / b;
}

export function formatUnits(amount: bigint, decimals: number, fractionDigits = 2): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const base = pow10(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").slice(0, fractionDigits);
  return `${negative ? "-" : ""}${whole.toString()}${fractionDigits > 0 ? "." + frac : ""}`;
}

export function formatRate(rate: bigint): string {
  return formatUnits(rate, 6, 2);
}

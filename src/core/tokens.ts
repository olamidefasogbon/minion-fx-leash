import type { Address } from "./types.js";

export interface TokenInfo {
  symbol: string;
  address: Address;
  decimals: number;
}

/** Every token the minions know about. Decimals come from the chain at startup, never from a constant. */
export class TokenRegistry {
  private readonly bySymbol = new Map<string, TokenInfo>();

  constructor(tokens: readonly TokenInfo[]) {
    for (const t of tokens) {
      if (this.bySymbol.has(t.symbol)) throw new Error(`duplicate token symbol ${t.symbol}`);
      if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) throw new Error(`bad decimals for ${t.symbol}`);
      this.bySymbol.set(t.symbol, t);
    }
  }

  has(symbol: string): boolean {
    return this.bySymbol.has(symbol);
  }

  get(symbol: string): TokenInfo {
    const t = this.bySymbol.get(symbol);
    if (!t) throw new Error(`unknown token ${symbol}`);
    return t;
  }

  decimals(symbol: string): number {
    return this.get(symbol).decimals;
  }

  list(): TokenInfo[] {
    return [...this.bySymbol.values()];
  }
}

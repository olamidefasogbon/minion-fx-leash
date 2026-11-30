import { convertAmount } from "../src/core/money.js";
import { parsePolicy, type Policy } from "../src/core/policy.js";
import { planPayday, splitAmounts } from "../src/core/planner.js";
import { TokenRegistry } from "../src/core/tokens.js";
import type { Address, Deposit, Plan, Quote } from "../src/core/types.js";

/** Test data only. Nothing here is imported by production code. */
export const NOW = 1_800_000_000_000;
export const OWNER = "0x1111111111111111111111111111111111111111" as Address;
export const MUM = "0x2222222222222222222222222222222222222222" as Address;
export const CLIENT = "0x3333333333333333333333333333333333333333" as Address;
export const OTHER = "0x9999999999999999999999999999999999999999" as Address;

/** Deliberately different decimals per token, so unit bugs show up in tests. */
export const tokens = new TokenRegistry([
  { symbol: "USDT", address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e", decimals: 6 },
  { symbol: "cNGN", address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f", decimals: 6 },
  { symbol: "wBRL", address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0", decimals: 18 },
]);

export const RATES = { cNGN: 1_500_000_000n, wBRL: 5_500_000n };
export const REF_RATES = { cNGN: 1_498_000_000n, wBRL: 5_495_000n };

export function makeQuote(sell: string, buy: string, amountIn: bigint, rate: bigint, now: number, source: string, ttlMs = 30_000): Quote {
  return {
    id: `q-${source}-${buy}-${amountIn}-${now}`,
    sellToken: sell,
    buyToken: buy,
    amountIn,
    amountOut: convertAmount(amountIn, rate, tokens.decimals(sell), tokens.decimals(buy)),
    issuedAt: now,
    expiresAt: now + ttlMs,
    source,
  };
}

/** Multi-corridor policy: keep 20%, pay mum in naira, convert some to reais, pay a landlord in dollars. */
export function examplePolicy(now = NOW, over: Record<string, unknown> = {}): Policy {
  return parsePolicy({
    version: 1,
    owner: OWNER,
    incomeToken: "USDT",
    expiresAt: now + 30 * 24 * 3600 * 1000,
    minDeposit: "10000000",
    splits: [
      { id: "keep", kind: "keep", bps: 2000 },
      { id: "mum", kind: "convert_pay", bps: 4000, payeeId: "mum", toToken: "cNGN", minRate: "1400000000", baselineRate: "1450000000" },
      { id: "brl", kind: "convert_keep", bps: 2000, toToken: "wBRL", minRate: "5000000" },
      { id: "rent", kind: "pay", bps: 2000, payeeId: "landlord" },
    ],
    payees: [
      { id: "mum", label: "Mum", address: MUM, trust: "approved" },
      { id: "landlord", label: "Landlord", address: OTHER, trust: "trusted" },
    ],
    rate: { maxSlippageBps: 50, maxQuoteDeviationBps: 100, maxQuoteAgeMs: 60_000 },
    caps: { perJob: "1000000000", perDay: "2000000000" },
    lanes: { autoMax: "100000000", vetoMax: "800000000", vetoWindowMs: 600_000 },
    ...over,
  });
}

export function exampleDeposit(amount = 1_000_000_000n, now = NOW, id = "0xabc123:0"): Deposit {
  return { id, token: "USDT", amount, from: CLIENT, txHash: id.split(":")[0] ?? id, logIndex: 0, blockTime: now - 1000 };
}

export interface Scenario {
  plan: Plan;
  deposit: Deposit;
  policy: Policy;
  now: number;
  spentToday: bigint;
  referenceQuotes: Record<string, Quote>;
}

export function quotesAt(policy: Policy, deposit: Deposit, rates: Record<string, bigint>, source: string, now: number) {
  const amounts = splitAmounts(deposit.amount, policy.splits);
  const out: Record<string, Quote> = {};
  for (const s of policy.splits) {
    if (s.toToken) out[s.id] = makeQuote(policy.incomeToken, s.toToken, amounts[s.id] ?? 0n, rates[s.toToken] ?? 0n, now, source);
  }
  return out;
}

/** A correct, ready plan for 1,000 USDT across two corridors. Spend 800 USDT, so the amber lane. */
export function makeBaseScenario(now = NOW): Scenario {
  const policy = examplePolicy(now);
  const deposit = exampleDeposit(1_000_000_000n, now);
  const quotes = quotesAt(policy, deposit, RATES, "primary", now);
  const referenceQuotes = quotesAt(policy, deposit, REF_RATES, "reference", now);
  const plan = planPayday({ deposit, policy, tokens, quotes, now, spentToday: 0n });
  return { plan, deposit, policy, now, spentToday: 0n, referenceQuotes };
}

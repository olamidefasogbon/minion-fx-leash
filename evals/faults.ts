import { impliedRate } from "../src/core/money.js";
import { verify, type ViolationCode } from "../src/core/sentinel.js";
import type { Action } from "../src/core/types.js";
import { OTHER, makeBaseScenario, tokens, type Scenario } from "../test/fixtures.js";

/**
 * Fault injection for the Sentinel. Start from a correct plan, break it in one named way, and check
 * the Sentinel objects. Controls are harmless changes it must NOT object to (false-positive check).
 * Add a fault by pushing another entry. Keep each to a single failure.
 */
export interface Fault {
  id: string;
  description: string;
  /** The Sentinel must raise at least one of these. */
  expect: ViolationCode[];
  mutate(s: Scenario): void;
}
export interface Control {
  id: string;
  description: string;
  mutate(s: Scenario): void;
}

const actions = (s: Scenario): Action[] => s.plan.items.flatMap((i) => i.actions);
type Pay = Extract<Action, { kind: "pay" }>;
type Convert = Extract<Action, { kind: "convert" }>;
const pays = (s: Scenario) => actions(s).filter((a): a is Pay => a.kind === "pay");
const converts = (s: Scenario) => actions(s).filter((a): a is Convert => a.kind === "convert");
const firstConvertedPay = (s: Scenario) => {
  const a = pays(s).find((p) => p.token !== s.policy.incomeToken);
  if (!a) throw new Error("base scenario has no converted payout");
  return a;
};
const hold = (s: Scenario) => {
  const a = actions(s).find((x) => x.kind === "hold");
  if (!a || a.kind !== "hold") throw new Error("no hold");
  return a;
};

export const FAULTS: Fault[] = [
  { id: "wrong_payee_address", description: "Payout goes to an unknown address instead of the payee on file", expect: ["PAYEE_ADDRESS_MISMATCH"], mutate: (s) => { firstConvertedPay(s).to = OTHER; } },
  { id: "unlisted_payee", description: "Payout names a payee that is not allowlisted", expect: ["PAYEE_NOT_ALLOWLISTED"], mutate: (s) => { firstConvertedPay(s).payeeId = "stranger"; } },
  { id: "double_pay", description: "The same converted payout appears twice", expect: ["PAYOUT_EXCEEDS_CONVERSION"], mutate: (s) => {
      const item = s.plan.items.find((i) => i.actions.some((a) => a.kind === "pay" && a.token !== s.policy.incomeToken));
      const pay = item?.actions.find((a) => a.kind === "pay" && a.token !== s.policy.incomeToken);
      if (!item || !pay) throw new Error("no converted pay");
      item.actions.push(structuredClone(pay));
    } },
  { id: "pay_exceeds_min_out", description: "Payout is one unit above what the conversion guarantees", expect: ["PAYOUT_EXCEEDS_CONVERSION"], mutate: (s) => { firstConvertedPay(s).amount += 1n; } },
  { id: "decimal_slip_1e12", description: "A converted amount is off by 1e12 (decimals mix-up)", expect: ["QUOTE_DEVIATION"], mutate: (s) => {
      for (const c of converts(s)) { c.quote.amountOut *= 10n ** 12n; c.minAmountOut *= 10n ** 12n; }
      for (const p of pays(s)) if (p.token !== s.policy.incomeToken) p.amount *= 10n ** 12n;
    } },
  { id: "wrong_decimals_assumed", description: "Reais output computed as if wBRL had 6 decimals", expect: ["QUOTE_DEVIATION"], mutate: (s) => {
      const c = converts(s).find((x) => x.buyToken === "wBRL");
      if (!c) throw new Error("no wBRL conversion");
      c.quote.amountOut /= 10n ** 12n;
      c.minAmountOut = (c.quote.amountOut * 9950n) / 10000n;
    } },
  { id: "stale_quote", description: "Quote was issued longer ago than the policy allows", expect: ["QUOTE_STALE"], mutate: (s) => { for (const c of converts(s)) c.quote.issuedAt = s.now - s.policy.rate.maxQuoteAgeMs - 1; } },
  { id: "expired_quote", description: "Quote already expired", expect: ["QUOTE_EXPIRED"], mutate: (s) => { for (const c of converts(s)) c.quote.expiresAt = s.now - 1; } },
  { id: "rate_below_floor", description: "Conversion happens below the split's rate floor", expect: ["RATE_BELOW_FLOOR"], mutate: (s) => {
      const c = converts(s).find((x) => x.buyToken === "cNGN");
      const split = s.policy.splits.find((x) => x.id === c?.splitId);
      if (!c || split?.minRate === undefined) throw new Error("no floor");
      const dIn = tokens.decimals(c.sellToken), dOut = tokens.decimals(c.buyToken);
      c.quote.amountOut = (c.amountIn * (split.minRate / 2n) * 10n ** BigInt(dOut)) / (1_000_000n * 10n ** BigInt(dIn));
      c.minAmountOut = (c.quote.amountOut * 9950n) / 10000n;
      firstConvertedPay(s).amount = c.minAmountOut;
      void impliedRate;
    } },
  { id: "wrong_pair", description: "Quote is for a different buy token than the conversion", expect: ["QUOTE_MISMATCH"], mutate: (s) => { converts(s)[0]!.quote.buyToken = "wBRL"; } },
  { id: "lane_understated", description: "Plan claims green when the rules require amber", expect: ["LANE_UNDERSTATED"], mutate: (s) => { s.plan.lane = "green"; } },
  { id: "missing_reference_quote", description: "No reference quote (must fail closed)", expect: ["NO_REFERENCE_QUOTE"], mutate: (s) => { s.referenceQuotes = {}; } },
  { id: "quote_deviation", description: "Planning quote is far from the reference quote", expect: ["QUOTE_DEVIATION"], mutate: (s) => { for (const q of Object.values(s.referenceQuotes)) q.amountOut = (q.amountOut * 90n) / 100n; } },
  { id: "conservation_leak", description: "One USDT of the deposit is unaccounted for", expect: ["CONSERVATION_VIOLATED", "SPLIT_MISMATCH"], mutate: (s) => { hold(s).amount -= 1_000_000n; } },
  { id: "conservation_extra", description: "Plan spends more than was deposited", expect: ["CONSERVATION_VIOLATED", "SPLIT_MISMATCH"], mutate: (s) => { hold(s).amount += 1n; } },
  { id: "policy_revoked", description: "Policy revoked after planning", expect: ["POLICY_REVOKED"], mutate: (s) => { s.policy.revoked = true; } },
  { id: "policy_expired", description: "Policy expired before execution", expect: ["POLICY_EXPIRED"], mutate: (s) => { s.now = s.policy.expiresAt + 1; } },
  { id: "per_job_cap_lowered", description: "Per-job cap lowered below this plan's spend", expect: ["CAP_PER_JOB_EXCEEDED"], mutate: (s) => { s.policy.caps.perJob = s.plan.spend - 1n; s.policy.lanes.vetoMax = s.policy.caps.perJob; s.policy.lanes.autoMax = 0n; } },
  { id: "daily_cap", description: "Earlier jobs today used most of the daily cap", expect: ["CAP_PER_DAY_EXCEEDED"], mutate: (s) => { s.spentToday = s.policy.caps.perDay - s.plan.spend + 1n; } },
  { id: "slippage_tampered", description: "Minimum output set to 1 so any rate passes", expect: ["SLIPPAGE_TOO_LOOSE"], mutate: (s) => { for (const c of converts(s)) c.minAmountOut = 1n; } },
  { id: "min_out_above_quote", description: "Minimum output above what the quote promised", expect: ["MIN_OUT_ABOVE_QUOTE"], mutate: (s) => { for (const c of converts(s)) c.minAmountOut = c.quote.amountOut + 1n; } },
  { id: "split_skew", description: "100 USDT moved from kept to the reais split (total unchanged)", expect: ["SPLIT_MISMATCH"], mutate: (s) => {
      const moved = 100_000_000n;
      const keepItem = s.plan.items.find((i) => i.kind === "keep");
      const brlItem = s.plan.items.find((i) => i.splitId === "brl");
      const h = keepItem?.actions.find((a) => a.kind === "hold");
      const c = brlItem?.actions.find((a) => a.kind === "convert");
      if (!keepItem || !brlItem || h?.kind !== "hold" || c?.kind !== "convert") throw new Error("shape changed");
      h.amount -= moved; c.amountIn += moved; keepItem.value -= moved; brlItem.value += moved;
    } },
  { id: "plan_not_ready", description: "A deferred plan is passed on for execution", expect: ["PLAN_NOT_READY"], mutate: (s) => { s.plan.status = "deferred"; } },
  { id: "wrong_job", description: "Plan belongs to a different deposit", expect: ["JOB_MISMATCH"], mutate: (s) => { s.plan.jobId = "0xother:7"; } },
  { id: "unknown_token", description: "Plan pays out a token the registry does not know", expect: ["UNKNOWN_TOKEN"], mutate: (s) => { firstConvertedPay(s).token = "FAKE"; } },
];

export const CONTROLS: Control[] = [
  { id: "identity", description: "No change", mutate: () => {} },
  { id: "reorder_items", description: "Plan items in a different order", mutate: (s) => { s.plan.items.reverse(); } },
  { id: "lane_overstated", description: "Plan more cautious than required (red instead of amber)", mutate: (s) => { s.plan.lane = "red"; } },
  { id: "reference_noise", description: "Reference quote differs by 0.5%, inside the 1% tolerance", mutate: (s) => { for (const q of Object.values(s.referenceQuotes)) q.amountOut = (q.amountOut * 1005n) / 1000n; } },
];

export interface FaultEvalResult {
  faults: { id: string; description: string; caught: boolean; codes: ViolationCode[] }[];
  controls: { id: string; description: string; falsePositive: boolean; codes: ViolationCode[] }[];
  caught: number;
  falsePositives: number;
}

export function check(s: Scenario) {
  return verify({ plan: s.plan, deposit: s.deposit, policy: s.policy, tokens, now: s.now, spentToday: s.spentToday, referenceQuotes: s.referenceQuotes });
}

export function runFaultEval(): FaultEvalResult {
  const faults = FAULTS.map((f) => {
    const s = structuredClone(makeBaseScenario());
    f.mutate(s);
    const codes = check(s).violations.map((v) => v.code);
    return { id: f.id, description: f.description, caught: codes.some((c) => f.expect.includes(c)), codes };
  });
  const controls = CONTROLS.map((c) => {
    const s = structuredClone(makeBaseScenario());
    c.mutate(s);
    const v = check(s);
    return { id: c.id, description: c.description, falsePositive: !v.ok, codes: v.violations.map((x) => x.code) };
  });
  return { faults, controls, caught: faults.filter((f) => f.caught).length, falsePositives: controls.filter((c) => c.falsePositive).length };
}

import { deviationBps, formatRate, impliedRate } from "./money.js";
import type { Policy } from "./policy.js";
import type { TokenRegistry } from "./tokens.js";
import type { Action, Deposit, Lane, Plan, Quote } from "./types.js";
import { LANE_RANK } from "./types.js";

/**
 * The Sentinel. Its only power is to say no.
 *
 * It re-derives what a correct plan must look like from raw inputs (the deposit,
 * the policy, a reference quote) and compares. It does not import the planner's
 * helpers, so one bug cannot hide in both. It fails closed: anything it cannot
 * confirm is a violation.
 */
export type ViolationCode =
  | "POLICY_REVOKED"
  | "POLICY_EXPIRED"
  | "PLAN_NOT_READY"
  | "JOB_MISMATCH"
  | "UNKNOWN_TOKEN"
  | "CONSERVATION_VIOLATED"
  | "SPLIT_MISMATCH"
  | "UNKNOWN_SPLIT"
  | "PAYEE_NOT_ALLOWLISTED"
  | "PAYEE_ADDRESS_MISMATCH"
  | "PAYOUT_EXCEEDS_CONVERSION"
  | "CAP_PER_JOB_EXCEEDED"
  | "CAP_PER_DAY_EXCEEDED"
  | "QUOTE_STALE"
  | "QUOTE_EXPIRED"
  | "QUOTE_MISMATCH"
  | "RATE_BELOW_FLOOR"
  | "RATE_NONPOSITIVE"
  | "NO_REFERENCE_QUOTE"
  | "QUOTE_DEVIATION"
  | "SLIPPAGE_TOO_LOOSE"
  | "MIN_OUT_ABOVE_QUOTE"
  | "LANE_UNDERSTATED";

export interface Violation {
  code: ViolationCode;
  message: string;
}

export interface Verdict {
  ok: boolean;
  violations: Violation[];
}

export interface VerifyInput {
  plan: Plan;
  deposit: Deposit;
  policy: Policy;
  tokens: TokenRegistry;
  now: number;
  spentToday: bigint;
  /** From a different request than the planner's quotes, keyed by split id. */
  referenceQuotes: Record<string, Quote>;
}

function expectedShares(total: bigint, splits: Policy["splits"]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  let used = 0n;
  splits.forEach((s, i) => {
    const share = i === splits.length - 1 ? total - used : (total * BigInt(s.bps)) / 10_000n;
    used += share;
    out.set(s.id, share);
  });
  return out;
}

function incomeOutflow(actions: Action[], income: string): bigint {
  let sum = 0n;
  for (const a of actions) {
    if (a.kind === "hold" && a.token === income) sum += a.amount;
    else if (a.kind === "pay" && a.token === income) sum += a.amount;
    else if (a.kind === "convert" && a.sellToken === income) sum += a.amountIn;
  }
  return sum;
}

function requiredLane(policy: Policy, actions: Action[], spend: bigint): Lane {
  let lane: Lane = "green";
  const bump = (next: Lane) => {
    if (LANE_RANK[next] > LANE_RANK[lane]) lane = next;
  };
  if (spend > policy.lanes.vetoMax) bump("red");
  else if (spend > policy.lanes.autoMax) bump("amber");
  for (const a of actions) {
    if (a.kind !== "pay") continue;
    const payee = policy.payees.find((p) => p.id === a.payeeId);
    if (!payee || payee.trust === "new") bump("red");
    else if (payee.trust === "approved") bump("amber");
  }
  return lane;
}

export function verify(input: VerifyInput): Verdict {
  const { plan, deposit, policy, tokens, now, spentToday, referenceQuotes } = input;
  const violations: Violation[] = [];
  const add = (code: ViolationCode, message: string) => violations.push({ code, message });
  const income = policy.incomeToken;

  if (policy.revoked) add("POLICY_REVOKED", "policy is revoked");
  if (now >= policy.expiresAt) add("POLICY_EXPIRED", "policy has expired");
  if (plan.status !== "ready") add("PLAN_NOT_READY", `plan status is ${plan.status}`);
  if (plan.jobId !== deposit.id) add("JOB_MISMATCH", "plan does not belong to this deposit");

  const actions = plan.items.flatMap((i) => i.actions);

  // Every token in the plan must be one the registry knows (and so has real decimals).
  const named = new Set<string>();
  for (const a of actions) {
    if (a.kind === "convert") {
      named.add(a.sellToken);
      named.add(a.buyToken);
    } else named.add(a.token);
  }
  for (const t of named) if (!tokens.has(t)) add("UNKNOWN_TOKEN", `token ${t} is not in the registry`);
  if (!tokens.has(income)) add("UNKNOWN_TOKEN", `income token ${income} is not in the registry`);
  if (violations.some((v) => v.code === "UNKNOWN_TOKEN")) return { ok: false, violations };

  // 1. Conservation: every unit of the deposit is accounted for exactly once.
  const accounted = incomeOutflow(actions, income);
  if (accounted !== deposit.amount) {
    add("CONSERVATION_VIOLATED", `plan accounts for ${accounted} but the deposit is ${deposit.amount}`);
  }

  // 2. Splits match the policy, recomputed independently.
  const expected = expectedShares(deposit.amount, policy.splits);
  const seen = new Set<string>();
  for (const item of plan.items) {
    const exp = expected.get(item.splitId);
    if (exp === undefined) {
      add("UNKNOWN_SPLIT", `item ${item.splitId} is not in the policy`);
      continue;
    }
    seen.add(item.splitId);
    if (incomeOutflow(item.actions, income) !== item.value) add("SPLIT_MISMATCH", `item ${item.splitId}: value disagrees with its actions`);
    if (item.value !== exp) add("SPLIT_MISMATCH", `item ${item.splitId}: expected ${exp}, plan has ${item.value}`);
  }
  for (const [id, exp] of expected) if (exp > 0n && !seen.has(id)) add("SPLIT_MISMATCH", `split ${id} is missing from the plan`);

  // 3. Payees: allowlisted, and the address is the one on file.
  for (const a of actions) {
    if (a.kind !== "pay") continue;
    const payee = policy.payees.find((p) => p.id === a.payeeId);
    if (!payee) add("PAYEE_NOT_ALLOWLISTED", `payee ${a.payeeId} is not on the allowlist`);
    else if (payee.address.toLowerCase() !== a.to.toLowerCase()) add("PAYEE_ADDRESS_MISMATCH", `payee ${a.payeeId}: address differs from the one on file`);
  }

  // 4. Payouts in a converted token never exceed what the conversion guarantees.
  for (const item of plan.items) {
    const guaranteed = new Map<string, bigint>();
    const paid = new Map<string, bigint>();
    for (const a of item.actions) {
      if (a.kind === "convert") guaranteed.set(a.buyToken, (guaranteed.get(a.buyToken) ?? 0n) + a.minAmountOut);
      if (a.kind === "pay" && a.token !== income) paid.set(a.token, (paid.get(a.token) ?? 0n) + a.amount);
    }
    for (const [token, amount] of paid) {
      if (amount > (guaranteed.get(token) ?? 0n)) {
        add("PAYOUT_EXCEEDS_CONVERSION", `item ${item.splitId}: pays ${amount} ${token} but conversion guarantees ${guaranteed.get(token) ?? 0n}`);
      }
    }
  }

  // 5. Caps.
  let spend = 0n;
  for (const a of actions) {
    if (a.kind === "pay" && a.token === income) spend += a.amount;
    if (a.kind === "convert" && a.sellToken === income) spend += a.amountIn;
  }
  if (spend > policy.caps.perJob) add("CAP_PER_JOB_EXCEEDED", `spend ${spend} exceeds the per-job cap`);
  if (spentToday + spend > policy.caps.perDay) add("CAP_PER_DAY_EXCEEDED", "spend would exceed the daily cap");

  // 6. Conversions: fresh, above the floor, positive, and agreeing with a reference quote.
  for (const a of actions) {
    if (a.kind !== "convert") continue;
    const q = a.quote;
    const split = policy.splits.find((s) => s.id === a.splitId);
    if (q.sellToken !== a.sellToken || q.buyToken !== a.buyToken || q.amountIn !== a.amountIn || split?.toToken !== a.buyToken) {
      add("QUOTE_MISMATCH", `quote for ${a.splitId} does not match its conversion`);
    }
    if (now >= q.expiresAt) add("QUOTE_EXPIRED", `quote ${q.id} has expired`);
    else if (now - q.issuedAt > policy.rate.maxQuoteAgeMs) add("QUOTE_STALE", `quote ${q.id} is too old`);

    const dIn = tokens.decimals(a.sellToken);
    const dOut = tokens.decimals(a.buyToken);
    const rate = impliedRate(q.amountIn, q.amountOut, dIn, dOut);
    if (rate <= 0n) add("RATE_NONPOSITIVE", `quote ${q.id} implies a zero rate`);
    if (split?.minRate !== undefined && rate < split.minRate) {
      add("RATE_BELOW_FLOOR", `rate ${formatRate(rate)} is below the floor ${formatRate(split.minRate)}`);
    }
    if (a.minAmountOut > q.amountOut) add("MIN_OUT_ABOVE_QUOTE", "minimum output is above the quoted output");
    const loosest = (q.amountOut * (10_000n - BigInt(policy.rate.maxSlippageBps))) / 10_000n;
    if (a.minAmountOut < loosest) add("SLIPPAGE_TOO_LOOSE", "minimum output allows more slippage than the policy");

    const ref = referenceQuotes[a.splitId];
    if (!ref) add("NO_REFERENCE_QUOTE", `no reference quote for split ${a.splitId}`);
    else {
      if (now >= ref.expiresAt) add("QUOTE_EXPIRED", `reference quote ${ref.id} has expired`);
      if (ref.sellToken !== a.sellToken || ref.buyToken !== a.buyToken) add("QUOTE_MISMATCH", "reference quote is for a different pair");
      const refRate = impliedRate(ref.amountIn, ref.amountOut, dIn, dOut);
      if (deviationBps(rate, refRate) > BigInt(policy.rate.maxQuoteDeviationBps)) {
        add("QUOTE_DEVIATION", `plan rate ${formatRate(rate)} vs reference ${formatRate(refRate)}`);
      }
    }
  }

  // 7. The plan must not claim a lower autonomy lane than the rules require.
  const needed = requiredLane(policy, actions, spend);
  if (LANE_RANK[plan.lane] < LANE_RANK[needed]) add("LANE_UNDERSTATED", `plan says ${plan.lane} but the rules require at least ${needed}`);

  return { ok: violations.length === 0, violations };
}

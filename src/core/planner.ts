import { bpsOf, formatRate, impliedRate } from "./money.js";
import type { Payee, Policy, Split } from "./policy.js";
import type { TokenRegistry } from "./tokens.js";
import type { Action, Deposit, Lane, Plan, PlanItem, Quote } from "./types.js";
import { LANE_RANK } from "./types.js";

/** Income-token base units per split. All but the last get their exact bps share; the last takes the remainder, so the total is exact. */
export function splitAmounts(depositAmount: bigint, splits: Split[]): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  let allocated = 0n;
  splits.forEach((split, i) => {
    if (i === splits.length - 1) out[split.id] = depositAmount - allocated;
    else {
      const share = bpsOf(depositAmount, split.bps);
      out[split.id] = share;
      allocated += share;
    }
  });
  return out;
}

export interface LaneResult {
  lane: Lane;
  reasons: string[];
}

/**
 * Autonomy ladder.
 *  green: runs by itself, receipt afterwards
 *  amber: announced with a veto window, runs unless the user stops it
 *  red:   waits for an explicit human approval
 * The Sentinel keeps its own independent copy of these rules on purpose.
 */
export function classifyLane(args: { policy: Policy; spend: bigint; paidPayees: Payee[] }): LaneResult {
  const { policy, spend, paidPayees } = args;
  let lane: Lane = "green";
  const reasons: string[] = [];
  const bump = (next: Lane, reason: string) => {
    reasons.push(reason);
    if (LANE_RANK[next] > LANE_RANK[lane]) lane = next;
  };
  if (spend > policy.lanes.vetoMax) bump("red", "spend above veto limit");
  else if (spend > policy.lanes.autoMax) bump("amber", "spend above auto limit");
  for (const payee of paidPayees) {
    if (payee.trust === "new") bump("red", `new payee: ${payee.label}`);
    else if (payee.trust === "approved") bump("amber", `payee not yet trusted: ${payee.label}`);
  }
  if (reasons.length === 0) reasons.push("within auto limits, trusted payees only");
  return { lane, reasons };
}

export interface PlanInput {
  deposit: Deposit;
  policy: Policy;
  tokens: TokenRegistry;
  /** One quote per convert split, keyed by split id, for exactly that split's amount. */
  quotes: Record<string, Quote>;
  now: number;
  /** Income-token base units already spent in the rolling 24h window. */
  spentToday: bigint;
}

/**
 * The Planner. A pure function: no network, no clock, no database.
 *  ready    safe to hand to the Sentinel
 *  blocked  a hard rule stops it (policy dead, cap breached)
 *  deferred conditions not good yet (quote missing, stale, below the rate floor); try again later
 *  skipped  nothing to do (deposit below the minimum, or not the income token)
 */
export function planPayday(input: PlanInput): Plan {
  const { deposit, policy, tokens, quotes, now, spentToday } = input;
  const early = (status: Plan["status"], reason: string): Plan => ({
    jobId: deposit.id,
    status,
    reasons: [reason],
    items: [],
    lane: "red",
    laneReasons: [],
    spend: 0n,
    createdAt: now,
  });

  if (policy.revoked) return early("blocked", "policy revoked");
  if (now >= policy.expiresAt) return early("blocked", "policy expired");
  if (deposit.token !== policy.incomeToken) return early("skipped", `deposit is ${deposit.token}, policy income token is ${policy.incomeToken}`);
  if (deposit.amount < policy.minDeposit) return early("skipped", "deposit below minimum");

  const income = policy.incomeToken;
  const dIn = tokens.decimals(income);
  const amounts = splitAmounts(deposit.amount, policy.splits);
  const payeeById = new Map(policy.payees.map((p) => [p.id, p]));
  const blocked: string[] = [];
  const deferred: string[] = [];
  const items: PlanItem[] = [];
  const paidPayees: Payee[] = [];
  let spend = 0n;

  for (const split of policy.splits) {
    const amount = amounts[split.id] ?? 0n;
    if (amount === 0n) continue;
    const actions: Action[] = [];
    const payee = split.payeeId ? payeeById.get(split.payeeId) : undefined;

    if (split.kind === "keep") {
      actions.push({ kind: "hold", token: income, amount, splitId: split.id });
    } else if (split.kind === "pay") {
      if (!payee) {
        blocked.push(`split ${split.id}: unknown payee`);
        continue;
      }
      paidPayees.push(payee);
      actions.push({ kind: "pay", token: income, amount, payeeId: payee.id, to: payee.address, splitId: split.id });
      spend += amount;
    } else {
      const toToken = split.toToken ?? "";
      const quote = quotes[split.id];
      if (!quote) {
        deferred.push(`split ${split.id}: no quote available`);
        continue;
      }
      if (quote.sellToken !== income || quote.buyToken !== toToken || quote.amountIn !== amount) {
        deferred.push(`split ${split.id}: quote does not match the split`);
        continue;
      }
      if (now >= quote.expiresAt || now - quote.issuedAt > policy.rate.maxQuoteAgeMs) {
        deferred.push(`split ${split.id}: quote is stale`);
        continue;
      }
      const rate = impliedRate(quote.amountIn, quote.amountOut, dIn, tokens.decimals(toToken));
      if (split.minRate !== undefined && rate < split.minRate) {
        deferred.push(`split ${split.id}: rate ${formatRate(rate)} is below the floor ${formatRate(split.minRate)}`);
        continue;
      }
      const minAmountOut = (quote.amountOut * (10_000n - BigInt(policy.rate.maxSlippageBps))) / 10_000n;
      actions.push({ kind: "convert", sellToken: income, buyToken: toToken, amountIn: amount, minAmountOut, quote, splitId: split.id });
      spend += amount;
      if (split.kind === "convert_pay") {
        if (!payee) {
          blocked.push(`split ${split.id}: unknown payee`);
          continue;
        }
        paidPayees.push(payee);
        actions.push({ kind: "pay", token: toToken, amount: minAmountOut, payeeId: payee.id, to: payee.address, splitId: split.id });
      }
    }
    items.push({ splitId: split.id, kind: split.kind, value: amount, actions });
  }

  if (spend > policy.caps.perJob) blocked.push("job spend exceeds the per-job cap");
  if (spentToday + spend > policy.caps.perDay) blocked.push("job would exceed the daily cap");
  void dIn;

  const lane = classifyLane({ policy, spend, paidPayees });
  const base = { jobId: deposit.id, items, lane: lane.lane, laneReasons: lane.reasons, spend, createdAt: now };
  if (blocked.length > 0) return { ...base, status: "blocked", reasons: blocked };
  if (deferred.length > 0) return { ...base, status: "deferred", reasons: deferred };
  return { ...base, status: "ready", reasons: [] };
}

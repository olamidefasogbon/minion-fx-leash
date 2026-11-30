import { TransientError } from "./errors.js";
import { convertAmount, deviationBps, formatUnits, impliedRate } from "./money.js";
import type { Executor, Clock, Ledger, Notifier, QuoteProvider } from "./ports.js";
import { planPayday, splitAmounts } from "./planner.js";
import type { Policy } from "./policy.js";
import { verify, type Verdict, type ViolationCode } from "./sentinel.js";
import type { JobState } from "./states.js";
import type { TokenRegistry } from "./tokens.js";
import type { Deposit, Lane, Plan, Quote } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface Deps {
  clock: Clock;
  tokens: TokenRegistry;
  /** Prices used to plan (indicative: cheap, no inventory reserved). */
  quotes: QuoteProvider;
  /** Prices the Sentinel compares against. Ask a different source or a separate request. */
  reference: QuoteProvider;
  /** Binding prices fetched right before execution. May be the same provider as `quotes`. */
  firm: QuoteProvider;
  executor: Executor;
  notifier: Notifier;
  ledger: Ledger;
  /** Injectable so tests can prove the Sentinel catches a buggy planner. */
  planner?: typeof planPayday;
  retry?: { attempts: number; backoffMs: number };
  /** How long a red-lane approval may wait before the job expires. */
  approvalTimeoutMs?: number;
}

export interface Receipt {
  jobId: string;
  owner: string;
  depositTx: string;
  lane: Lane;
  /** Income-token base units spent. */
  spend: bigint;
  txs: { label: string; txHash: string }[];
  /** Buy-token base units gained versus each split's baseline rate. Only for splits that set one. */
  savingsVsBaseline: Record<string, bigint>;
  completedAt: number;
}

export interface JobOutcome {
  jobId: string;
  state: JobState;
  txHashes: string[];
  plan?: Plan;
  verdict?: Verdict;
  receipt?: Receipt;
  /** True when this deposit had already been processed and nothing was done. */
  duplicate?: boolean;
}

async function quotesFor(provider: QuoteProvider, policy: Policy, amounts: Record<string, bigint>) {
  const out: Record<string, Quote> = {};
  for (const split of policy.splits) {
    if (split.kind !== "convert_pay" && split.kind !== "convert_keep") continue;
    const amountIn = amounts[split.id] ?? 0n;
    if (amountIn === 0n || !split.toToken) continue;
    try {
      out[split.id] = await provider.getQuote({ sellToken: policy.incomeToken, buyToken: split.toToken, amountIn });
    } catch {
      // A missing quote makes the planner defer and the Sentinel fail closed.
    }
  }
  return out;
}

function buildReceipt(plan: Plan, policy: Policy, tokens: TokenRegistry, deposit: Deposit, txs: Receipt["txs"], at: number): Receipt {
  const savings: Record<string, bigint> = {};
  for (const action of plan.items.flatMap((i) => i.actions)) {
    if (action.kind !== "convert") continue;
    const split = policy.splits.find((s) => s.id === action.splitId);
    if (split?.baselineRate === undefined) continue;
    const atBaseline = convertAmount(action.amountIn, split.baselineRate, tokens.decimals(action.sellToken), tokens.decimals(action.buyToken));
    savings[action.buyToken] = (savings[action.buyToken] ?? 0n) + (action.quote.amountOut - atBaseline);
  }
  return { jobId: plan.jobId, owner: policy.owner, depositTx: deposit.txHash, lane: plan.lane, spend: plan.spend, txs, savingsVsBaseline: savings, completedAt: at };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One deposit, start to finish:
 *  detect -> plan on indicative prices -> Sentinel -> lane (auto / veto window / approval)
 *  -> fetch firm prices -> re-plan -> Sentinel again -> execute with retries -> confirm -> receipt.
 * Prices are checked twice because a human wait can be minutes and a firm quote lives for about a minute.
 * Every step goes to the ledger. Seeing the same deposit again does nothing.
 */
export async function processDeposit(deps: Deps, policy: Policy, deposit: Deposit): Promise<JobOutcome> {
  const { ledger, clock, notifier, executor, tokens } = deps;
  const jobId = deposit.id;
  const owner = policy.owner;
  const planner = deps.planner ?? planPayday;
  const income = policy.incomeToken;

  const existing = ledger.state(jobId);
  if (existing) {
    const txHashes = ledger.entries(jobId).flatMap((e) => (Array.isArray(e.data?.txHashes) ? (e.data?.txHashes as string[]) : []));
    return { jobId, state: existing, txHashes, duplicate: true };
  }

  ledger.append({ jobId, state: "DETECTED", at: clock.now(), note: `deposit of ${formatUnits(deposit.amount, tokens.has(deposit.token) ? tokens.decimals(deposit.token) : 6)} ${deposit.token}` });

  const amounts = splitAmounts(deposit.amount, policy.splits);
  const spentToday = () => ledger.spentSince(owner, clock.now() - DAY_MS);

  const [planQuotes, referenceQuotes] = await Promise.all([quotesFor(deps.quotes, policy, amounts), quotesFor(deps.reference, policy, amounts)]);
  const plan = planner({ deposit, policy, tokens, quotes: planQuotes, now: clock.now(), spentToday: spentToday() });
  ledger.append({ jobId, state: "PLANNED", at: clock.now(), note: `plan ${plan.status}, lane ${plan.lane}`, data: { reasons: plan.reasons, laneReasons: plan.laneReasons } });

  if (plan.status !== "ready") {
    const terminal: Record<Exclude<Plan["status"], "ready">, JobState> = { skipped: "SKIPPED", deferred: "DEFERRED", blocked: "BLOCKED" };
    const state = terminal[plan.status];
    ledger.append({ jobId, state, at: clock.now(), note: plan.reasons.join("; ") });
    await notifier.info(owner, `Job ${jobId} ${plan.status}: ${plan.reasons.join("; ")}`);
    return { jobId, state, txHashes: [], plan };
  }

  const check = (p: Plan, refs: Record<string, Quote>): Verdict =>
    verify({ plan: p, deposit, policy, tokens, now: clock.now(), spentToday: spentToday(), referenceQuotes: refs });

  const sentinelStop = async (verdict: Verdict, stage: string): Promise<JobOutcome> => {
    const codes = verdict.violations.map((v) => v.code);
    ledger.append({ jobId, state: "BLOCKED_BY_SENTINEL", at: clock.now(), note: `${stage}: ${codes.join(", ")}`, data: { violations: verdict.violations } });
    await executor.pause?.(`Sentinel blocked job ${jobId}: ${codes.join(", ")}`);
    await notifier.info(owner, `Sentinel blocked job ${jobId} (${stage}): ${codes.join(", ")}. Minions are paused.`);
    return { jobId, state: "BLOCKED_BY_SENTINEL", txHashes: [], plan, verdict };
  };

  let verdict = check(plan, referenceQuotes);
  if (!verdict.ok) return sentinelStop(verdict, "plan check");
  ledger.append({ jobId, state: "VERIFIED", at: clock.now(), note: "Sentinel agrees with the plan" });

  if (plan.lane !== "green") {
    ledger.append({ jobId, state: "AWAITING_HUMAN", at: clock.now(), note: `lane ${plan.lane}` });
    let proceed: boolean;
    let endState: JobState = "CANCELLED";
    if (plan.lane === "amber") {
      proceed = (await notifier.announce(owner, plan, policy.lanes.vetoWindowMs)) === "proceed";
    } else {
      const decision = await notifier.requestApproval(owner, plan, deps.approvalTimeoutMs ?? 6 * 60 * 60 * 1000);
      proceed = decision === "approved";
      if (decision === "timeout") endState = "EXPIRED";
    }
    if (!proceed) {
      ledger.append({ jobId, state: endState, at: clock.now(), note: "human did not approve" });
      return { jobId, state: endState, txHashes: [], plan, verdict };
    }
  }

  // Execution phase: binding prices, re-plan, re-verify.
  const [firmQuotes, referenceNow] = await Promise.all([quotesFor(deps.firm, policy, amounts), quotesFor(deps.reference, policy, amounts)]);
  const finalPlan = planner({ deposit, policy, tokens, quotes: firmQuotes, now: clock.now(), spentToday: spentToday() });
  if (finalPlan.status !== "ready") {
    const state: JobState = finalPlan.status === "blocked" ? "BLOCKED" : "DEFERRED";
    ledger.append({ jobId, state, at: clock.now(), note: `at execution: ${finalPlan.reasons.join("; ") || finalPlan.status}` });
    await notifier.info(owner, `Job ${jobId} not executed: ${finalPlan.reasons.join("; ") || finalPlan.status}`);
    return { jobId, state, txHashes: [], plan: finalPlan };
  }
  // The human approved a price. If the firm price drifted past tolerance, they must look again.
  for (const item of finalPlan.items) {
    for (const a of item.actions) {
      if (a.kind !== "convert") continue;
      const before = plan.items.flatMap((i) => i.actions).find((x) => x.kind === "convert" && x.splitId === a.splitId);
      if (before?.kind !== "convert") continue;
      const dIn = tokens.decimals(a.sellToken);
      const dOut = tokens.decimals(a.buyToken);
      const drift = deviationBps(impliedRate(a.quote.amountIn, a.quote.amountOut, dIn, dOut), impliedRate(before.quote.amountIn, before.quote.amountOut, dIn, dOut));
      if (drift > BigInt(policy.rate.maxQuoteDeviationBps)) {
        ledger.append({ jobId, state: "DEFERRED", at: clock.now(), note: `rate moved ${drift} bps since the plan was approved` });
        await notifier.info(owner, `Job ${jobId} deferred: the rate moved ${drift} bps since you were asked. It will be re-planned.`);
        return { jobId, state: "DEFERRED", txHashes: [], plan: finalPlan };
      }
    }
  }
  verdict = check(finalPlan, referenceNow);
  if (!verdict.ok) return sentinelStop(verdict, "execution check");

  ledger.append({ jobId, state: "SUBMITTED", at: clock.now(), note: "executing" });
  ledger.recordSpend(owner, jobId, finalPlan.spend, clock.now());

  const retry = deps.retry ?? { attempts: 3, backoffMs: 250 };
  const txs: Receipt["txs"] = [];
  let index = 0;
  for (const action of finalPlan.items.flatMap((i) => i.actions)) {
    if (action.kind === "hold") continue;
    const key = `${jobId}:${index++}`;
    const label = `${action.kind} ${action.splitId}`;
    let lastError: unknown;
    let sent = false;
    for (let attempt = 1; attempt <= retry.attempts && !sent; attempt++) {
      try {
        const { txHash } = await executor.execute(action, { jobId, idempotencyKey: key });
        txs.push({ label, txHash });
        sent = true;
      } catch (err) {
        lastError = err;
        if (!(err instanceof TransientError)) break;
        if (retry.backoffMs > 0) await sleep(retry.backoffMs * attempt);
      }
    }
    if (!sent) {
      const done = txs.map((t) => t.txHash);
      ledger.append({ jobId, state: "FAILED", at: clock.now(), note: `${label} failed: ${String(lastError)}`, data: { txHashes: done, partial: done.length > 0 } });
      await notifier.info(owner, `Job ${jobId} failed at "${label}". ${done.length} earlier step(s) already confirmed. Needs a human.`);
      return { jobId, state: "FAILED", txHashes: done, plan: finalPlan, verdict };
    }
  }

  const txHashes = txs.map((t) => t.txHash);
  ledger.append({ jobId, state: "CONFIRMED", at: clock.now(), note: `${txHashes.length} transaction(s) confirmed`, data: { txHashes } });
  const receipt = buildReceipt(finalPlan, policy, tokens, deposit, txs, clock.now());
  ledger.append({ jobId, state: "RECEIPTED", at: clock.now(), note: "receipt written", data: { receipt: JSON.parse(JSON.stringify(receipt, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) } });
  await notifier.info(owner, `Payday done: spent ${formatUnits(finalPlan.spend, tokens.decimals(income))} ${income} across ${txHashes.length} transaction(s).`);
  return { jobId, state: "RECEIPTED", txHashes, plan: finalPlan, verdict, receipt };
}

export type { ViolationCode };

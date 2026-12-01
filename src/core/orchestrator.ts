import { keccakId } from "./ids.js";
import { formatUnits } from "./money.js";
import type { Clock, Ledger, Notifier, PaymentRecord, VaultPort } from "./ports.js";
import { planPayday } from "./planner.js";
import type { Policy } from "./policy.js";
import { verify, type Verdict } from "./sentinel.js";
import type { JobState } from "./states.js";
import type { TokenRegistry } from "./tokens.js";
import type { Deposit, Plan } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface Deps {
  clock: Clock;
  tokens: TokenRegistry;
  vault: Pick<VaultPort, "pause">;
  notifier: Notifier;
  ledger: Ledger;
  /** Injectable so tests can prove the Sentinel catches a buggy planner. */
  planner?: typeof planPayday;
}

export interface JobOutcome {
  jobId: string;
  state: JobState;
  plan?: Plan;
  verdict?: Verdict;
  /** True when this deposit had already been processed and nothing was done. */
  duplicate?: boolean;
}

/**
 * One deposit: detect -> plan -> Sentinel -> record the payments to make.
 * Nothing is sent and nobody is asked here. `settle` sends each payment, and the vault decides
 * on chain whether it pays now, waits for a veto window or needs the owner's approval.
 * Everything is written in one transaction, so a crash leaves either the whole job or none of it.
 */
export async function processDeposit(deps: Deps, policy: Policy, deposit: Deposit): Promise<JobOutcome> {
  const { ledger, clock, notifier, tokens } = deps;
  const jobId = deposit.id;
  const owner = policy.owner;

  const existing = ledger.state(jobId);
  if (existing) return { jobId, state: existing, duplicate: true };

  const now = clock.now();
  const spentToday = ledger.spentSince(owner, now - DAY_MS);
  const plan = (deps.planner ?? planPayday)({ deposit, policy, tokens, quotes: {}, now, spentToday });
  const verdict = plan.status === "ready" ? verify({ plan, deposit, policy, tokens, now, spentToday, referenceQuotes: {} }) : undefined;
  const log = (state: JobState, note: string, data?: Record<string, unknown>) => ledger.append({ jobId, state, at: now, note, data });

  let state: JobState = "SUBMITTED";
  ledger.atomically(() => {
    ledger.registerJob(jobId, owner, now);
    const decimals = tokens.has(deposit.token) ? tokens.decimals(deposit.token) : 6;
    log("DETECTED", `deposit of ${formatUnits(deposit.amount, decimals)} ${deposit.token}`);
    log("PLANNED", `plan ${plan.status}`, { reasons: plan.reasons });
    if (!verdict) {
      state = ({ skipped: "SKIPPED", deferred: "DEFERRED", blocked: "BLOCKED" } as const)[plan.status as "skipped" | "deferred" | "blocked"];
      log(state, plan.reasons.join("; "));
      return;
    }
    if (!verdict.ok) {
      state = "BLOCKED_BY_SENTINEL";
      log(state, verdict.violations.map((v) => v.code).join(", "), { violations: verdict.violations });
      return;
    }
    log("VERIFIED", "Sentinel agrees with the plan");
    const records: PaymentRecord[] = [];
    for (const action of plan.items.flatMap((i) => i.actions)) {
      if (action.kind !== "pay") continue;
      records.push({
        id: keccakId(`${owner.toLowerCase()}|${jobId}|${records.length}`),
        jobId, owner, token: tokens.get(action.token).address, to: action.to, amount: action.amount, status: "queued",
      });
    }
    for (const r of records) ledger.addPayment(r);
    ledger.recordSpend(owner, jobId, plan.spend, now);
    if (records.length === 0) {
      log("SUBMITTED", "nothing to pay");
      log("CONFIRMED", "nothing to pay");
      state = "RECEIPTED";
      log(state, "kept in the vault");
    } else log("SUBMITTED", `${records.length} payment(s) queued for the vault`);
  });

  if (verdict && !verdict.ok) {
    const codes = verdict.violations.map((v) => v.code).join(", ");
    const paused = await deps.vault.pause().catch(() => false);
    await notifier.info(owner, `Sentinel blocked a payday: ${codes}. ${paused ? "The vault is paused on chain" : "The vault was NOT paused on chain, so pause it from your wallet"}`);
  } else if (!verdict) {
    await notifier.info(owner, `Payday ${plan.status}: ${plan.reasons.join("; ")}`);
  }
  return { jobId, state, plan, verdict };
}

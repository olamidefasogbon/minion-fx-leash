import { Refusal } from "./errors.js";
import type { Clock, Ledger, Notifier, PaymentRecord, PaymentStatus, VaultPort } from "./ports.js";
import type { Hex } from "./types.js";

export interface SettleDeps {
  clock: Clock;
  vault: VaultPort;
  ledger: Ledger;
  notifier: Notifier;
}

const FINAL: PaymentStatus[] = ["paid", "cancelled", "void", "refused"];
export const isFinal = (s: PaymentStatus) => FINAL.includes(s);

/**
 * Move one payment forward by at most one transaction. Safe to call again and again:
 * it reads the vault first, saves every hash as soon as it is sent, and the contract refuses a
 * repeated id. So a timeout, a crash or an RPC outage just means "try again next tick".
 *
 * With `send: false` (owner paused the runtime, or the policy no longer allows it) it only reads.
 */
export async function advance(deps: SettleDeps, record: PaymentRecord, send: boolean): Promise<PaymentRecord> {
  const next: PaymentRecord = { ...record, note: undefined };
  const save = (patch: Partial<PaymentRecord>) => {
    Object.assign(next, patch);
    deps.ledger.updatePayment(next);
    return next;
  };

  const state = await deps.vault.state(record);
  if (state === "executed") return save({ status: "paid" });
  if (state === "cancelled") return save({ status: "cancelled" });
  if (state === "void") return save({ status: "void", note: "paused, revoked, expired or payee removed" });
  if (state === "waiting") return save({ status: "waiting" });

  const step = state === "none" ? "proposeTx" : "executeTx";
  const status: PaymentStatus = state === "none" ? "queued" : "waiting";
  const sent: Hex | undefined = record[step];
  // A sent transaction that has not reverted is still in flight (or the RPC is lagging).
  if (sent && (await deps.vault.receipt(sent)) !== "reverted") return save({ status });
  if (!send) return save({ status, note: "held: the runtime is paused" });

  try {
    const hash = state === "none" ? await deps.vault.propose(record) : await deps.vault.execute(record);
    return save({ status, [step]: hash });
  } catch (err) {
    if (!(err instanceof Refusal)) return save({ status, note: `will retry: ${message(err)}` });
    // The period cap frees up later. Every other refusal is final.
    if (err.reason === "CapExceeded") return save({ status, note: "waiting for the next spending period" });
    // Our own earlier send may have landed between the read and this call. The next read settles it.
    if (err.reason === "DuplicatePayment" || err.reason === "NotPending") return save({ status });
    return save({ status: "refused", note: err.reason });
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 160);

/** Advance every unfinished payment of a job, then close the job if all its payments are final. */
export async function settleJob(deps: SettleDeps, jobId: string, send: boolean): Promise<void> {
  const { ledger, clock, notifier } = deps;
  for (const record of ledger.paymentsForJob(jobId)) {
    if (isFinal(record.status)) continue;
    try {
      await advance(deps, record, send);
    } catch (err) {
      ledger.updatePayment({ ...record, note: `will retry: ${message(err)}` });
    }
  }

  const state = ledger.state(jobId);
  if (state !== "SUBMITTED" && state !== "AWAITING_HUMAN") return;
  const records = ledger.paymentsForJob(jobId);
  if (!records.every((r) => isFinal(r.status))) {
    if (state === "SUBMITTED" && records.some((r) => r.status === "waiting")) {
      ledger.append({ jobId, state: "AWAITING_HUMAN", at: clock.now(), note: "waiting on the vault: veto window or your approval" });
    }
    return;
  }

  const owner = records[0]!.owner;
  const paid = records.filter((r) => r.status === "paid");
  const unpaid = records.filter((r) => r.status !== "paid");
  const txHashes = paid.flatMap((r) => r.executeTx ?? r.proposeTx ?? []);
  ledger.atomically(() => {
    const at = clock.now();
    const given = unpaid.reduce((sum, r) => sum + r.amount, 0n);
    if (given > 0n) ledger.recordSpend(owner, jobId, -given, at);
    if (unpaid.length === 0) {
      ledger.append({ jobId, state: "CONFIRMED", at, note: `${paid.length} payment(s) confirmed`, data: { txHashes } });
      ledger.append({ jobId, state: "RECEIPTED", at, note: "receipt written", data: { txHashes } });
    } else {
      const end = unpaid.some((r) => r.status === "refused") ? "FAILED" : unpaid.some((r) => r.status === "cancelled") ? "CANCELLED" : "EXPIRED";
      ledger.append({ jobId, state: end, at, note: `${paid.length} paid, ${unpaid.length} not paid: ${unpaid.map((r) => r.note ?? r.status).join("; ")}`, data: { txHashes } });
    }
  });
  await notifier.info(owner, `Payday closed: ${paid.length} of ${records.length} payment(s) made`);
}

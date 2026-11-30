import { canTransition, type JobState } from "../core/states.js";
import type { Ledger, LedgerEntry } from "../core/ports.js";

/** In-memory ledger for tests and local runs. Production uses SqliteStore. */
export class InMemoryLedger implements Ledger {
  private readonly byJob = new Map<string, LedgerEntry[]>();
  private readonly spends: { owner: string; jobId: string; amount: bigint; at: number }[] = [];

  state(jobId: string): JobState | undefined {
    const list = this.byJob.get(jobId);
    return list?.[list.length - 1]?.state;
  }

  append(entry: LedgerEntry): void {
    const current = this.state(entry.jobId);
    if (!canTransition(current, entry.state)) {
      throw new Error(`illegal transition for ${entry.jobId}: ${current ?? "(none)"} -> ${entry.state}`);
    }
    const list = this.byJob.get(entry.jobId) ?? [];
    list.push(entry);
    this.byJob.set(entry.jobId, list);
  }

  entries(jobId: string): LedgerEntry[] {
    return [...(this.byJob.get(jobId) ?? [])];
  }

  recordSpend(owner: string, jobId: string, amount: bigint, at: number): void {
    this.spends.push({ owner: owner.toLowerCase(), jobId, amount, at });
  }

  spentSince(owner: string, sinceMs: number): bigint {
    const o = owner.toLowerCase();
    return this.spends.filter((s) => s.owner === o && s.at >= sinceMs).reduce((sum, s) => sum + s.amount, 0n);
  }
}

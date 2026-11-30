import { formatUnits } from "../core/money.js";
import type { ApprovalDecision, Notifier, VetoDecision } from "../core/ports.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { Plan } from "../core/types.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

/**
 * Human-in-the-loop through the dashboard. Amber jobs wait out the veto window and proceed unless
 * vetoed; red jobs wait for an explicit approval. Decisions arrive via the HTTP API (store.decide).
 */
export class StoreNotifier implements Notifier {
  constructor(
    private readonly store: SqliteStore,
    private readonly tokens: TokenRegistry,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly pollMs = 1000,
  ) {}

  async info(owner: string, message: string): Promise<void> {
    this.store.addMessage(owner, message, this.now());
  }

  private summary(plan: Plan): string {
    const parts: string[] = [];
    for (const item of plan.items) {
      for (const a of item.actions) {
        if (a.kind === "pay") parts.push(`pay ${formatUnits(a.amount, this.tokens.decimals(a.token))} ${a.token} to ${a.payeeId}`);
        if (a.kind === "convert") parts.push(`convert ${formatUnits(a.amountIn, this.tokens.decimals(a.sellToken))} ${a.sellToken} to ${a.buyToken}`);
        if (a.kind === "hold") parts.push(`keep ${formatUnits(a.amount, this.tokens.decimals(a.token))} ${a.token}`);
      }
    }
    return parts.join("; ");
  }

  private async wait(owner: string, plan: Plan, lane: string, timeoutMs: number) {
    const createdAt = this.now();
    const deadline = createdAt + timeoutMs;
    this.store.createApproval({ jobId: plan.jobId, owner, lane, summary: this.summary(plan), createdAt, deadline });
    while (this.now() < deadline) {
      const a = this.store.approval(plan.jobId);
      if (a?.decision) return a.decision;
      await this.sleep(this.pollMs);
    }
    return null;
  }

  async announce(owner: string, plan: Plan, windowMs: number): Promise<VetoDecision> {
    const d = await this.wait(owner, plan, "amber", windowMs);
    return d === "vetoed" || d === "rejected" ? "vetoed" : "proceed";
  }

  async requestApproval(owner: string, plan: Plan, timeoutMs: number): Promise<ApprovalDecision> {
    const d = await this.wait(owner, plan, "red", timeoutMs);
    if (d === "approved") return "approved";
    if (d === null) return "timeout";
    return "rejected";
  }
}

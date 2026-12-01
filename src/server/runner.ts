import { processDeposit } from "../core/orchestrator.js";
import type { Clock, Notifier, VaultPort } from "../core/ports.js";
import type { Policy } from "../core/policy.js";
import { settleJob } from "../core/settle.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { Address, Deposit } from "../core/types.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

export interface RunnerDeps {
  store: SqliteStore;
  tokens: TokenRegistry;
  clock: Clock;
  notifier: Notifier;
  vaultFor(owner: Address): VaultPort;
  latestBlock(): Promise<bigint>;
  deposits(args: { policy: Policy; fromBlock: bigint; toBlock: bigint }): Promise<Deposit[]>;
  confirmations: number;
  startBlock?: bigint;
  log?: (msg: string) => void;
}

/**
 * One loop, one transaction sender. For each owner: record new deposits, then move every open
 * payment forward. The latest policy is read on every tick, so a change applies to queued work too.
 */
export class Runner {
  private running = false;
  constructor(private readonly d: RunnerDeps) {}

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const { policy, active } of this.d.store.allPolicies()) {
        try {
          await this.one(policy, active);
        } catch (err) {
          // One owner's outage must not stop the others. The cursor has not moved, so nothing is lost.
          this.d.log?.(`owner ${policy.owner}: ${String(err)}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async one(policy: Policy, active: boolean): Promise<void> {
    const { store, clock, tokens, notifier } = this.d;
    const owner = policy.owner as Address;
    const port = this.d.vaultFor(owner);
    // A Sentinel pause also stops the runtime for this owner, even if the on-chain pause fails.
    const vault: VaultPort = { ...port, pause: () => { store.setActive(owner, false); return port.pause(); } };
    const expiry = store.sessionExpiry(owner);
    const live = active && !policy.revoked && clock.now() < policy.expiresAt && expiry !== undefined && clock.now() < expiry * 1000;

    if (live) {
      const head = (await this.d.latestBlock()) - BigInt(this.d.confirmations);
      const cursor = store.getCursor(owner);
      const from = cursor !== undefined ? cursor + 1n : (this.d.startBlock ?? head);
      if (from <= head) {
        for (const deposit of await this.d.deposits({ policy, fromBlock: from, toBlock: head })) {
          const out = await processDeposit({ clock, tokens, notifier, vault, ledger: store }, policy, deposit);
          this.d.log?.(`job ${out.jobId}: ${out.state}${out.duplicate ? " (duplicate)" : ""}`);
        }
        store.setCursor(owner, head);
      }
    }

    // Re-read: the Sentinel may just have switched this owner off.
    const send = live && store.isActive(owner);
    for (const jobId of store.openJobs(owner)) {
      const allowed = new Set(policy.payees.map((p) => p.address.toLowerCase()));
      const stillListed = store.paymentsForJob(jobId).every((p) => allowed.has(p.to.toLowerCase()));
      await settleJob({ clock, vault, ledger: store, notifier }, jobId, send && stillListed);
    }
  }
}

import type { Address } from "../core/types.js";
import type { Clock, Executor, Notifier, QuoteProvider } from "../core/ports.js";
import { processDeposit, type Deps } from "../core/orchestrator.js";
import type { Policy } from "../core/policy.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { Deposit } from "../core/types.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

export interface RunnerDeps {
  store: SqliteStore;
  tokens: TokenRegistry;
  clock: Clock;
  notifier: Notifier;
  /** Per-owner wiring: quote providers and executor for that owner's wallet. Returns undefined if the owner has no usable session. */
  forOwner(policy: Policy): { quotes: QuoteProvider; reference: QuoteProvider; firm: QuoteProvider; executor: Executor } | undefined;
  /** Latest block number and deposits for the owner's income token in a block range. */
  latestBlock(): Promise<bigint>;
  deposits(args: { policy: Policy; fromBlock: bigint; toBlock: bigint }): Promise<Deposit[]>;
  confirmations: number;
  startBlock?: bigint;
  retry?: Deps["retry"];
  log?: (msg: string) => void;
}

/** Multi-owner loop: for every active policy, read new deposits and run each through the orchestrator. */
export class Runner {
  private running = false;
  private inFlight = new Set<string>();
  constructor(private readonly d: RunnerDeps) {}

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const latest = await this.d.latestBlock();
      const head = latest - BigInt(this.d.confirmations);
      for (const policy of this.d.store.activePolicies()) {
        const owner = policy.owner as Address;
        const wiring = this.d.forOwner(policy);
        if (!wiring) continue;
        const cursor = this.d.store.getCursor(owner);
        const from = cursor !== undefined ? cursor + 1n : (this.d.startBlock ?? head);
        if (from > head) continue;
        const deposits = await this.d.deposits({ policy, fromBlock: from, toBlock: head });
        for (const deposit of deposits) {
          if (this.inFlight.has(deposit.id)) continue;
          this.inFlight.add(deposit.id);
          // Fire and track: a long human wait must not block other owners or later ticks.
          void this.handle(policy, wiring, deposit).finally(() => this.inFlight.delete(deposit.id));
        }
        this.d.store.setCursor(owner, head);
      }
    } finally {
      this.running = false;
    }
  }

  private async handle(policy: Policy, wiring: NonNullable<ReturnType<RunnerDeps["forOwner"]>>, deposit: Deposit): Promise<void> {
    const { store, clock } = this.d;
    store.registerJob(deposit.id, policy.owner, clock.now());
    try {
      const out = await processDeposit(
        { clock, tokens: this.d.tokens, notifier: this.d.notifier, ledger: store, retry: this.d.retry, ...wiring },
        policy,
        deposit,
      );
      this.d.log?.(`job ${out.jobId}: ${out.state}${out.duplicate ? " (duplicate)" : ""}`);
    } catch (err) {
      this.d.log?.(`job ${deposit.id} crashed: ${String(err)}`);
    }
  }
}

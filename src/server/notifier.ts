import type { Notifier } from "../core/ports.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

/** Messages for the dashboard. Approvals are not here: the owner signs them on chain. */
export class StoreNotifier implements Notifier {
  constructor(private readonly store: SqliteStore, private readonly now: () => number) {}
  async info(owner: string, message: string): Promise<void> {
    this.store.addMessage(owner, message, this.now());
  }
}

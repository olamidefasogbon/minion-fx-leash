import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { canTransition, type JobState } from "../core/states.js";
import type { Ledger, LedgerEntry, PaymentRecord, PaymentStatus } from "../core/ports.js";
import type { Address, Hex } from "../core/types.js";
import { parsePolicy, policyToJson, type Policy } from "../core/policy.js";

export interface JobRow {
  jobId: string;
  owner: string;
  state: JobState;
  updatedAt: number;
}

/**
 * SQLite persistence (Node's built-in node:sqlite, Node 22+). One store for everything the
 * server needs: policies, the ledger, spend, payments and cursors. No keys or approvals live here. Multi-user by design: everything is keyed by owner address.
 */
// Loaded through require so bundlers and test runners that do not know node:sqlite leave it alone.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export class SqliteStore implements Ledger {
  readonly db: DatabaseSyncType;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS policies (
        owner TEXT PRIMARY KEY, policy_json TEXT NOT NULL, session_expiry INTEGER,
        active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        note TEXT, data TEXT);
      CREATE INDEX IF NOT EXISTS entries_job ON entries (job_id, id);
      CREATE TABLE IF NOT EXISTS spends (
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, job_id TEXT NOT NULL, amount TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS spends_owner_at ON spends (owner, at);
      CREATE TABLE IF NOT EXISTS cursors (owner TEXT PRIMARY KEY, block TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, owner TEXT NOT NULL, token TEXT NOT NULL, payee TEXT NOT NULL,
        amount TEXT NOT NULL, status TEXT NOT NULL, propose_tx TEXT, execute_tx TEXT, note TEXT);
      CREATE INDEX IF NOT EXISTS payments_job ON payments (job_id);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL);
    `);
  }

  // ---- Ledger ----
  state(jobId: string): JobState | undefined {
    const row = this.db.prepare("SELECT state FROM jobs WHERE job_id = ?").get(jobId) as { state: JobState | "PENDING" } | undefined;
    return row && row.state !== "PENDING" ? row.state : undefined;
  }

  /** The job must be registered with `registerJob` before its first entry. */
  append(entry: LedgerEntry): void {
    const current = this.state(entry.jobId);
    if (!canTransition(current, entry.state)) {
      throw new Error(`illegal transition for ${entry.jobId}: ${current ?? "(none)"} -> ${entry.state}`);
    }
    if (!this.db.prepare("SELECT 1 FROM jobs WHERE job_id = ?").get(entry.jobId)) {
      throw new Error(`job ${entry.jobId} is not registered; call registerJob first`);
    }
    this.atomically(() => {
      this.db
        .prepare("INSERT INTO entries (job_id, state, at, note, data) VALUES (?, ?, ?, ?, ?)")
        .run(entry.jobId, entry.state, entry.at, entry.note ?? null, entry.data ? JSON.stringify(entry.data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : null);
      this.db.prepare("UPDATE jobs SET state = ?, updated_at = ? WHERE job_id = ?").run(entry.state, entry.at, entry.jobId);
    });
  }

  private depth = 0;
  atomically(fn: () => void): void {
    const name = `sp${this.depth++}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      fn();
      this.db.exec(`RELEASE ${name}`);
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    } finally {
      this.depth--;
    }
  }

  registerJob(jobId: string, owner: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO jobs (job_id, owner, state, updated_at) VALUES (?, ?, 'PENDING', ?)").run(jobId, owner.toLowerCase(), at);
  }

  entries(jobId: string): LedgerEntry[] {
    const rows = this.db.prepare("SELECT job_id, state, at, note, data FROM entries WHERE job_id = ? ORDER BY id").all(jobId) as {
      job_id: string; state: JobState; at: number; note: string | null; data: string | null;
    }[];
    return rows.map((r) => ({ jobId: r.job_id, state: r.state, at: r.at, note: r.note ?? undefined, data: r.data ? JSON.parse(r.data) : undefined }));
  }

  recordSpend(owner: string, jobId: string, amount: bigint, at: number): void {
    this.db.prepare("INSERT INTO spends (owner, job_id, amount, at) VALUES (?, ?, ?, ?)").run(owner.toLowerCase(), jobId, amount.toString(), at);
  }

  spentSince(owner: string, sinceMs: number): bigint {
    const rows = this.db.prepare("SELECT amount FROM spends WHERE owner = ? AND at >= ?").all(owner.toLowerCase(), sinceMs) as { amount: string }[];
    return rows.reduce((s, r) => s + BigInt(r.amount), 0n);
  }

  jobsFor(owner: string, limit = 50): JobRow[] {
    const rows = this.db.prepare("SELECT job_id, owner, state, updated_at FROM jobs WHERE owner = ? AND state != 'PENDING' ORDER BY updated_at DESC LIMIT ?").all(owner.toLowerCase(), limit) as {
      job_id: string; owner: string; state: JobState; updated_at: number;
    }[];
    return rows.map((r) => ({ jobId: r.job_id, owner: r.owner, state: r.state, updatedAt: r.updated_at }));
  }

  // ---- Policies and sessions ----
  savePolicy(policy: Policy, now: number): void {
    this.db
      .prepare(
        `INSERT INTO policies (owner, policy_json, active, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(owner) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      )
      .run(policy.owner.toLowerCase(), policyToJson(policy), now);
  }

  getPolicy(owner: string): Policy | undefined {
    const row = this.db.prepare("SELECT policy_json FROM policies WHERE owner = ?").get(owner.toLowerCase()) as { policy_json: string } | undefined;
    return row ? parsePolicy(JSON.parse(row.policy_json)) : undefined;
  }

  allPolicies(): { policy: Policy; active: boolean }[] {
    const rows = this.db.prepare("SELECT policy_json, active FROM policies").all() as { policy_json: string; active: number }[];
    return rows.map((r) => ({ policy: parsePolicy(JSON.parse(r.policy_json)), active: r.active === 1 }));
  }

  isActive(owner: string): boolean {
    const row = this.db.prepare("SELECT active FROM policies WHERE owner = ?").get(owner.toLowerCase()) as { active: number } | undefined;
    return row?.active === 1;
  }

  setActive(owner: string, active: boolean): void {
    this.db.prepare("UPDATE policies SET active = ? WHERE owner = ?").run(active ? 1 : 0, owner.toLowerCase());
  }

  setSessionExpiry(owner: string, expiry: number): void {
    this.db.prepare("UPDATE policies SET session_expiry = ? WHERE owner = ?").run(expiry, owner.toLowerCase());
  }

  sessionExpiry(owner: string): number | undefined {
    const row = this.db.prepare("SELECT session_expiry FROM policies WHERE owner = ?").get(owner.toLowerCase()) as { session_expiry: number | null } | undefined;
    return row?.session_expiry ?? undefined;
  }

  // ---- Payments ----
  addPayment(p: PaymentRecord): void {
    this.db
      .prepare("INSERT INTO payments (id, job_id, owner, token, payee, amount, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.jobId, p.owner.toLowerCase(), p.token, p.to, p.amount.toString(), p.status);
  }

  updatePayment(p: PaymentRecord): void {
    this.db.prepare("UPDATE payments SET status = ?, propose_tx = ?, execute_tx = ?, note = ? WHERE id = ?").run(p.status, p.proposeTx ?? null, p.executeTx ?? null, p.note ?? null, p.id);
  }

  paymentsForJob(jobId: string): PaymentRecord[] {
    return this.paymentRows("job_id = ? ORDER BY rowid", jobId);
  }

  paymentsFor(owner: string, limit = 100): PaymentRecord[] {
    return this.paymentRows(`owner = ? ORDER BY rowid DESC LIMIT ${Math.trunc(limit)}`, owner.toLowerCase());
  }

  /** Jobs with payments still moving. Oldest first. */
  openJobs(owner: string): string[] {
    const rows = this.db.prepare("SELECT job_id FROM jobs WHERE owner = ? AND state IN ('SUBMITTED','AWAITING_HUMAN') ORDER BY updated_at").all(owner.toLowerCase()) as { job_id: string }[];
    return rows.map((r) => r.job_id);
  }

  private paymentRows(where: string, arg: string): PaymentRecord[] {
    const rows = this.db.prepare(`SELECT * FROM payments WHERE ${where}`).all(arg) as {
      id: Hex; job_id: string; owner: string; token: Address; payee: Address; amount: string; status: PaymentStatus; propose_tx: Hex | null; execute_tx: Hex | null; note: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id, jobId: r.job_id, owner: r.owner, token: r.token, to: r.payee, amount: BigInt(r.amount), status: r.status,
      proposeTx: r.propose_tx ?? undefined, executeTx: r.execute_tx ?? undefined, note: r.note ?? undefined,
    }));
  }

  // ---- Cursors and messages ----
  getCursor(owner: string): bigint | undefined {
    const r = this.db.prepare("SELECT block FROM cursors WHERE owner = ?").get(owner.toLowerCase()) as { block: string } | undefined;
    return r ? BigInt(r.block) : undefined;
  }
  setCursor(owner: string, block: bigint): void {
    this.db.prepare("INSERT INTO cursors (owner, block) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET block = excluded.block").run(owner.toLowerCase(), block.toString());
  }

  addMessage(owner: string, text: string, at: number): void {
    this.db.prepare("INSERT INTO messages (owner, at, text) VALUES (?, ?, ?)").run(owner.toLowerCase(), at, text);
  }
  messages(owner: string, limit = 50): { at: number; text: string }[] {
    return this.db.prepare("SELECT at, text FROM messages WHERE owner = ? ORDER BY id DESC LIMIT ?").all(owner.toLowerCase(), limit) as { at: number; text: string }[];
  }
}

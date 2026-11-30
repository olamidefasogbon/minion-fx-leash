import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { canTransition, type JobState } from "../core/states.js";
import type { Ledger, LedgerEntry } from "../core/ports.js";
import { parsePolicy, policyToJson, type Policy } from "../core/policy.js";

export interface StoredApproval {
  jobId: string;
  owner: string;
  lane: string;
  summary: string;
  createdAt: number;
  deadline: number;
  decision: string | null;
}

export interface JobRow {
  jobId: string;
  owner: string;
  state: JobState;
  updatedAt: number;
}

/**
 * SQLite persistence (Node's built-in node:sqlite, Node 22+). One store for everything the
 * server needs: policies, encrypted sessions, the ledger, spend, approvals, cursors, and
 * idempotent execution records. Multi-user by design: everything is keyed by owner address.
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
        owner TEXT PRIMARY KEY, policy_json TEXT NOT NULL, session_enc TEXT, session_expiry INTEGER,
        wallet TEXT, active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        note TEXT, data TEXT);
      CREATE INDEX IF NOT EXISTS entries_job ON entries (job_id, id);
      CREATE TABLE IF NOT EXISTS spends (
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, job_id TEXT NOT NULL, amount TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS spends_owner_at ON spends (owner, at);
      CREATE TABLE IF NOT EXISTS approvals (
        job_id TEXT PRIMARY KEY, owner TEXT NOT NULL, lane TEXT NOT NULL, summary TEXT NOT NULL,
        created_at INTEGER NOT NULL, deadline INTEGER NOT NULL, decision TEXT);
      CREATE TABLE IF NOT EXISTS cursors (owner TEXT PRIMARY KEY, block TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS executions (
        key TEXT PRIMARY KEY, job_id TEXT NOT NULL, tx_hash TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL);
    `);
  }

  // ---- Ledger ----
  state(jobId: string): JobState | undefined {
    const row = this.db.prepare("SELECT state FROM jobs WHERE job_id = ?").get(jobId) as { state: JobState | "PENDING" } | undefined;
    return row && row.state !== "PENDING" ? row.state : undefined;
  }

  /** The owner must be set with `registerJob` before the first append. */
  append(entry: LedgerEntry): void {
    const current = this.state(entry.jobId);
    if (!canTransition(current, entry.state)) {
      throw new Error(`illegal transition for ${entry.jobId}: ${current ?? "(none)"} -> ${entry.state}`);
    }
    if (!this.db.prepare("SELECT 1 FROM jobs WHERE job_id = ?").get(entry.jobId)) {
      throw new Error(`job ${entry.jobId} is not registered; call registerJob first`);
    }
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT INTO entries (job_id, state, at, note, data) VALUES (?, ?, ?, ?, ?)")
        .run(entry.jobId, entry.state, entry.at, entry.note ?? null, entry.data ? JSON.stringify(entry.data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : null);
      this.db.prepare("UPDATE jobs SET state = ?, updated_at = ? WHERE job_id = ?").run(entry.state, entry.at, entry.jobId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  registerJob(jobId: string, owner: string, at: number): boolean {
    const res = this.db.prepare("INSERT OR IGNORE INTO jobs (job_id, owner, state, updated_at) VALUES (?, ?, 'PENDING', ?)").run(jobId, owner.toLowerCase(), at);
    return Number(res.changes) === 1;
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

  activePolicies(): Policy[] {
    const rows = this.db.prepare("SELECT policy_json FROM policies WHERE active = 1").all() as { policy_json: string }[];
    return rows.map((r) => parsePolicy(JSON.parse(r.policy_json)));
  }

  setActive(owner: string, active: boolean): void {
    this.db.prepare("UPDATE policies SET active = ? WHERE owner = ?").run(active ? 1 : 0, owner.toLowerCase());
  }

  saveSession(owner: string, wallet: string, encrypted: string, expiry: number, now: number): void {
    this.db.prepare("UPDATE policies SET session_enc = ?, session_expiry = ?, wallet = ?, updated_at = ? WHERE owner = ?").run(encrypted, expiry, wallet, now, owner.toLowerCase());
  }

  getSession(owner: string): { wallet: string; encrypted: string; expiry: number } | undefined {
    const row = this.db.prepare("SELECT wallet, session_enc, session_expiry FROM policies WHERE owner = ?").get(owner.toLowerCase()) as
      | { wallet: string | null; session_enc: string | null; session_expiry: number | null } | undefined;
    if (!row?.session_enc || !row.wallet) return undefined;
    return { wallet: row.wallet, encrypted: row.session_enc, expiry: row.session_expiry ?? 0 };
  }

  // ---- Approvals ----
  createApproval(a: Omit<StoredApproval, "decision">): void {
    this.db
      .prepare("INSERT OR REPLACE INTO approvals (job_id, owner, lane, summary, created_at, deadline, decision) VALUES (?, ?, ?, ?, ?, ?, NULL)")
      .run(a.jobId, a.owner.toLowerCase(), a.lane, a.summary, a.createdAt, a.deadline);
  }

  decide(jobId: string, decision: "approved" | "rejected" | "vetoed"): boolean {
    const res = this.db.prepare("UPDATE approvals SET decision = ? WHERE job_id = ? AND decision IS NULL").run(decision, jobId);
    return Number(res.changes) === 1;
  }

  approval(jobId: string): StoredApproval | undefined {
    const r = this.db.prepare("SELECT job_id, owner, lane, summary, created_at, deadline, decision FROM approvals WHERE job_id = ?").get(jobId) as
      | { job_id: string; owner: string; lane: string; summary: string; created_at: number; deadline: number; decision: string | null } | undefined;
    return r ? { jobId: r.job_id, owner: r.owner, lane: r.lane, summary: r.summary, createdAt: r.created_at, deadline: r.deadline, decision: r.decision } : undefined;
  }

  pendingApprovals(owner: string): StoredApproval[] {
    const rows = this.db.prepare("SELECT job_id, owner, lane, summary, created_at, deadline, decision FROM approvals WHERE owner = ? AND decision IS NULL ORDER BY created_at").all(owner.toLowerCase()) as {
      job_id: string; owner: string; lane: string; summary: string; created_at: number; deadline: number; decision: string | null;
    }[];
    return rows.map((r) => ({ jobId: r.job_id, owner: r.owner, lane: r.lane, summary: r.summary, createdAt: r.created_at, deadline: r.deadline, decision: r.decision }));
  }

  // ---- Cursors, executions, messages ----
  getCursor(owner: string): bigint | undefined {
    const r = this.db.prepare("SELECT block FROM cursors WHERE owner = ?").get(owner.toLowerCase()) as { block: string } | undefined;
    return r ? BigInt(r.block) : undefined;
  }
  setCursor(owner: string, block: bigint): void {
    this.db.prepare("INSERT INTO cursors (owner, block) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET block = excluded.block").run(owner.toLowerCase(), block.toString());
  }

  getExecution(key: string): string | undefined {
    const r = this.db.prepare("SELECT tx_hash FROM executions WHERE key = ?").get(key) as { tx_hash: string } | undefined;
    return r?.tx_hash;
  }
  saveExecution(key: string, jobId: string, txHash: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO executions (key, job_id, tx_hash, at) VALUES (?, ?, ?, ?)").run(key, jobId, txHash, at);
  }

  addMessage(owner: string, text: string, at: number): void {
    this.db.prepare("INSERT INTO messages (owner, at, text) VALUES (?, ?, ?)").run(owner.toLowerCase(), at, text);
  }
  messages(owner: string, limit = 50): { at: number; text: string }[] {
    return this.db.prepare("SELECT at, text FROM messages WHERE owner = ? ORDER BY id DESC LIMIT ?").all(owner.toLowerCase(), limit) as { at: number; text: string }[];
  }

  /** Jobs left mid-flight by a crash cannot resume safely: mark them for a human. */
  recoverStaleJobs(now: number): number {
    const rows = this.db.prepare("SELECT job_id, state FROM jobs WHERE state IN ('DETECTED','PLANNED','VERIFIED','AWAITING_HUMAN','SUBMITTED')").all() as { job_id: string; state: JobState }[];
    for (const r of rows) {
      const to: JobState = r.state === "SUBMITTED" ? "FAILED" : r.state === "AWAITING_HUMAN" ? "EXPIRED" : "FAILED";
      if (canTransition(r.state, to)) this.append({ jobId: r.job_id, state: to, at: now, note: "interrupted by a restart; needs a human to check" });
    }
    this.db.prepare("DELETE FROM jobs WHERE state = 'PENDING'").run();
    return rows.length;
  }
}

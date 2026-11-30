import type { JobState } from "./states.js";
import type { Action, Plan, Quote } from "./types.js";

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

export interface QuoteRequest {
  sellToken: string;
  buyToken: string;
  amountIn: bigint;
}

/** A source of prices. The orchestrator uses three: planning (indicative), reference (for the Sentinel), and firm (at execution). */
export interface QuoteProvider {
  getQuote(req: QuoteRequest): Promise<Quote>;
}

export interface ExecutionContext {
  jobId: string;
  /** The same key twice must never move money twice. */
  idempotencyKey: string;
}

/**
 * The only thing that moves money. Contract:
 *  - resolves once the transaction is confirmed on chain
 *  - throws TransientError for retryable failures, any other error for hard ones
 *  - tags every transaction for attribution
 */
export interface Executor {
  execute(action: Action, ctx: ExecutionContext): Promise<{ txHash: string }>;
  /** Stop all activity for this owner (revoke the session key). Called when the Sentinel blocks a job. */
  pause?(reason: string): Promise<void>;
}

export type VetoDecision = "vetoed" | "proceed";
export type ApprovalDecision = "approved" | "rejected" | "timeout";

/** The human in the loop. */
export interface Notifier {
  info(owner: string, message: string): Promise<void>;
  /** Amber lane: announce, wait out the window, resolve "vetoed" or "proceed". */
  announce(owner: string, plan: Plan, windowMs: number): Promise<VetoDecision>;
  /** Red lane: wait for an explicit decision. */
  requestApproval(owner: string, plan: Plan, timeoutMs: number): Promise<ApprovalDecision>;
}

export interface LedgerEntry {
  jobId: string;
  state: JobState;
  /** ms since epoch */
  at: number;
  note?: string;
  data?: Record<string, unknown>;
}

/** Append-only audit trail of every job state change, plus spend for the rolling daily cap. */
export interface Ledger {
  state(jobId: string): JobState | undefined;
  /** Throws if the transition is not legal. */
  append(entry: LedgerEntry): void;
  entries(jobId: string): LedgerEntry[];
  recordSpend(owner: string, jobId: string, amount: bigint, at: number): void;
  /** Income-token base units this owner spent at or after `sinceMs`. */
  spentSince(owner: string, sinceMs: number): bigint;
}

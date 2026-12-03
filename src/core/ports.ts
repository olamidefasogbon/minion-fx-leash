import type { JobState } from "./states.js";
import type { Address, Hex, Quote } from "./types.js";

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

export interface QuoteRequest {
  sellToken: string;
  buyToken: string;
  amountIn: bigint;
}

/** A source of prices, used by the Planner and Sentinel for convert splits. This deployment configures none. */
export interface QuoteProvider {
  getQuote(req: QuoteRequest): Promise<Quote>;
}

/** What the vault says about a payment id. The chain is the source of truth. */
export type ChainPaymentState = "none" | "waiting" | "ready" | "executed" | "cancelled" | "void";

/** One payment the runtime wants made. `id` is unique per payment and the contract refuses to reuse it. */
export interface PaymentIntent {
  id: Hex;
  jobId: string;
  owner: string;
  token: Address;
  to: Address;
  amount: bigint;
}

export type PaymentStatus = "queued" | "waiting" | "paid" | "cancelled" | "void" | "refused";

export interface PaymentRecord extends PaymentIntent {
  status: PaymentStatus;
  proposeTx?: Hex;
  executeTx?: Hex;
  note?: string;
}

/** The only thing that can move money. Both writes resolve as soon as the transaction is sent, not mined. */
export interface VaultPort {
  state(intent: PaymentIntent): Promise<ChainPaymentState>;
  receipt(txHash: Hex): Promise<"success" | "reverted" | "pending">;
  /** Throws `Refusal` if the contract would reject it. Any other error is treated as temporary. */
  propose(intent: PaymentIntent): Promise<Hex>;
  execute(intent: PaymentIntent): Promise<Hex>;
  /** Pause the vault on chain with the guardian key. Resolves false if no guardian is configured. */
  pause(): Promise<boolean>;
}

export interface Notifier {
  info(owner: string, message: string): Promise<void>;
}

export interface LedgerEntry {
  jobId: string;
  state: JobState;
  /** ms since epoch */
  at: number;
  note?: string;
  data?: Record<string, unknown>;
}

/** Append-only audit trail of job state changes, spend for the rolling daily cap, and the payments of each job. */
export interface Ledger {
  /** Must be called before a job's first entry. Does nothing if the job already exists. */
  registerJob(jobId: string, owner: string, at: number): void;
  state(jobId: string): JobState | undefined;
  /** Throws if the transition is not legal. */
  append(entry: LedgerEntry): void;
  entries(jobId: string): LedgerEntry[];
  /** Negative amounts give budget back when a payment never happens. */
  recordSpend(owner: string, jobId: string, amount: bigint, at: number): void;
  /** Income-token base units this owner committed at or after `sinceMs`. */
  spentSince(owner: string, sinceMs: number): bigint;
  /** All writes inside happen, or none do. `fn` must be synchronous. */
  atomically(fn: () => void): void;
  addPayment(record: PaymentRecord): void;
  updatePayment(record: PaymentRecord): void;
  paymentsForJob(jobId: string): PaymentRecord[];
}

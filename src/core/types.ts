export type Address = `0x${string}`;
export type Hex = `0x${string}`;
export type Lane = "green" | "amber" | "red";
export type SplitKind = "keep" | "pay" | "convert_pay" | "convert_keep";
export type Trust = "new" | "approved" | "trusted";

export const LANE_RANK: Record<Lane, number> = { green: 0, amber: 1, red: 2 };

/** An incoming transfer of the policy's income token to the owner's wallet. Amounts are token base units. */
export interface Deposit {
  /** Stable id `${txHash}:${logIndex}`. It is the job id, so a repeated event is idempotent. */
  id: string;
  /** Token symbol, resolved through the TokenRegistry. */
  token: string;
  amount: bigint;
  from: Address;
  txHash: string;
  logIndex: number;
  /** ms since epoch */
  blockTime: number;
}

/** A price for swapping `amountIn` of `sellToken` into `buyToken`. */
export interface Quote {
  id: string;
  sellToken: string;
  buyToken: string;
  amountIn: bigint;
  amountOut: bigint;
  /** ms since epoch */
  issuedAt: number;
  expiresAt: number;
  /** Where the price came from, e.g. "textile-preview". */
  source: string;
  /** Provider-specific data the executor needs (never read by the planner or Sentinel). */
  meta?: Record<string, unknown>;
}

export type Action =
  | { kind: "hold"; token: string; amount: bigint; splitId: string }
  | { kind: "convert"; sellToken: string; buyToken: string; amountIn: bigint; minAmountOut: bigint; quote: Quote; splitId: string }
  | { kind: "pay"; token: string; amount: bigint; payeeId: string; to: Address; splitId: string };

export interface PlanItem {
  splitId: string;
  kind: SplitKind;
  /** Income-token base units this split accounts for out of the deposit. */
  value: bigint;
  actions: Action[];
}

export type PlanStatus = "ready" | "blocked" | "deferred" | "skipped";

export interface Plan {
  jobId: string;
  status: PlanStatus;
  reasons: string[];
  items: PlanItem[];
  lane: Lane;
  laneReasons: string[];
  /** Income-token base units leaving the wallet (pays plus conversions). Holds are not spend. */
  spend: bigint;
  createdAt: number;
}

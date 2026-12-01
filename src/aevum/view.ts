import { erc20Abi } from "viem";
import type { PaymentRecord } from "../core/ports.js";
import type { Address } from "../core/types.js";
import type { VaultView } from "../server/api.js";
import { vaultAbi } from "./abi.js";
import type { PublicClient } from "./chain.js";

const LANES = ["green", "amber", "red"] as const;

/** Read-only snapshot of one vault. */
export async function readVault(client: PublicClient, vault: Address, agent: Address, token: Address, open: PaymentRecord[]): Promise<VaultView> {
  const read = <T>(functionName: string, args: unknown[] = []) => client.readContract({ address: vault, abi: vaultAbi, functionName, args } as never) as Promise<T>;
  type Session = { limits: { cap: bigint; autoBudget: bigint; autoMax: bigint; reviewMax: bigint; period: bigint; expiresAt: bigint }; spent: bigint; autoSpent: bigint; windowStart: bigint; active: boolean };
  type Payment = { readyAt: bigint; lane: number; status: number; approved: boolean };
  const [paused, balance, s, payments] = await Promise.all([
    read<boolean>("paused"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [vault] }),
    read<Session>("getSession", [agent, token]),
    Promise.all(open.map(async (p) => [p.id, await read<Payment>("getPayment", [p.id])] as const)),
  ]);
  // Counters reset on the first activity after a period ends, so show them as already reset.
  const fresh = BigInt(Math.floor(Date.now() / 1000)) >= s.windowStart + s.limits.period;
  return {
    paused,
    balance,
    session: s.active
      ? { cap: s.limits.cap, spent: fresh ? 0n : s.spent, autoBudget: s.limits.autoBudget, autoSpent: fresh ? 0n : s.autoSpent, autoMax: s.limits.autoMax, reviewMax: s.limits.reviewMax, expiresAt: Number(s.limits.expiresAt) }
      : null,
    pending: Object.fromEntries(payments.filter(([, p]) => p.status === 1).map(([id, p]) => [id, { lane: LANES[p.lane]!, readyAt: Number(p.readyAt), approved: p.approved }])),
  };
}

import { keccak256, stringToHex, type Hex } from "viem";
import type { Action, Address } from "../core/types.js";
import type { Clock, ExecutionContext, Executor } from "../core/ports.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { SqliteStore } from "../infra/sqliteStore.js";
import { vaultAbi } from "./abi.js";

/** The slice of viem clients the executor needs. Narrow on purpose so tests can fake it. */
export interface VaultChain {
  agent: Address;
  read(vault: Address, fn: "remaining", args: [Address, Address]): Promise<bigint>;
  read(vault: Address, fn: "paused" | "payeeAllowed" | "tokenAllowed", args: [] | [Address]): Promise<boolean>;
  pay(vault: Address, args: [Address, Address, bigint, Hex]): Promise<{ txHash: Hex; success: boolean }>;
  pause(vault: Address): Promise<Hex>;
}

/**
 * Pays through the PolicyVault. The contract is the real enforcement: this executor also checks
 * the vault's own view functions first, so a refusal shows up as a clear message instead of a revert.
 * Idempotent: a key that already has a tx hash returns it and sends nothing.
 */
export class VaultExecutor implements Executor {
  constructor(private readonly d: { vault: Address; chain: VaultChain; tokens: TokenRegistry; store: SqliteStore; clock: Clock; canGuard: boolean; onPause: (reason: string) => Promise<void> }) {}

  async pause(reason: string): Promise<void> {
    // The guardian key can pause the vault on chain. It has no power to pay, withdraw or unpause.
    if (this.d.canGuard) await this.d.chain.pause(this.d.vault).catch(() => undefined);
    await this.d.onPause(reason);
  }

  async execute(action: Action, ctx: ExecutionContext): Promise<{ txHash: string }> {
    const { store, clock, chain, vault, tokens } = this.d;
    const done = store.getExecution(ctx.idempotencyKey);
    if (done) return { txHash: done };
    if (action.kind !== "pay") throw new Error(`the vault only pays; got a ${action.kind} action`);

    const token = tokens.get(action.token).address;
    if (await chain.read(vault, "paused", [])) throw new Error("vault is paused on chain");
    if (!(await chain.read(vault, "payeeAllowed", [action.to]))) throw new Error(`payee ${action.to} is not allowlisted in the vault`);
    const remaining = await chain.read(vault, "remaining", [chain.agent, token]);
    if (remaining < action.amount) throw new Error(`session has ${remaining} left, need ${action.amount}`);

    const jobId = keccak256(stringToHex(ctx.jobId));
    const { txHash, success } = await chain.pay(vault, [token, action.to, action.amount, jobId]);
    if (!success) throw new Error(`vault.pay reverted (tx ${txHash})`);
    store.saveExecution(ctx.idempotencyKey, ctx.jobId, txHash, clock.now());
    return { txHash };
  }
}

/** Real VaultChain over viem clients. */
export function viemVaultChain(
  publicClient: { readContract: (a: never) => Promise<unknown>; waitForTransactionReceipt: (a: { hash: Hex }) => Promise<{ status: string }> },
  walletClient: { account: { address: Address }; writeContract: (a: never) => Promise<Hex> },
  guardianClient?: { writeContract: (a: never) => Promise<Hex> },
): VaultChain {
  const read = (async (vault: Address, fn: string, args: unknown[]) => publicClient.readContract({ address: vault, abi: vaultAbi, functionName: fn, args } as never)) as VaultChain["read"];
  return {
    agent: walletClient.account.address,
    read,
    async pay(vault, args) {
      const txHash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName: "pay", args } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      return { txHash, success: receipt.status === "success" };
    },
    async pause(vault) {
      if (!guardianClient) throw new Error("no guardian key configured");
      const hash = await guardianClient.writeContract({ address: vault, abi: vaultAbi, functionName: "pause" } as never);
      await publicClient.waitForTransactionReceipt({ hash });
      return hash;
    },
  };
}

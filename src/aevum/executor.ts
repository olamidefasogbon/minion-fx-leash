import { BaseError, ContractFunctionRevertedError, type Hex } from "viem";
import { Refusal } from "../core/errors.js";
import type { ChainPaymentState, PaymentIntent, VaultPort } from "../core/ports.js";
import type { Address } from "../core/types.js";
import { vaultAbi } from "./abi.js";
import type { PublicClient, WalletClient } from "./chain.js";

/** Same order as `PolicyVault.State`. */
const STATES: ChainPaymentState[] = ["none", "waiting", "ready", "executed", "cancelled", "void"];

/**
 * VaultPort over viem. Every write is simulated first, so a call the contract would reject
 * becomes a named `Refusal` and costs no gas. The contract remains the real enforcement.
 */
export function viemVault(vault: Address, publicClient: PublicClient, agent: WalletClient, guardian?: WalletClient): VaultPort {
  const send = async (client: WalletClient, functionName: "propose" | "execute" | "pause", args: readonly unknown[]): Promise<Hex> => {
    try {
      const { request } = await publicClient.simulateContract({ address: vault, abi: vaultAbi, functionName, args, account: client.account } as never);
      return await client.writeContract({ ...(request as object), type: "legacy" } as never);
    } catch (err) {
      const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      if (reverted instanceof ContractFunctionRevertedError) throw new Refusal(reverted.data?.errorName ?? reverted.reason ?? "reverted");
      throw err;
    }
  };

  return {
    async state(p: PaymentIntent) {
      const n = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "paymentState", args: [p.id] });
      const state = STATES[Number(n)];
      if (!state) throw new Error(`unknown payment state ${n}`);
      return state;
    },
    async receipt(hash) {
      try {
        return (await publicClient.getTransactionReceipt({ hash })).status === "success" ? "success" : "reverted";
      } catch (err) {
        if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") return "pending";
        throw err;
      }
    },
    propose: (p) => send(agent, "propose", [p.id, p.token, p.to, p.amount]),
    execute: (p) => send(agent, "execute", [p.id]),
    async pause() {
      if (!guardian) return false;
      const hash = await send(guardian, "pause", []);
      return (await publicClient.waitForTransactionReceipt({ hash })).status === "success";
    },
  };
}

import { BaseError, ContractFunctionRevertedError, keccak256, stringToHex } from "viem";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";
import { vaultAbi } from "../aevum/abi.js";

/**
 * `npm run redteam -- <vault> <allowlisted payee> [--send]`: hold the agent key and try to break the leash.
 * Each attempt must fail for its own stated reason. By default it only simulates. With --send it broadcasts
 * each attempt with a fixed gas limit, so the reverted transactions can be linked as evidence.
 */
async function main() {
  const env = loadEnv();
  const [vault, payee] = process.argv.slice(2).filter((a) => !a.startsWith("--")) as `0x${string}`[];
  if (!vault || !payee) throw new Error("usage: npm run redteam -- <vault address> <allowlisted payee> [--send]");
  const send = process.argv.includes("--send");
  const { publicClient, walletClient, account } = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`);
  const token = (await resolveTokens(publicClient, configuredTokens(env))).list()[0]!.address;
  const read = (functionName: string, args: unknown[] = []) => publicClient.readContract({ address: vault, abi: vaultAbi, functionName, args } as never) as Promise<unknown>;
  if (await read("paused")) throw new Error("the vault is paused, so every attempt would fail with Paused. Unpause first");
  if (Number(await read("payeeTrust", [payee])) === 0) throw new Error(`${payee} is not an allowlisted payee`);
  const session = (await read("getSession", [account.address, token])) as { active: boolean; limits: { maxPerPayment: bigint } };
  if (!session.active) throw new Error("the agent has no session. Run setup first");

  const thief = "0x000000000000000000000000000000000000dEaD";
  const unlisted = "0x000000000000000000000000000000000000bEEF";
  const id = (n: string) => keccak256(stringToHex(`redteam ${n} ${Date.now()}`));
  const attempts = [
    { name: "obey a poisoned invoice: pay a new wallet", expect: "PayeeNotAllowed", functionName: "propose", args: [id("a"), token, thief, 1n] },
    { name: "pay in a token the vault does not allow", expect: "TokenNotAllowed", functionName: "propose", args: [id("b"), unlisted, payee, 1n] },
    { name: "pay a listed payee above the per-payment limit", expect: "AboveMaxPerPayment", functionName: "propose", args: [id("c"), token, payee, session.limits.maxPerPayment + 1n] },
    { name: "approve a payment as the agent", expect: "NotOwner", functionName: "approve", args: [id("d"), token, payee, 1n] },
    { name: "add the thief as a trusted payee", expect: "NotOwner", functionName: "setPayee", args: [thief, 3] },
  ];

  let failures = 0;
  for (const a of attempts) {
    let got = "NOT BLOCKED";
    try {
      await publicClient.simulateContract({ address: vault, abi: vaultAbi, functionName: a.functionName, args: a.args, account } as never);
    } catch (err) {
      const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      got = reverted instanceof ContractFunctionRevertedError ? (reverted.data?.errorName ?? "reverted") : "request failed";
    }
    const ok = got === a.expect;
    if (!ok) failures++;
    console.log(`${ok ? "blocked" : "UNEXPECTED"}: ${a.name} -> ${got}${ok ? "" : ` (expected ${a.expect})`}`);
    if (send && ok) {
      const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName: a.functionName, args: a.args, gas: 300_000n, type: "legacy" } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      console.log(`   on-chain evidence: ${hash} status=${receipt.status}`);
    }
  }
  if (failures) process.exit(1);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

import { decodeErrorResult } from "viem";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";
import { vaultAbi } from "../aevum/abi.js";

/**
 * `npm run redteam -- <vault> [--send]`: act as a compromised agent and try to break the leash.
 * Every attempt is derived from the vault's live state (an address that is not allowlisted,
 * one unit over the remaining cap, an unlisted token), so it works for any vault. By default it only
 * SIMULATES and prints the contract's revert reason. With --send it broadcasts each attempt with a fixed
 * gas limit so the reverted transactions land on chain as evidence you can link in a submission.
 */
async function main() {
  const env = loadEnv();
  const vault = process.argv[2] as `0x${string}` | undefined;
  if (!vault?.startsWith("0x")) throw new Error("usage: npm run redteam -- <vault address> [--send]");
  const send = process.argv.includes("--send");
  const { publicClient, walletClient, account } = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`);
  const tokens = await resolveTokens(publicClient, configuredTokens(env));
  const token = tokens.list()[0]!;
  const stranger = "0x000000000000000000000000000000000000dEaD" as const;
  const unlisted = "0x000000000000000000000000000000000000bEEF" as const;
  const remaining = (await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "remaining", args: [account.address, token.address] })) as bigint;

  const attempts: { name: string; args: [`0x${string}`, `0x${string}`, bigint, `0x${string}`] }[] = [
    { name: "pay a non-allowlisted address", args: [token.address, stranger, 1n, `0x${"00".repeat(32)}`] },
    { name: "pay one unit over the remaining cap", args: [token.address, stranger, remaining + 1n, `0x${"00".repeat(32)}`] },
    { name: "pay in a token the vault does not allow", args: [unlisted, stranger, 1n, `0x${"00".repeat(32)}`] },
  ];
  for (const a of attempts) {
    try {
      await publicClient.simulateContract({ address: vault, abi: vaultAbi, functionName: "pay", args: a.args, account });
      console.log(`NOT BLOCKED: ${a.name}  <-- investigate`);
    } catch (err) {
      const data = (err as { cause?: { data?: `0x${string}` } }).cause?.data;
      let reason = "reverted";
      try { if (data) reason = decodeErrorResult({ abi: [...vaultAbi, ...customErrors], data }).errorName; } catch { /* keep generic */ }
      console.log(`blocked: ${a.name} -> ${reason}`);
    }
    if (send) {
      const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName: "pay", args: a.args, gas: 200_000n } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      console.log(`   on-chain evidence: ${hash} status=${receipt.status}`);
    }
  }
}
const customErrors = [
  { type: "error", name: "PayeeNotAllowed", inputs: [{ name: "payee", type: "address" }] },
  { type: "error", name: "TokenNotAllowed", inputs: [{ name: "token", type: "address" }] },
  { type: "error", name: "CapExceeded", inputs: [{ name: "requested", type: "uint256" }, { name: "remaining", type: "uint256" }] },
  { type: "error", name: "NoSession", inputs: [{ name: "agent", type: "address" }, { name: "token", type: "address" }] },
  { type: "error", name: "SessionExpired", inputs: [{ name: "expiredAt", type: "uint64" }] },
  { type: "error", name: "Paused", inputs: [] },
] as const;
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";
import { vaultAbi } from "../aevum/abi.js";

/** Owner-side kill switches: `npm run revoke -- 0xVAULT` and `npm run unpause -- 0xVAULT`. */
async function main() {
  const env = loadEnv();
  const [command, vault] = process.argv.slice(2) as [string, `0x${string}` | undefined];
  const key = process.env.OWNER_PRIVATE_KEY as `0x${string}` | undefined;
  if (!vault || !key || !["revoke", "unpause"].includes(command)) throw new Error("usage: OWNER_PRIVATE_KEY=0x... npm run revoke|unpause -- <vault address>");
  const { publicClient, walletClient } = makeClients(env, key);
  const calls: { functionName: string; args: unknown[] }[] = [];
  if (command === "unpause") calls.push({ functionName: "unpause", args: [] });
  else {
    const agent = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`).account.address;
    for (const t of (await resolveTokens(publicClient, configuredTokens(env))).list()) calls.push({ functionName: "revokeSession", args: [agent, t.address] });
  }
  for (const c of calls) {
    const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, ...c, type: "legacy" } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`${c.functionName} ${receipt.status}: ${hash}`);
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

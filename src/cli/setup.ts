import { readFileSync } from "node:fs";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";
import { vaultAbi } from "../aevum/abi.js";
import { assertTokensKnown, parsePolicy } from "../core/policy.js";

/**
 * Owner-side: configure the vault from a policy file and grant the agent a session.
 *   OWNER_PRIVATE_KEY=0x... npm run setup -- --policy policy.json --days 14
 * It allowlists the policy's token and payees, grants the agent a per-day cap equal to
 * policy.caps.perDay, then registers the policy with the server. All limits are enforced by the contract.
 * policy.owner must be the vault address.
 */
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const env = loadEnv();
  const ownerKey = process.env.OWNER_PRIVATE_KEY as `0x${string}` | undefined;
  if (!ownerKey) throw new Error("set OWNER_PRIVATE_KEY");
  const file = arg("policy");
  if (!file) throw new Error("--policy <file> is required");

  const { publicClient, walletClient } = makeClients(env, ownerKey);
  const tokens = await resolveTokens(publicClient, configuredTokens(env));
  const policy = parsePolicy(JSON.parse(readFileSync(file, "utf8")));
  assertTokensKnown(policy, tokens);
  if (policy.splits.some((s) => s.kind === "convert_pay" || s.kind === "convert_keep")) throw new Error("this deployment has no conversion step: use keep and pay splits only");
  const vault = policy.owner as `0x${string}`;
  const agent = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`).account.address;
  const token = tokens.get(policy.incomeToken);

  const send = async (functionName: string, args: unknown[]) => {
    const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName, args } as never);
    await publicClient.waitForTransactionReceipt({ hash });
    console.log(`  ${functionName} ${hash}`);
  };
  await send("setToken", [token.address, true]);
  for (const p of policy.payees) await send("setPayee", [p.address, true]);
  const days = Number(arg("days") ?? "14");
  const expiry = Math.floor(Date.now() / 1000) + days * 86_400;
  await send("grantSession", [agent, token.address, policy.caps.perDay, 86_400n, BigInt(expiry)]);

  const body = { policy: JSON.parse(JSON.stringify(policy, (_k, v) => (typeof v === "bigint" ? v.toString() : v))), wallet: vault, expiry };
  const server = arg("server") ?? `http://localhost:${env.PORT}`;
  const res = await fetch(`${server}/api/owners`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.API_TOKEN}` }, body: JSON.stringify(body) });
  console.log(res.ok ? "Server accepted the policy." : `Server refused: ${await res.text()}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

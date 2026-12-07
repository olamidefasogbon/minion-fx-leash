import { readFileSync } from "node:fs";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";
import { TRUST, vaultAbi } from "../aevum/abi.js";
import { assertTokensKnown, parsePolicy } from "../core/policy.js";

/**
 * Owner-side: configure the vault from a policy file and grant the agent a session.
 *   OWNER_PRIVATE_KEY=0x... npm run setup -- --policy policy.json --days 14
 * Enforced by the contract: payee list and trust, per-payment and per-day limits, the lanes, the
 * automatic budget, veto delay and session expiry. The server only decides which payments to ask for.
 * Payees that were in the last saved policy but are gone now are removed on chain.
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
    const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName, args, type: "legacy" } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    console.log(`  ${functionName} ${hash}`);
  };
  const server = arg("server") ?? `http://localhost:${env.PORT}`;
  const headers = { "content-type": "application/json", authorization: `Bearer ${env.API_TOKEN}` };
  // Ask the server what was allowed before, so removed payees can be removed on chain.
  const before = await fetch(`${server}/api/owners/${vault}`, { headers });
  if (!before.ok && before.status !== 404) throw new Error(`Server refused: ${await before.text()}`);
  const old = before.ok ? ((await before.json()) as { policy: { payees: { address: `0x${string}` }[] } }).policy.payees : [];
  const keep = new Set(policy.payees.map((p) => p.address.toLowerCase()));

  await send("setToken", [token.address, true]);
  for (const p of old) if (!keep.has(p.address.toLowerCase())) await send("setPayee", [p.address, 0]);
  for (const p of policy.payees) await send("setPayee", [p.address, TRUST[p.trust]]);
  const days = Number(arg("days") ?? "14");
  const expiry = Math.min(Math.floor(Date.now() / 1000) + days * 86_400, Math.floor(policy.expiresAt / 1000));
  await send("grantSession", [agent, token.address, {
    cap: policy.caps.perDay,
    maxPerPayment: policy.caps.perJob,
    reviewMax: policy.lanes.vetoMax,
    autoMax: policy.lanes.autoMax,
    autoBudget: policy.lanes.autoBudget ?? policy.lanes.autoMax,
    period: 86_400n,
    vetoDelay: BigInt(Math.ceil(policy.lanes.vetoWindowMs / 1000)),
    expiresAt: BigInt(expiry),
  }]);

  const body = { policy: JSON.parse(JSON.stringify(policy, (_k, v) => (typeof v === "bigint" ? v.toString() : v))), expiry };
  const res = await fetch(`${server}/api/owners`, { method: "POST", headers, body: JSON.stringify(body) });
  console.log(res.ok ? "Server accepted the policy." : `Server refused: ${await res.text()}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

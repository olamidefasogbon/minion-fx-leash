import { configuredTokens, loadEnv } from "../aevum/config.js";
import { makeClients, resolveTokens } from "../aevum/chain.js";

/** `npm run check`: read-only preflight. Prints chain id, the agent address, and each token's real decimals. */
async function main() {
  const env = loadEnv();
  const { publicClient, account } = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`);
  console.log("chain id:", await publicClient.getChainId(), `(configured ${env.CHAIN_ID})`);
  console.log("agent address:", account.address, "(this address is granted the session; keep it funded for gas)");
  console.log("agent balance:", (await publicClient.getBalance({ address: account.address })).toString());
  const tokens = await resolveTokens(publicClient, configuredTokens(env));
  for (const t of tokens.list()) console.log(`  ${t.symbol} ${t.address} decimals=${t.decimals}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

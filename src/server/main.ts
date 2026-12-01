import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { anthropicReader } from "../agent/anthropic.js";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { fetchDeposits, makeClients, resolveTokens } from "../aevum/chain.js";
import { viemVault } from "../aevum/executor.js";
import { readVault } from "../aevum/view.js";
import { systemClock } from "../core/ports.js";
import { SqliteStore } from "../infra/sqliteStore.js";
import { createApi } from "./api.js";
import { StoreNotifier } from "./notifier.js";
import { Runner } from "./runner.js";

async function main() {
  const env = loadEnv();
  const agent = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`);
  const guardian = env.GUARDIAN_PRIVATE_KEY ? makeClients(env, env.GUARDIAN_PRIVATE_KEY as `0x${string}`) : undefined;
  const tokens = await resolveTokens(agent.publicClient, configuredTokens(env));
  console.log("agent:", agent.account.address, "| tokens:", tokens.list().map((t) => `${t.symbol}(${t.decimals})`).join(" "));

  const store = new SqliteStore(env.DB_PATH);
  const runner = new Runner({
    store, tokens, clock: systemClock,
    notifier: new StoreNotifier(store, () => Date.now()),
    vaultFor: (owner) => viemVault(owner, agent.publicClient, agent.walletClient, guardian?.walletClient),
    latestBlock: () => agent.publicClient.getBlockNumber(),
    deposits: ({ policy, fromBlock, toBlock }) => fetchDeposits(agent.publicClient, { token: tokens.get(policy.incomeToken), owner: policy.owner as `0x${string}`, fromBlock, toBlock }),
    confirmations: env.CONFIRMATIONS,
    startBlock: env.START_BLOCK ? BigInt(env.START_BLOCK) : undefined,
    log: (m) => console.log(new Date().toISOString(), m),
  });

  const here = dirname(fileURLToPath(import.meta.url));
  createApi({
    store, tokens, apiToken: env.API_TOKEN, now: () => Date.now(),
    indexHtmlPath: resolve(here, "../../web/index.html"),
    chain: { id: env.CHAIN_ID, rpcUrl: env.RPC_URL, nativeSymbol: env.NATIVE_SYMBOL, explorer: env.EXPLORER_URL ?? null, agent: agent.account.address },
    vaultView: (owner, open) => readVault(agent.publicClient, owner as `0x${string}`, agent.account.address, tokens.get(store.getPolicy(owner)!.incomeToken).address, open),
    reader: env.ANTHROPIC_API_KEY ? anthropicReader(env.ANTHROPIC_API_KEY, env.LLM_MODEL) : undefined,
  }).listen(env.PORT, () => console.log(`dashboard and API on :${env.PORT}`));

  const loop = () => runner.tick().catch((e) => console.error("tick failed:", e)).finally(() => setTimeout(loop, env.POLL_INTERVAL_MS));
  loop();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

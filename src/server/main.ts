import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { configuredTokens, loadEnv } from "../aevum/config.js";
import { fetchDeposits, makeClients, resolveTokens } from "../aevum/chain.js";
import { VaultExecutor, viemVaultChain } from "../aevum/executor.js";
import type { Policy } from "../core/policy.js";
import { systemClock, type QuoteProvider } from "../core/ports.js";
import { SqliteStore } from "../infra/sqliteStore.js";
import { createApi } from "./api.js";
import { StoreNotifier } from "./notifier.js";
import { Runner } from "./runner.js";

/** This deployment never converts, so no quote provider is ever needed. If one is asked for, fail loudly. */
const noQuotes: QuoteProvider = { getQuote: async () => { throw new Error("no conversions in this deployment"); } };

async function main() {
  const env = loadEnv();
  const agent = makeClients(env, env.AGENT_PRIVATE_KEY as `0x${string}`);
  const guardian = env.GUARDIAN_PRIVATE_KEY ? makeClients(env, env.GUARDIAN_PRIVATE_KEY as `0x${string}`) : undefined;
  const tokens = await resolveTokens(agent.publicClient, configuredTokens(env));
  console.log("agent:", agent.account.address, "| tokens:", tokens.list().map((t) => `${t.symbol}(${t.decimals})`).join(" "));

  const store = new SqliteStore(env.DB_PATH);
  const recovered = store.recoverStaleJobs(Date.now());
  if (recovered > 0) console.log(`marked ${recovered} interrupted job(s) for review`);

  const notifier = new StoreNotifier(store, tokens, () => Date.now());
  const chain = viemVaultChain(agent.publicClient as never, agent.walletClient as never, guardian?.walletClient as never);

  const forOwner = (policy: Policy) => {
    if (policy.splits.some((s) => s.kind === "convert_pay" || s.kind === "convert_keep")) return undefined;
    const sess = store.getSession(policy.owner);
    if (!sess || sess.expiry * 1000 <= Date.now()) return undefined;
    return {
      quotes: noQuotes, reference: noQuotes, firm: noQuotes,
      executor: new VaultExecutor({
        vault: policy.owner as `0x${string}`, chain, tokens, store, clock: systemClock, canGuard: Boolean(guardian),
        onPause: async (reason) => { store.setActive(policy.owner, false); store.addMessage(policy.owner, `PAUSED: ${reason}. The owner can revoke the session on chain.`, Date.now()); },
      }),
    };
  };

  const runner = new Runner({
    store, tokens, clock: systemClock, notifier, forOwner,
    latestBlock: () => agent.publicClient.getBlockNumber(),
    deposits: ({ policy, fromBlock, toBlock }) => fetchDeposits(agent.publicClient, { token: tokens.get(policy.incomeToken), owner: policy.owner as `0x${string}`, fromBlock, toBlock }),
    confirmations: env.CONFIRMATIONS,
    startBlock: env.START_BLOCK ? BigInt(env.START_BLOCK) : undefined,
    log: (m) => console.log(new Date().toISOString(), m),
  });

  const here = dirname(fileURLToPath(import.meta.url));
  createApi({ store, tokens, apiToken: env.API_TOKEN, sessionEncKey: env.SESSION_ENC_KEY, now: () => Date.now(), indexHtmlPath: resolve(here, "../../web/index.html"), explorerUrl: env.EXPLORER_URL, invalidate: () => {} }).listen(env.PORT, () => console.log(`dashboard and API on :${env.PORT}`));

  const loop = () => runner.tick().catch((e) => console.error("tick failed:", e)).finally(() => setTimeout(loop, env.POLL_INTERVAL_MS));
  loop();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

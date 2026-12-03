import { z } from "zod";
import type { Address } from "../core/types.js";

/**
 * Nothing about the Aevum testnet is hardcoded: chain id, RPC, explorer and tokens all come from
 * the environment (take them from the challenge starter kit). Token decimals are read from the chain.
 */
const EnvSchema = z.object({
  RPC_URL: z.string().url(),
  CHAIN_ID: z.coerce.number().int().positive(),
  NATIVE_SYMBOL: z.string().default("ETH"),
  EXPLORER_URL: z.string().url().optional(),
  /** JSON list of tokens the policies may use, e.g. [{"symbol":"tUSD8","address":"0x..."}]. */
  TOKENS_JSON: z.string(),
  /** The agent's key. It can only call PolicyVault.pay inside the owner's limits. */
  AGENT_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  /** Optional pause-only key. The contract lets it pause and nothing else. */
  GUARDIAN_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  API_TOKEN: z.string().min(16),
  /** Optional: enables the invoice agent. The model only reads text; it never sees a key. */
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-haiku-5-5"),
  DB_PATH: z.string().default("./leash.db"),
  PORT: z.coerce.number().int().default(8788),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).default(10_000),
  CONFIRMATIONS: z.coerce.number().int().min(0).default(1),
  START_BLOCK: z.string().optional(),
});

export type Env = z.output<typeof EnvSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  return parsed.data;
}

export function configuredTokens(env: Env): { symbol: string; address: Address }[] {
  const list = JSON.parse(env.TOKENS_JSON) as { symbol: string; address: Address }[];
  if (!Array.isArray(list) || list.length === 0) throw new Error("TOKENS_JSON must be a non-empty list");
  return list;
}

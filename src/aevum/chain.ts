import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseAbiItem, type Chain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TokenRegistry, type TokenInfo } from "../core/tokens.js";
import type { Address, Deposit } from "../core/types.js";
import { blockRanges } from "../core/ranges.js";
import type { Env } from "./config.js";

export function makeChain(env: Pick<Env, "CHAIN_ID" | "RPC_URL" | "NATIVE_SYMBOL" | "EXPLORER_URL">): Chain {
  return defineChain({
    id: env.CHAIN_ID,
    name: `chain-${env.CHAIN_ID}`,
    nativeCurrency: { name: env.NATIVE_SYMBOL, symbol: env.NATIVE_SYMBOL, decimals: 18 },
    rpcUrls: { default: { http: [env.RPC_URL] } },
    ...(env.EXPLORER_URL ? { blockExplorers: { default: { name: "explorer", url: env.EXPLORER_URL } } } : {}),
  });
}

export function makeClients(env: Env, key: `0x${string}`) {
  const chain = makeChain(env);
  const publicClient = createPublicClient({ chain, transport: http(env.RPC_URL) });
  const account = privateKeyToAccount(key);
  const walletClient = createWalletClient({ account, chain, transport: http(env.RPC_URL) });
  return { chain, publicClient, walletClient, account };
}
export type PublicClient = ReturnType<typeof makeClients>["publicClient"];
export type WalletClient = ReturnType<typeof makeClients>["walletClient"];

/** Reads `decimals()` from every configured token. Nothing about decimals is hardcoded. */
export async function resolveTokens(client: PublicClient, configured: { symbol: string; address: Address }[]): Promise<TokenRegistry> {
  const infos: TokenInfo[] = [];
  for (const t of configured) {
    const decimals = await client.readContract({ address: t.address, abi: erc20Abi, functionName: "decimals" });
    infos.push({ symbol: t.symbol, address: t.address, decimals: Number(decimals) });
  }
  return new TokenRegistry(infos);
}

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** Transfers of `token` into the vault between two blocks. Idempotency comes from Deposit.id. */
export async function fetchDeposits(client: PublicClient, args: { token: TokenInfo; owner: Address; fromBlock: bigint; toBlock: bigint }): Promise<Deposit[]> {
  if (args.toBlock < args.fromBlock) return [];
  const page = (fromBlock: bigint, toBlock: bigint) => client.getLogs({ address: args.token.address, event: TRANSFER, args: { to: args.owner }, fromBlock, toBlock });
  const logs: Awaited<ReturnType<typeof page>> = [];
  for (const [a, b] of blockRanges(args.fromBlock, args.toBlock, 1000n)) logs.push(...(await page(a, b)));
  const out: Deposit[] = [];
  const times = new Map<bigint, number>();
  for (const log of logs) {
    if (log.transactionHash === null || log.logIndex === null || log.blockNumber === null) continue;
    const { value, from } = log.args;
    if (value === undefined || from === undefined) continue;
    let ts = times.get(log.blockNumber);
    if (ts === undefined) {
      ts = Number((await client.getBlock({ blockNumber: log.blockNumber })).timestamp) * 1000;
      times.set(log.blockNumber, ts);
    }
    out.push({ id: `${log.transactionHash}:${log.logIndex}`, token: args.token.symbol, amount: value, from: from as Address, txHash: log.transactionHash, logIndex: log.logIndex, blockTime: ts });
  }
  return out;
}

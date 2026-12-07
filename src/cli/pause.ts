import { loadEnv } from "../aevum/config.js";
import { makeClients } from "../aevum/chain.js";
import { vaultAbi } from "../aevum/abi.js";

/** Pause a vault with the guardian key (or any key you pass as PAUSE_PRIVATE_KEY): `npm run guardian:pause -- 0xVAULT` */
async function main() {
  const env = loadEnv();
  const vault = process.argv[2] as `0x${string}` | undefined;
  const key = (process.env.PAUSE_PRIVATE_KEY ?? env.GUARDIAN_PRIVATE_KEY) as `0x${string}` | undefined;
  if (!vault || !key) throw new Error("usage: npm run guardian:pause -- <vault address> (needs GUARDIAN_PRIVATE_KEY or PAUSE_PRIVATE_KEY)");
  const { publicClient, walletClient } = makeClients(env, key);
  const hash = await walletClient.writeContract({ address: vault, abi: vaultAbi, functionName: "pause", type: "legacy" } as never);
  await publicClient.waitForTransactionReceipt({ hash });
  console.log(`paused ${vault}: ${hash}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

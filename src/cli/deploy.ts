import { existsSync, readFileSync } from "node:fs";
import { loadEnv } from "../aevum/config.js";
import { makeClients } from "../aevum/chain.js";

/**
 * Owner-side: deploy a PolicyVault. Run `forge build` first.
 *   OWNER_PRIVATE_KEY=0x... npm run deploy
 * The guardian is GUARDIAN_ADDRESS if set, otherwise the address of GUARDIAN_PRIVATE_KEY, otherwise none.
 */
async function main() {
  const env = loadEnv();
  const ownerKey = process.env.OWNER_PRIVATE_KEY as `0x${string}` | undefined;
  if (!ownerKey) throw new Error("set OWNER_PRIVATE_KEY (the vault owner's key; never put it on the server)");
  const { publicClient, walletClient, account } = makeClients(env, ownerKey);
  const built = "out/PolicyVault.sol/PolicyVault.json";
  if (!existsSync(built)) throw new Error("run `forge build` first (the contract is compiled from source)");
  const artifact = JSON.parse(readFileSync(built, "utf8")) as { abi: never; bytecode: { object: `0x${string}` } };
  const guardian = process.env.GUARDIAN_ADDRESS ?? (env.GUARDIAN_PRIVATE_KEY ? makeClients(env, env.GUARDIAN_PRIVATE_KEY as `0x${string}`).account.address : "0x0000000000000000000000000000000000000000");
  const hash = await walletClient.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [account.address, guardian], type: "legacy" } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`PolicyVault deployed at ${receipt.contractAddress}\n  owner:    ${account.address}\n  guardian: ${guardian}\n  tx:       ${hash}`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

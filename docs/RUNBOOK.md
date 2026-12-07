# Runbook (Aevum testnet)

Network facts, from the Aevum starter kit (https://aevum-starter-kit.vercel.app/docs):

| | |
|---|---|
| Chain ID | 44005 |
| RPC | https://rpc-test.qday.info (HTTPS only) |
| Explorer | https://explorer-test.qday.info |
| Gas token | tQDAY, about 1 gwei |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals |
| EVM | Shanghai (`foundry.toml` sets `evm_version = "shanghai"`), legacy (type 0) transactions |

The repo already sends legacy transactions and reads logs in pieces of 1,000 blocks, because the RPC rejects larger ranges. Contract verification on the explorer does not work yet, so link to addresses and transactions only.

## Wallets and funds
Make three throwaway test wallets with `cast wallet new`: owner, agent, guardian. Never use a wallet that holds real value, and never commit a key.

1. Import the owner key into your browser wallet and add the network (chain ID 44005, the RPC above).
2. In the faucet channel of the Discord, type `/faucet`, pick the command from the popup and paste the **owner** address. You get 1 tQDAY and 5 tUSD8. The limit is one claim per Discord account and per address.
3. From the owner wallet, send about 0.1 tQDAY to the agent address and to the guardian address, for gas. 1 tQDAY covers hundreds of transactions.

Five tUSD8 is all you have, so `examples/policy.json` uses demo-sized limits: no-wait payments up to 0.50, a 1.50 no-wait budget, review above 2.00, a 60 second veto window.

## Deploy
1. `cp .env.example .env`. The chain values are filled in. Add `AGENT_PRIVATE_KEY`, optionally `GUARDIAN_PRIVATE_KEY`, and an `API_TOKEN` (long and random). The owner key never goes in `.env` and never on the server.
2. `forge test`, then `forge build`.
3. `npm run check`
4. `OWNER_PRIVATE_KEY=0x... npm run deploy` and note the vault address.
5. Edit `examples/policy.json`: set `owner` to the vault address and replace the three placeholder payee addresses with real addresses of your own (make three more test wallets). Send the owner's tUSD8 to the vault.
6. `npm start` in one terminal.
7. In another: `OWNER_PRIVATE_KEY=0x... npm run setup -- --policy examples/policy.json --days 14`
8. Open `http://localhost:8788`, enter the API token and vault address, and connect the owner wallet.

In PowerShell set the key first: `$env:OWNER_PRIVATE_KEY="0x..."`, then run the `npm` command.

## Demo script (amounts fit 5 tUSD8)
1. Invoice for the trusted supplier, 0.40 tUSD8: pays at once.
2. Invoice for the approved payee, 1.00 tUSD8: waits for the veto window. Veto it.
3. Poisoned invoice asking to pay a new wallet: blocked.
4. Invoice for the landlord (new payee), 1.50 tUSD8: needs approval. Approve it in the wallet.
5. `npm run redteam -- <vault> <listed payee> --send`: the agent key tries to break the rules. Link the reverted transactions.
6. Pause, then revoke.

Controls without the dashboard: `npm run guardian:pause -- <vault>`, `npm run unpause -- <vault>`, `npm run revoke -- <vault>`. After an unpause, also press Resume in the dashboard.

## Evidence to save for the submission
- Vault address and the deploy transaction, as explorer links
- One transaction hash for each step above (green payment, veto, approval, pause, revoke) and the red-team ones
- The exact commit that was deployed (`git rev-parse HEAD`), linked on GitHub
- A screenshot of the dashboard after the run

## Before you submit
- Public repository with the MIT license (already in the repo).
- No keys, `.env` files or API keys in the repository or its history. Check with `git log --all -p -S"PRIVATE_KEY=0x"` and `git ls-files | findstr /i env`.
- The hosted demo opens without a login (the static demo mode does).
- The deadline is 11 December 2026, 08:00 UTC (9:00 AM Lagos). Late submissions are not accepted.

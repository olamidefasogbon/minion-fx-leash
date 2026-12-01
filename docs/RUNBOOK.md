# Runbook (Aevum testnet)

Get chain id, RPC URL, explorer, tUSD8 address, test tokens and gas from the starter kit or Discord. Check that tUSD8 is a plain ERC-20 and that a browser wallet can connect.

1. `cp .env.example .env` and fill it. Use separate keys for owner, agent and guardian. The owner key stays in your browser wallet and your own terminal, never on the server.
2. `forge test`, then `forge build`.
3. `npm run check`. Fund the agent and guardian addresses with gas.
4. `OWNER_PRIVATE_KEY=0x... npm run deploy` and note the vault address.
5. Edit `examples/policy.json` (`owner` is the vault address; real payees). Send tUSD8 to the vault.
6. `npm start` in one terminal.
7. In another: `OWNER_PRIVATE_KEY=0x... npm run setup -- --policy examples/policy.json --days 14`
8. Open `http://localhost:8788`, enter the API token and vault address.

In PowerShell set the key first: `$env:OWNER_PRIVATE_KEY="0x..."`, then run the `npm` command.

## Demo script
1. Small invoice for a trusted payee: pays at once.
2. Invoice for an approved payee: veto it.
3. Poisoned invoice asking to pay a new wallet: blocked.
4. `npm run redteam -- <vault> <listed payee> --send`: the agent key tries to break the rules. Link the reverted transactions.
5. A new-payee payment waits; approve it in the wallet.
6. Pause, then revoke.

Controls without the dashboard: `npm run guardian:pause -- <vault>`, `npm run unpause -- <vault>`, `npm run revoke -- <vault>`. After an unpause, also press Resume in the dashboard.

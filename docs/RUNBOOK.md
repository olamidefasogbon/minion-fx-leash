# Runbook (Aevum testnet)

Everything chain-specific comes from the challenge starter kit and Discord. Ask there for: chain id, RPC URL, explorer, the tUSD8 address and how to get test tUSD8 and gas, and whether tUSD8 is a plain ERC-20.

1. `cp .env.example .env` and fill it. `openssl rand -hex 32` for `SESSION_ENC_KEY`. Create three keys: **owner** (CLI only), **agent** (server), optional **guardian** (server, pause-only).
2. `npm run check` (read-only): confirms the chain id, shows the agent address, and prints each token's real decimals. Fund the agent address with gas.
3. `forge build`, then `OWNER_PRIVATE_KEY=0x... npm run deploy`. Note the vault address.
4. Edit `examples/policy.json`: `owner` = the vault address, real payees, caps, lanes. Send test tUSD8 to the vault.
5. `OWNER_PRIVATE_KEY=0x... npm run setup -- --policy examples/policy.json --days 14` allowlists the token and payees, grants the agent a session (cap = `caps.perDay` per day), and registers the policy with the server.
6. `npm start`; open `http://localhost:8788`, enter `API_TOKEN` and the vault address.
7. Send tUSD8 to the vault from another address. Watch the job plan, pass the Sentinel, wait in its lane, and pay.
8. **Evidence for the submission:** `npm run redteam -- <vault> --send` acts as a compromised agent and tries a non-allowlisted payment, an over-cap payment and an unlisted token. Each is blocked by the contract; with `--send` the reverted transactions land on chain as links you can show. Then pause with `npm run guardian:pause -- <vault>` and show the agent can no longer pay; resume with the owner key.
9. Revoke when done: the owner calls `revokeSession(agent, token)`.

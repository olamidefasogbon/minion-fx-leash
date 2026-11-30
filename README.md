# minion-fx-leash

A leashed payout agent for the **Aevum testnet** (QDay). A `PolicyVault` smart contract holds the money and enforces, on chain, everything an agent is allowed to do. A small runtime watches deposits, plans a payday, has an independent Sentinel check the plan, involves a human when it matters, and pays through the vault.

Built for the Aevum Builder Challenge #1 (stablecoin payment applications on the Aevum testnet with tUSD8). Test tokens only. The sibling repo `minion-fx` is a separate project for the Celo hackathon.

## The idea: separation of powers, enforced by the chain

| Role | Can | Cannot |
|---|---|---|
| **Owner** | configure payees and tokens, grant and revoke sessions, withdraw, pause, unpause | |
| **Agent** | `pay`, only to allowlisted payees, only allowlisted tokens, within a per-period cap, before expiry | change any setting, withdraw, un-pause |
| **Guardian** | `pause` | pay, withdraw, un-pause, change anything |

The guardian is the on-chain form of the off-chain Sentinel: a watcher that can say no but never move money. A compromised guardian cannot undo a pause, because only the owner can unpause.

Unlike a wallet-level session, the **payee allowlist is enforced by the contract**, so a stolen agent key still cannot pay an attacker.

## Contract: `contracts/src/PolicyVault.sol`

- `pay(token, to, amount, jobId)`: agent only; reverts with a custom error for each refusal (`PayeeNotAllowed`, `TokenNotAllowed`, `NoSession`, `SessionExpired`, `CapExceeded`, `Paused`)
- rolling per-period spend cap per (agent, token) session
- `revokeSession` is instant, one transaction
- effects before interaction, reentrancy guard, tokens that return nothing (USDT-style) handled
- events for every action; `Paid` carries a job id for the audit trail

21 Foundry tests, including a fuzz test that the agent can never move more than its cap in a window, and a reentrancy test that was **mutation-checked** (it fails if the guard is removed).

## Runtime

Shared with the sibling project and fully general: the Planner (pure), the Sentinel (independent, fails closed), a state machine, an append-only ledger in SQLite, a multi-owner runner, and a dashboard with a human in the loop.

- **Green** runs by itself. **Amber** announces with a veto window. **Red** waits for approval.
- Any token the vault allows. Token decimals are read from the chain, never assumed.
- Any payees, splits, caps and lanes: all in the owner's policy. Many owners at once, keyed by vault address. No sign-up.
- This deployment pays and keeps; it has no conversion step (that lives in `minion-fx`).
- If the Sentinel blocks a job, the runtime pauses the vault on chain through the guardian key and tells the owner.

## Quick start

```bash
npm install
npm test                 # 74 tests (runtime)
npm run evals            # 25 injected faults vs the Sentinel
forge test               # 21 contract tests  (install Foundry: https://getfoundry.sh)
```

Needs Node 22.13 or newer (tested on 22.23). Deploying does not need Foundry: the compiled contract is shipped in `artifacts/PolicyVault.json`. Foundry is only needed to run the contract tests or recompile. First `forge install foundry-rs/forge-std` if `lib/forge-std` is missing.

Live run: see `docs/RUNBOOK.md`.

## Status: read before relying on anything

| Part | Status |
|---|---|
| PolicyVault contract | Written, **21 Foundry tests pass** (compiled with solc 0.8.30). Not deployed. **Not audited.** |
| Runtime (planner, Sentinel, orchestrator, SQLite, API, dashboard) | Written and tested (74 tests, mocks) |
| VaultExecutor, chain reader, deploy / setup / pause / redteam CLIs | Written, type-checked, tested against a fake chain, **never run against the Aevum testnet** |
| Aevum specifics (chain id, RPC, explorer, tUSD8 address, whether it is plain ERC-20, gas token) | **Unknown to me.** All come from the environment. Take them from the starter kit |
| ERC-8004 identity on Aevum | Not built. The challenge lists it as one way to show QDay integration; check whether a registry exists on the testnet |

## Known limits

- The contract has **no ownership transfer** and no upgrade path, by design (small, readable). Redeploy to change owner.
- Sessions are per (agent, token). A new `grantSession` replaces the old one and resets its spent counter.
- A job is several `pay` calls. If the second fails after the first confirmed, the job ends `FAILED` with the confirmed hashes recorded; no automatic unwind.
- Single-operator API: writes need `API_TOKEN`. Wallet-signature login is the next step.
- Not audited. Testnet only.

## Layout

```
contracts/src/PolicyVault.sol     the vault
contracts/test/PolicyVault.t.sol  21 Foundry tests
src/core/      planner, sentinel, orchestrator, ports, policy
src/infra/     SQLite store, AES-GCM, in-memory ledger
src/aevum/     config, chain helpers, vault ABI, VaultExecutor
src/server/    HTTP API, runner, dashboard notifier, entrypoint
src/cli/       deploy, setup, check, guardian pause, redteam
web/           dashboard
test/ evals/   runtime tests and the fault catalogue
docs/          architecture, runbook, challenge checklist, eval results
```

MIT licensed.

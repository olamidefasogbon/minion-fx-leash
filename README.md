# minion-fx-leash

A leashed payout agent for the **Aevum testnet** (QDay). A `PolicyVault` smart contract holds the money and enforces, on chain, everything an agent is allowed to do. A small runtime watches deposits, plans a payday, has an independent Sentinel check the plan, involves a human when it matters, and pays through the vault.

Built for the Aevum Builder Challenge #1 (stablecoin payment applications on the Aevum testnet with tUSD8). Test tokens only. The sibling repo `minion-fx` is a separate project for the Celo hackathon.

## The idea: the AI suggests, the chain limits, you decide the risky part

An agent that reads invoices can be fooled. So it holds no key, and the vault decides how much human attention each payment needs.

```mermaid
flowchart TD
    I[Invoice or message, untrusted] --> A[Invoice agent: reads, has no key]
    D[tUSD8 deposit] --> P[Planner and Sentinel: fixed rules]
    A --> C[Payee and limit checks]
    P --> Q[Payment queue]
    C --> Q
    Q --> V{PolicyVault picks the lane}
    V -->|green| G[Pays now]
    V -->|amber| M[Waits: owner or guardian can veto]
    V -->|red| R[Waits for the owner's wallet approval]
    M --> G
    R --> G
```

| Lane | When | Human role |
|---|---|---|
| Green | Trusted payee, up to `autoMax`, inside `autoBudget` | Reads the receipt |
| Amber | Approved payee, above `autoMax`, or budget used up | Can veto during the delay |
| Red | New payee, or above `vetoMax` | Must approve |
| Refused | Unlisted payee or token, above `perJob`, no session, paused | Approval cannot override it |

## Roles

| Role | Can | Cannot |
|---|---|---|
| Owner | set rules, approve, veto, revoke, pause, unpause, withdraw | |
| Agent | propose payments, execute ready ones | approve, change rules, withdraw, unpause |
| Guardian (Sentinel) | pause, veto | pay, approve, withdraw, unpause |

## Contract guarantees

- The contract picks the lane. The caller cannot.
- `approve` repeats token, payee and amount, so the owner signs exact terms.
- A payment id can never be used twice.
- All rules are checked again at execution.
- Pause, revoke, a new session or removing the payee voids waiting payments. They also lapse after 7 days.

## Quick start

```bash
npm install
npm test
npm run evals
forge test
```

Needs Node 22.13 or newer and [Foundry](https://getfoundry.sh) to build and test the contract. Live run: `docs/RUNBOOK.md`.

## Status

| Part | Status |
|---|---|
| PolicyVault and its Foundry tests | **Rewritten, not yet compiled or tested.** Not audited. Not deployed |
| Runtime, settlement, invoice checks | Tests pass against a fake vault |
| viem chain code and command scripts | **Not yet type-checked against viem or run on a chain** |
| Invoice agent model call | **Not yet run against the live API** |
| Dashboard | Landing page, six app pages, a working demo mode on sample data (Adeyemi persona, guided steps) and a Ctrl+K palette. Exercised with a mock server and a mock wallet, not a real chain |
| Aevum chain id, RPC, explorer, tUSD8 address | Set from the starter kit |

## Known limits

- A fooled agent can still misuse a **listed** payee: wrong amount to a trusted payee within `autoBudget` pays with no wait; amber payments pay unless vetoed. Keep the budget small.
- Periods are fixed windows, not sliding. Close to a reset, up to twice a limit can be spent in a short time.
- A new session resets the period counters.
- The off-chain daily limit counts a rolling 24 hours; the contract counts its own periods.
- A transaction dropped by the network without a receipt stays "queued" and needs a manual check.
- Pausing from the dashboard needs a wallet confirmation. The server stops sending as soon as you click.
- Single operator API token. It can read data, submit invoices and hold or resume sending. It cannot approve.
- No ownership transfer or upgrade path. Testnet only.

## Layout

```
contracts/src/PolicyVault.sol     the vault
contracts/test/PolicyVault.t.sol  Foundry tests
src/core/      planner, sentinel, orchestrator, settlement, policy
src/agent/     invoice agent (no keys)
src/infra/     SQLite store, in-memory ledger
src/aevum/     config, chain helpers, vault ABI, vault port
src/server/    HTTP API, runner, entrypoint
src/cli/       deploy, setup, check, pause, revoke, redteam
web/           dashboard
test/ evals/   runtime tests and the fault catalogue
docs/          architecture, runbook, challenge checklist, eval results
```

MIT licensed.

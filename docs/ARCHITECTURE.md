# Architecture

```mermaid
flowchart TD
    D[tUSD8 sent to the vault] --> W[Watcher]
    W --> P[Planner]
    P --> S[Sentinel: independent re-check]
    S -->|violation| G[Guardian key pauses the vault on chain]
    S --> L{Lane}
    L -->|green| E
    L -->|amber: veto window| E
    L -->|red: approval| E
    E[VaultExecutor pre-checks the vault's views] --> V[PolicyVault.pay]
    V --> R[Receipt in the ledger, Paid event on chain]
```

Two layers of protection, deliberately independent:
1. **Off chain:** the Planner proposes, the Sentinel re-derives and vetoes, a human decides in the amber and red lanes.
2. **On chain:** the vault refuses anything outside the owner's allowlist, cap and expiry, whatever the runtime says.

If the runtime were fully compromised, the on-chain layer still bounds the damage to the cap, to allowlisted payees, until expiry or revocation.

## Contract state machine (per agent and token)
`granted → (pay within cap) → window rolls over → … → expired | revoked`; `pause` freezes all agents; only the owner resumes.

## Job lifecycle
Same as the sibling project: DETECTED → PLANNED → VERIFIED → (AWAITING_HUMAN) → SUBMITTED → CONFIRMED → RECEIPTED, with terminal states SKIPPED, DEFERRED, BLOCKED, BLOCKED_BY_SENTINEL, CANCELLED, EXPIRED, FAILED. Illegal transitions throw.

# Architecture

The diagram and lane rules are in the README.

## Why two layers
- **Off chain:** the Planner proposes and the Sentinel re-derives and vetoes. Invoice readings are checked against the payee list and limits. These layers can be wrong without losing the guarantees below.
- **On chain:** payee list, trust, limits, lanes, veto delay, approval, expiry and replay protection. A stolen agent key is bound by all of them.

## Payment lifecycle
`propose` then, for amber and red, `approve` or `cancel`, then `execute`. Green executes inside `propose`.
`paymentState(id)` returns None, Waiting, Ready, Executed, Cancelled or Void.

## Settlement
Each tick reads the vault first, sends at most one transaction per payment and saves its hash at once.
Errors are retried on the next tick. The contract refuses a repeated id, so retrying cannot pay twice.

## Job lifecycle
DETECTED, PLANNED, VERIFIED, SUBMITTED, (AWAITING_HUMAN), CONFIRMED, RECEIPTED.
Other endings: SKIPPED, DEFERRED, BLOCKED, BLOCKED_BY_SENTINEL, CANCELLED, EXPIRED, FAILED.

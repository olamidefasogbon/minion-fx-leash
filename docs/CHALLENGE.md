# Aevum Builder Challenge #1: checklist

From the challenge text as of 25 Nov 2026. Re-read it before submitting.

Deadlines: submissions close **11 Dec 2026, 08:00 UTC**; judging 12 to 14 Dec; Demo Day 15 Dec (top 5 present for 3 to 5 minutes). Prizes: $800 / $500 / $200 in USDT.

Build rules: all code written during the build window (16 Nov to 11 Dec); testnet and test tokens only; solo or teams of 2 to 4.

Submission: public GitHub repo, evidence of Aevum / QDay integration (smart contracts, ERC-8004, QDay dapps), live deployment or Docker image, a project overview (problem, architecture, core workflows, technologies), no malicious code.

## How this repo answers the judging criteria
| Criterion | Where |
|---|---|
| User experience and presentation | dashboard (`web/`): approvals, veto window, job trail, pause and resume, responsive |
| Demo clear, verifiable on chain | `npm run redteam -- <vault> --send`, tx hashes and explorer links, `Paid` events with job ids |
| Documentation | README, `docs/RUNBOOK.md`, architecture diagrams, env variables in `.env.example`, testnet addresses (fill in after deploying) |
| Innovation and originality | a guardian that can only pause; on-chain payee allowlist; independent Sentinel with a fault-injection eval |
| Technical quality | 21 contract tests plus fuzz and a mutation-checked reentrancy test; 74 runtime tests; idempotent payments; fail-closed checks |
| Real-world utility | payout agent for small businesses and freelancers; per-owner limits; human in the loop only when it matters |
| Safety, trust and controls | least privilege, session expiry, spend caps, instant revocation, pause, audit trail |

## Before you submit
- [ ] Deploy to the Aevum testnet; verify the contract source on the explorer (ask in Discord how)
- [ ] Put the testnet addresses in the README
- [ ] Record the demo: fund, pay, red-team attempts blocked, guardian pause, owner resume, revoke
- [ ] Ask in Discord whether the same author may enter a sibling project in another hackathon, and state in the submission that `minion-fx` is a separate Celo project with a different use case
- [ ] Do not present testnet activity as mainnet usage

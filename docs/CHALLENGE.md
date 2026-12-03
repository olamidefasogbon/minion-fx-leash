# Aevum Builder Challenge #1: checklist

From the challenge text as of 25 Nov 2026. Re-read it before submitting.

Deadlines: submissions close **11 Dec 2026, 08:00 UTC**; judging 12 to 14 Dec; Demo Day 15 Dec (top 5 present for 3 to 5 minutes). Prizes: $800 / $500 / $200 in USDT.

Build rules: all code written during the build window (16 Nov to 11 Dec); testnet and test tokens only; solo or teams of 2 to 4.

Submission: public GitHub repo, evidence of Aevum / QDay integration (smart contracts, ERC-8004, QDay dapps), live deployment or Docker image, a project overview (problem, architecture, core workflows, technologies), no malicious code.

## How this repo answers the judging criteria
| Criterion | Where |
|---|---|
| User experience and presentation | dashboard (`web/`): budget meter, three lanes, wallet approval, veto, audit trail, mobile layout |
| Demo clear, verifiable on chain | demo script in `docs/RUNBOOK.md`, explorer links, `Paid` events |
| Documentation | README, runbook, architecture, `.env.example`, testnet addresses (add after deploying) |
| Innovation and originality | the chain picks each payment's lane; the AI that reads invoices holds no key |
| Technical quality | Foundry tests, runtime tests, retry-safe settlement, replay protection |
| Real-world utility | payouts for small businesses and freelancers |
| Safety, trust and controls | limits, expiry, veto, exact-terms approval, pause, revoke, audit trail |

## Before you submit
- [ ] `npm install`, `npm test`, `npm run typecheck`, `forge test` all pass
- [ ] Confirm all code was written inside the build window, including anything shared with `minion-fx`; ask the organisers if unsure
- [ ] Provide a live demo or Docker image
- [ ] Deploy to the Aevum testnet; verify the contract source on the explorer (ask in Discord how)
- [ ] Put the testnet addresses in the README
- [ ] Record the demo: fund, pay, red-team attempts blocked, guardian pause, owner resume, revoke
- [ ] Ask in Discord whether the same author may enter a sibling project in another hackathon, and state in the submission that `minion-fx` is a separate Celo project with a different use case
- [ ] Do not present testnet activity as mainnet usage

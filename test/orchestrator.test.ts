import { beforeEach, describe, expect, it } from "vitest";
import { processDeposit, type Deps } from "../src/core/orchestrator.js";
import { planPayday } from "../src/core/planner.js";
import { parsePolicy, type Policy } from "../src/core/policy.js";
import { InMemoryLedger } from "../src/infra/memoryLedger.js";
import { MUM, OTHER, RATES, REF_RATES, NOW, exampleDeposit, examplePolicy, tokens } from "./fixtures.js";
import { FixedClock, MockExecutor, MockQuotes, ScriptedNotifier } from "./mocks.js";

let clock: FixedClock, executor: MockExecutor, notifier: ScriptedNotifier, ledger: InMemoryLedger;
let plan: MockQuotes, reference: MockQuotes, firm: MockQuotes, policy: Policy;

const deps = (over: Partial<Deps> = {}): Deps => ({ clock, tokens, quotes: plan, reference, firm, executor, notifier, ledger, retry: { attempts: 3, backoffMs: 0 }, ...over });
const asJson = (p: Policy) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

beforeEach(() => {
  clock = new FixedClock(NOW);
  executor = new MockExecutor();
  notifier = new ScriptedNotifier();
  ledger = new InMemoryLedger();
  plan = new MockQuotes(clock, RATES, "plan");
  reference = new MockQuotes(clock, REF_RATES, "reference");
  firm = new MockQuotes(clock, RATES, "firm");
  policy = examplePolicy();
});

describe("processDeposit", () => {
  it("amber: announces, proceeds, executes every corridor and the dollar payment, receipts", async () => {
    const out = await processDeposit(deps(), policy, exampleDeposit());
    expect(out.state).toBe("RECEIPTED");
    expect(notifier.messages).toContain("announce");
    expect(executor.calls.map((c) => c.action.kind)).toEqual(["convert", "pay", "convert", "pay"]);
    expect(out.txHashes).toHaveLength(4);
    expect(ledger.spentSince(policy.owner, 0)).toBe(800_000_000n);
    expect(ledger.entries(out.jobId).map((e) => e.state)).toEqual(["DETECTED", "PLANNED", "VERIFIED", "AWAITING_HUMAN", "SUBMITTED", "CONFIRMED", "RECEIPTED"]);
  });
  it("amber: a veto cancels everything", async () => {
    notifier.vetoDecision = "vetoed";
    const out = await processDeposit(deps(), policy, exampleDeposit());
    expect(out.state).toBe("CANCELLED");
    expect(executor.calls).toHaveLength(0);
  });
  it("red lane: approve executes; reject or timeout does not", async () => {
    policy = parsePolicy({ ...asJson(policy), payees: [{ id: "mum", label: "Mum", address: MUM, trust: "new" }, { id: "landlord", label: "L", address: OTHER, trust: "trusted" }] });
    expect((await processDeposit(deps(), policy, exampleDeposit())).state).toBe("RECEIPTED");
    notifier.approvalDecision = "rejected";
    expect((await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0x2:0"))).state).toBe("CANCELLED");
    notifier.approvalDecision = "timeout";
    expect((await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0x3:0"))).state).toBe("EXPIRED");
  });
  it("green: trusted payees and small spend run with no human", async () => {
    policy = parsePolicy({ ...asJson(policy), payees: [{ id: "mum", label: "Mum", address: MUM, trust: "trusted" }, { id: "landlord", label: "L", address: OTHER, trust: "trusted" }], lanes: { autoMax: "900000000", vetoMax: "900000000", vetoWindowMs: 600000 } });
    const out = await processDeposit(deps(), policy, exampleDeposit());
    expect(out.plan?.lane).toBe("green");
    expect(notifier.messages).not.toContain("announce");
    expect(out.state).toBe("RECEIPTED");
  });
  it("defers on a below-floor price or a dead quote provider; nothing executes", async () => {
    plan.rates.cNGN = 1_300_000_000n;
    expect((await processDeposit(deps(), policy, exampleDeposit())).state).toBe("DEFERRED");
    plan.rates.cNGN = RATES.cNGN;
    plan.failing = true;
    expect((await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0x2:0"))).state).toBe("DEFERRED");
    expect(executor.calls).toHaveLength(0);
  });
  it("fails closed when the reference quote source is down, and pauses the minion", async () => {
    reference.failing = true;
    const out = await processDeposit(deps(), policy, exampleDeposit());
    expect(out.state).toBe("BLOCKED_BY_SENTINEL");
    expect(out.verdict?.violations.map((v) => v.code)).toContain("NO_REFERENCE_QUOTE");
    expect(executor.paused).toBeDefined();
    expect(executor.calls).toHaveLength(0);
  });
  it("re-prices with a firm quote at execution and defers if the rate moved since approval", async () => {
    notifier.onWait = () => { firm.rates.cNGN = 1_460_000_000n; }; // 2.7% worse than the approved price
    const out = await processDeposit(deps(), policy, exampleDeposit());
    expect(out.state).toBe("DEFERRED");
    expect(executor.calls).toHaveLength(0);
    expect(ledger.entries(out.jobId).at(-1)?.note).toMatch(/rate moved/);
  });
  it("firm price below the floor at execution defers; Sentinel stops a firm price far from the reference", async () => {
    notifier.onWait = () => { firm.rates.cNGN = 1_380_000_000n; };
    expect((await processDeposit(deps(), policy, exampleDeposit())).state).toBe("DEFERRED");
    notifier.onWait = () => { firm.rates.cNGN = 1_495_000_000n; reference.rates.cNGN = 1_475_000_000n; }; // small drift from the plan, but 135 bps off the reference
    const out = await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0x2:0"));
    expect(out.state).toBe("BLOCKED_BY_SENTINEL"); // tolerance is 100 bps
  });
  it("skips small deposits, blocks revoked policies", async () => {
    expect((await processDeposit(deps(), policy, exampleDeposit(5_000_000n))).state).toBe("SKIPPED");
    expect((await processDeposit(deps(), { ...policy, revoked: true }, exampleDeposit(1_000_000_000n, NOW, "0x2:0"))).state).toBe("BLOCKED");
  });
  it("a repeated deposit event never pays twice", async () => {
    const d = exampleDeposit();
    await processDeposit(deps(), policy, d);
    const again = await processDeposit(deps(), policy, d);
    expect(again.duplicate).toBe(true);
    expect(executor.calls).toHaveLength(4);
  });
  it("retries transient errors; hard failure ends FAILED and tells the human", async () => {
    executor.transientFailures = 2;
    expect((await processDeposit(deps(), policy, exampleDeposit())).state).toBe("RECEIPTED");
    executor.hardFail = true;
    const out = await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0x2:0"));
    expect(out.state).toBe("FAILED");
    expect(notifier.messages.some((m) => m.includes("failed"))).toBe(true);
  });
  it("daily cap spans jobs for the same owner only", async () => {
    await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0xa:0"));
    await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0xb:0"));
    const third = await processDeposit(deps(), policy, exampleDeposit(1_000_000_000n, NOW, "0xc:0"));
    expect(third.state).toBe("BLOCKED"); // 800 + 800 + 800 > 2000
    const otherOwner = parsePolicy({ ...asJson(policy), owner: OTHER });
    const ok = await processDeposit(deps(), otherOwner, exampleDeposit(1_000_000_000n, NOW, "0xd:0"));
    expect(ok.state).toBe("RECEIPTED");
  });
  it("Sentinel stops a buggy planner that pays the wrong address; no money moves", async () => {
    const buggy: typeof planPayday = (input) => {
      const p = planPayday(input);
      for (const i of p.items) for (const a of i.actions) if (a.kind === "pay") a.to = "0x4444444444444444444444444444444444444444";
      return p;
    };
    const out = await processDeposit(deps({ planner: buggy }), policy, exampleDeposit());
    expect(out.state).toBe("BLOCKED_BY_SENTINEL");
    expect(out.verdict?.violations.map((v) => v.code)).toContain("PAYEE_ADDRESS_MISMATCH");
    expect(executor.calls).toHaveLength(0);
  });
  it("handles any corridor: a policy with only reais and no dollars", async () => {
    policy = parsePolicy({ ...asJson(policy), splits: [{ id: "all-brl", kind: "convert_keep", bps: 10000, toToken: "wBRL", minRate: "5000000" }], payees: [] });
    const out = await processDeposit(deps(), policy, exampleDeposit(100_000_000n));
    expect(out.state).toBe("RECEIPTED");
    expect(executor.calls.map((c) => c.action.kind)).toEqual(["convert"]);
  });
  it("receipt reports savings against each split's own baseline", async () => {
    const out = await processDeposit(deps(), policy, exampleDeposit());
    // 400 USDT at 1500 vs baseline 1450 = 50 NGN per USD = 20,000 NGN (6 decimals)
    expect(out.receipt?.savingsVsBaseline.cNGN).toBe(20_000_000_000n);
    expect(out.receipt?.savingsVsBaseline.wBRL).toBeUndefined();
  });
});

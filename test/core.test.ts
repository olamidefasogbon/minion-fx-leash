import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { convertAmount, deviationBps, formatUnits, impliedRate } from "../src/core/money.js";
import { classifyLane, planPayday, splitAmounts } from "../src/core/planner.js";
import { assertTokensKnown, parsePolicy } from "../src/core/policy.js";
import { verify } from "../src/core/sentinel.js";
import { canTransition, isTerminal } from "../src/core/states.js";
import { InMemoryLedger } from "../src/infra/memoryLedger.js";
import { MUM, NOW, OTHER, OWNER, REF_RATES, RATES, examplePolicy, exampleDeposit, makeBaseScenario, quotesAt, tokens } from "./fixtures.js";

describe("money", () => {
  it("converts across different decimals", () => {
    expect(convertAmount(500_000_000n, 1_500_000_000n, 6, 6)).toBe(750_000_000_000n);
    expect(convertAmount(1_000_000n, 5_500_000n, 6, 18)).toBe(5_500_000_000_000_000_000n); // 1 USDT -> 5.5 wBRL (18 dec)
  });
  it("implied rate inverts convert", () => {
    const out = convertAmount(123_456_789n, 5_487_250n, 6, 18);
    const back = impliedRate(123_456_789n, out, 6, 18);
    expect(back >= 5_487_249n && back <= 5_487_250n).toBe(true);
  });
  it("deviation and formatting", () => {
    expect(deviationBps(1_010n, 1_000n)).toBe(100n);
    expect(deviationBps(1n, 0n) > 1_000n).toBe(true);
    expect(formatUnits(1_234_567n, 6)).toBe("1.23");
    expect(formatUnits(5_500_000_000_000_000_000n, 18)).toBe("5.50");
  });
});

describe("policy", () => {
  const raw = () => JSON.parse(JSON.stringify(examplePolicy(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  it("accepts the example and parses amounts to bigint", () => {
    const p = examplePolicy();
    expect(typeof p.caps.perJob).toBe("bigint");
    expect(p.splits.find((s) => s.id === "mum")?.toToken).toBe("cNGN");
  });
  it("rejects bad splits, payees and limits", () => {
    const a = raw(); a.splits[0].bps = 1000;
    expect(() => parsePolicy(a)).toThrow(/sum to 10000/);
    const b = raw(); delete b.splits[1].toToken;
    expect(() => parsePolicy(b)).toThrow(/needs a toToken/);
    const c = raw(); c.splits[1].payeeId = "ghost";
    expect(() => parsePolicy(c)).toThrow(/unknown payee/);
    const d = raw(); d.splits[1].toToken = "USDT";
    expect(() => parsePolicy(d)).toThrow(/into itself/);
    const e = raw(); e.lanes.vetoMax = "9000000000";
    expect(() => parsePolicy(e)).toThrow(/autoMax <= lanes.vetoMax/);
    const f = raw(); f.owner = "0x123";
    expect(() => parsePolicy(f)).toThrow();
  });
  it("rejects a policy naming an unknown token at load time", () => {
    const p = parsePolicy({ ...raw(), splits: [{ id: "x", kind: "convert_keep", bps: 10000, toToken: "NOPE" }] });
    expect(() => assertTokensKnown(p, tokens)).toThrow(/unknown token NOPE/);
  });
});

describe("planner", () => {
  it("plans a ready amber job across two corridors and a dollar payment", () => {
    const { plan } = makeBaseScenario();
    expect(plan.status).toBe("ready");
    expect(plan.lane).toBe("amber");
    expect(plan.spend).toBe(800_000_000n);
    expect(plan.items.map((i) => i.splitId)).toEqual(["keep", "mum", "brl", "rent"]);
    const kinds = plan.items.flatMap((i) => i.actions.map((a) => (a.kind === "pay" ? `pay:${a.token}` : a.kind === "convert" ? `convert:${a.buyToken}` : "hold")));
    expect(kinds).toEqual(["hold", "convert:cNGN", "pay:cNGN", "convert:wBRL", "pay:USDT"]);
  });
  it("is pure", () => {
    expect(makeBaseScenario().plan).toEqual(makeBaseScenario().plan);
  });
  it("skips small deposits and other tokens; blocks dead policies", () => {
    const policy = examplePolicy();
    const q = quotesAt(policy, exampleDeposit(), RATES, "p", NOW);
    expect(planPayday({ deposit: exampleDeposit(5_000_000n), policy, tokens, quotes: {}, now: NOW, spentToday: 0n }).status).toBe("skipped");
    expect(planPayday({ deposit: { ...exampleDeposit(), token: "cNGN" }, policy, tokens, quotes: q, now: NOW, spentToday: 0n }).status).toBe("skipped");
    expect(planPayday({ deposit: exampleDeposit(), policy: { ...policy, revoked: true }, tokens, quotes: q, now: NOW, spentToday: 0n }).status).toBe("blocked");
    expect(planPayday({ deposit: exampleDeposit(), policy, tokens, quotes: q, now: policy.expiresAt + 1, spentToday: 0n }).status).toBe("blocked");
  });
  it("defers on missing, stale, mismatched or below-floor quotes", () => {
    const policy = examplePolicy();
    const deposit = exampleDeposit();
    const good = quotesAt(policy, deposit, RATES, "p", NOW);
    expect(planPayday({ deposit, policy, tokens, quotes: {}, now: NOW, spentToday: 0n }).status).toBe("deferred");
    expect(planPayday({ deposit, policy, tokens, quotes: good, now: NOW + 120_000, spentToday: 0n }).status).toBe("deferred");
    const cheap = quotesAt(policy, deposit, { ...RATES, cNGN: 1_300_000_000n }, "p", NOW);
    const plan = planPayday({ deposit, policy, tokens, quotes: cheap, now: NOW, spentToday: 0n });
    expect(plan.status).toBe("deferred");
    expect(plan.reasons.join(" ")).toMatch(/below the floor/);
    const wrong = { ...good, mum: { ...good.mum!, buyToken: "wBRL" } };
    expect(planPayday({ deposit, policy, tokens, quotes: wrong, now: NOW, spentToday: 0n }).status).toBe("deferred");
  });
  it("blocks on caps", () => {
    const policy = examplePolicy();
    const deposit = exampleDeposit();
    const q = quotesAt(policy, deposit, RATES, "p", NOW);
    const plan = planPayday({ deposit, policy, tokens, quotes: q, now: NOW, spentToday: 1_500_000_000n });
    expect(plan.status).toBe("blocked");
  });
  it("splits sum exactly and a ready plan never spends more than the deposit (property)", () => {
    const policy = examplePolicy();
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (amount) => {
      const parts = Object.values(splitAmounts(amount, policy.splits));
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(amount);
    }), { numRuns: 200 });
    fc.assert(fc.property(fc.bigInt({ min: 10_000_000n, max: 1_000_000_000n }), (amount) => {
      const deposit = exampleDeposit(amount, NOW, "0xprop:0");
      const plan = planPayday({ deposit, policy, tokens, quotes: quotesAt(policy, deposit, RATES, "p", NOW), now: NOW, spentToday: 0n });
      if (plan.status === "ready") expect(plan.spend <= amount).toBe(true);
    }), { numRuns: 200 });
  });
  it("planner and Sentinel agree on every ready plan (property)", () => {
    const policy = examplePolicy();
    fc.assert(fc.property(fc.bigInt({ min: 10_000_000n, max: 1_000_000_000n }), (amount) => {
      const deposit = exampleDeposit(amount, NOW, "0xagree:0");
      const plan = planPayday({ deposit, policy, tokens, quotes: quotesAt(policy, deposit, RATES, "p", NOW), now: NOW, spentToday: 0n });
      if (plan.status !== "ready") return;
      const v = verify({ plan, deposit, policy, tokens, now: NOW, spentToday: 0n, referenceQuotes: quotesAt(policy, deposit, REF_RATES, "r", NOW) });
      expect(v.violations).toEqual([]);
    }), { numRuns: 300 });
  });
});

describe("lanes", () => {
  const policy = examplePolicy();
  const payee = (trust: "new" | "approved" | "trusted") => ({ id: "t", label: "T", address: MUM, trust });
  it("green, amber, red", () => {
    expect(classifyLane({ policy, spend: 50_000_000n, paidPayees: [payee("trusted")] }).lane).toBe("green");
    expect(classifyLane({ policy, spend: 500_000_000n, paidPayees: [payee("trusted")] }).lane).toBe("amber");
    expect(classifyLane({ policy, spend: 50_000_000n, paidPayees: [payee("approved")] }).lane).toBe("amber");
    expect(classifyLane({ policy, spend: 900_000_000n, paidPayees: [] }).lane).toBe("red");
    expect(classifyLane({ policy, spend: 1n, paidPayees: [payee("new")] }).lane).toBe("red");
  });
});

describe("state machine and ledger", () => {
  it("guards transitions", () => {
    expect(canTransition(undefined, "DETECTED")).toBe(true);
    expect(canTransition("PLANNED", "SUBMITTED")).toBe(false);
    for (const s of ["RECEIPTED", "CANCELLED", "BLOCKED_BY_SENTINEL", "FAILED", "EXPIRED", "DEFERRED"] as const) expect(isTerminal(s)).toBe(true);
  });
  it("ledger rejects illegal transitions and tracks spend per owner", () => {
    const l = new InMemoryLedger();
    l.append({ jobId: "j", state: "DETECTED", at: 1 });
    expect(() => l.append({ jobId: "j", state: "CONFIRMED", at: 2 })).toThrow(/illegal transition/);
    l.recordSpend(OWNER, "a", 100n, 1_000);
    l.recordSpend(OTHER, "b", 50n, 1_000);
    expect(l.spentSince(OWNER, 0)).toBe(100n);
    expect(l.spentSince(OTHER, 2_000)).toBe(0n);
  });
});

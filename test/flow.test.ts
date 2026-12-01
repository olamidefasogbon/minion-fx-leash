import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { processInvoice } from "../src/agent/intake.js";
import { loadEnv } from "../src/aevum/config.js";
import { Refusal } from "../src/core/errors.js";
import { processDeposit } from "../src/core/orchestrator.js";
import { planPayday } from "../src/core/planner.js";
import { parsePolicy } from "../src/core/policy.js";
import { settleJob } from "../src/core/settle.js";
import { SqliteStore } from "../src/infra/sqliteStore.js";
import { createApi, type ApiDeps } from "../src/server/api.js";
import { Runner } from "../src/server/runner.js";
import { MUM, NOW, OTHER, OWNER, exampleDeposit, tokens } from "./fixtures.js";
import { FakeVault, FixedClock, Messages } from "./mocks.js";

const freshStore = () => new SqliteStore(join(mkdtempSync(join(tmpdir(), "leash-")), "t.db"));
const json = (p: unknown) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Keep 30%, pay two payees. No conversions. */
const policy = () =>
  parsePolicy({
    version: 1, owner: OWNER, incomeToken: "USDT", expiresAt: NOW + 86_400_000, minDeposit: "1000000",
    splits: [
      { id: "keep", kind: "keep", bps: 3000 },
      { id: "supplier", kind: "pay", bps: 4000, payeeId: "supplier" },
      { id: "staff", kind: "pay", bps: 3000, payeeId: "staff" },
    ],
    payees: [{ id: "supplier", label: "Supplier", address: MUM, trust: "trusted" }, { id: "staff", label: "Staff", address: OTHER, trust: "approved" }],
    rate: { maxSlippageBps: 50, maxQuoteDeviationBps: 100, maxQuoteAgeMs: 60000 },
    caps: { perJob: "1000000000", perDay: "2000000000" },
    lanes: { autoMax: "100000000", vetoMax: "800000000", vetoWindowMs: 600000 },
  });

function setup() {
  const store = freshStore(), vault = new FakeVault(), notifier = new Messages(), clock = new FixedClock(NOW);
  const deps = { clock, tokens, vault, notifier, ledger: store };
  const job = exampleDeposit().id;
  const pay = () => store.paymentsForJob(job);
  const settle = (send = true) => settleJob(deps, job, send);
  return { store, vault, notifier, clock, deps, job, pay, settle };
}

describe("a deposit", () => {
  it("queues one payment per pay split, with distinct ids", async () => {
    const t = setup();
    expect((await processDeposit(t.deps, policy(), exampleDeposit())).state).toBe("SUBMITTED");
    expect(t.pay().map((p) => [p.to, p.amount, p.status])).toEqual([[MUM, 400_000_000n, "queued"], [OTHER, 300_000_000n, "queued"]]);
    expect(t.pay()[0]!.id === t.pay()[1]!.id).toBe(false);
    expect(t.vault.sent.length).toBe(0);
  });
  it("is recorded once however often it is seen", async () => {
    const t = setup();
    await processDeposit(t.deps, policy(), exampleDeposit());
    expect((await processDeposit(t.deps, policy(), exampleDeposit())).duplicate).toBe(true);
    expect(t.pay().length).toBe(2);
    expect(t.store.spentSince(OWNER, 0)).toBe(700_000_000n);
  });
  it("the Sentinel pauses the vault and queues nothing when the planner is wrong", async () => {
    const t = setup();
    const planner: typeof planPayday = (input) => {
      const plan = planPayday(input);
      const action = plan.items[1]!.actions[0]!;
      if (action.kind === "pay") action.to = "0x000000000000000000000000000000000000dEaD";
      return plan;
    };
    expect((await processDeposit({ ...t.deps, planner }, policy(), exampleDeposit())).state).toBe("BLOCKED_BY_SENTINEL");
    expect(t.vault.pauses).toBe(1);
    expect(t.pay().length).toBe(0);
  });
});

describe("settling payments", () => {
  const queued = async () => { const t = setup(); await processDeposit(t.deps, policy(), exampleDeposit()); return t; };

  it("pays, confirms and writes a receipt", async () => {
    const t = await queued();
    await t.settle(); await t.settle();
    expect(t.pay().map((p) => p.status)).toEqual(["paid", "paid"]);
    expect(t.store.state(t.job)).toBe("RECEIPTED");
    expect(t.vault.sent.length).toBe(2);
  });
  it("retries after an RPC timeout", async () => {
    const t = await queued();
    t.vault.failures = [new Error("HTTP request timed out")];
    await t.settle();
    expect(t.pay()[0]!.status).toBe("queued");
    await t.settle(); await t.settle();
    expect(t.store.state(t.job)).toBe("RECEIPTED");
  });
  it("saves the hash at once and does not resend while the transaction is unmined", async () => {
    const t = await queued();
    t.vault.mine = false;
    await t.settle(); await t.settle(); await t.settle();
    expect(t.vault.sent.length).toBe(2);
    expect(t.pay()[0]!.proposeTx).toBe(t.vault.sent[0]!.hash);
  });
  it("resends a reverted transaction", async () => {
    const t = await queued();
    t.vault.mine = false;
    await t.settle();
    t.vault.receipts.set(t.vault.sent[0]!.hash, "reverted");
    t.vault.mine = true;
    await t.settle(); await t.settle();
    expect(t.pay()[0]!.status).toBe("paid");
  });
  it("waits while the vault says wait, then executes when ready", async () => {
    const t = await queued();
    t.vault.onPropose = () => "waiting";
    await t.settle(); await t.settle();
    expect(t.store.state(t.job)).toBe("AWAITING_HUMAN");
    expect(t.vault.sent.filter((s) => s.fn === "execute").length).toBe(0);
    for (const p of t.pay()) t.vault.states.set(p.id, "ready");
    await t.settle(); await t.settle();
    expect(t.store.state(t.job)).toBe("RECEIPTED");
  });
  it("sends nothing while held", async () => {
    const t = await queued();
    await t.settle(false);
    expect(t.vault.sent.length).toBe(0);
    expect(t.store.state(t.job)).toBe("SUBMITTED");
  });
  it("a veto closes the job and returns the unpaid budget", async () => {
    const t = await queued();
    t.vault.onPropose = (p) => (p.to === MUM ? "executed" : "waiting");
    await t.settle(); await t.settle();
    t.vault.states.set(t.pay()[1]!.id, "cancelled");
    await t.settle();
    expect(t.store.state(t.job)).toBe("CANCELLED");
    expect(t.store.spentSince(OWNER, 0)).toBe(400_000_000n);
  });
  it("a refusal is final, an exhausted cap is not", async () => {
    const t = await queued();
    t.vault.failures = [new Refusal("CapExceeded"), new Refusal("PayeeNotAllowed")];
    await t.settle();
    expect(t.pay().map((p) => p.status)).toEqual(["queued", "refused"]);
    await t.settle(); await t.settle();
    expect(t.store.state(t.job)).toBe("FAILED");
  });
});

describe("runner", () => {
  const make = () => {
    const t = setup();
    t.store.savePolicy(policy(), NOW);
    t.store.setSessionExpiry(OWNER, NOW / 1000 + 3600);
    let fail = 0;
    const runner = new Runner({ store: t.store, tokens, clock: t.clock, notifier: t.notifier, vaultFor: () => t.vault, latestBlock: async () => 10n, confirmations: 0,
      deposits: async () => { if (fail-- > 0) throw new Error("rpc down"); return [exampleDeposit()]; } });
    return { ...t, runner, failOnce: () => { fail = 1; } };
  };
  it("does not move the cursor when reading deposits fails", async () => {
    const t = make();
    t.failOnce();
    await t.runner.tick();
    expect(t.store.getCursor(OWNER)).toBe(undefined);
    await t.runner.tick();
    expect(t.store.getCursor(OWNER)).toBe(10n);
  });
  it("holds queued payments once the owner pauses", async () => {
    const t = make();
    t.vault.onPropose = () => "waiting";
    await t.runner.tick();
    for (const p of t.pay()) t.vault.states.set(p.id, "ready");
    t.store.setActive(OWNER, false);
    await t.runner.tick();
    expect(t.vault.sent.filter((s) => s.fn === "execute").length).toBe(0);
  });
});

describe("invoice agent", () => {
  const run = (t: ReturnType<typeof setup>, reading: unknown, text = "Invoice 7") =>
    processInvoice({ ...t.deps, reader: { read: async () => reading } }, policy(), text);

  it("queues a payment to the saved address of a listed payee", async () => {
    const t = setup();
    const r = await run(t, { payee: "supplier", amount: "25.50", reference: "7" });
    expect(r.status).toBe("queued");
    expect(t.store.paymentsForJob(r.jobId).map((p) => [p.to, p.amount])).toEqual([[MUM, 25_500_000n]]);
  });
  it("does not pay the same invoice twice", async () => {
    const t = setup();
    await run(t, { payee: "Supplier", amount: "25", reference: "7" });
    expect((await run(t, { payee: "Supplier", amount: "25", reference: "7" }, "different words")).status).toBe("duplicate");
  });
  it("blocks what a poisoned invoice would ask for", async () => {
    const t = setup();
    const attempts = [
      { payee: "New wallet", amount: "10" },
      { payee: "Supplier", amount: "10", address: "0x000000000000000000000000000000000000dEaD" },
      { payee: "Supplier", amount: "999999" },
      { payee: "Supplier", amount: "-5" },
      { payee: "Supplier", amount: "1.0000001" },
    ];
    for (const a of attempts) {
      const r = await run(t, a);
      expect(r.status).toBe("blocked");
      expect(t.store.paymentsForJob(r.jobId).length).toBe(0);
    }
  });
});

describe("configuration and API", () => {
  it("environment is validated", () => {
    const good = { RPC_URL: "https://rpc.example", CHAIN_ID: "1", TOKENS_JSON: "[]", AGENT_PRIVATE_KEY: `0x${"1".repeat(64)}`, API_TOKEN: "x".repeat(20) };
    expect(loadEnv(good).PORT).toBe(8788);
    expect(() => loadEnv({ ...good, AGENT_PRIVATE_KEY: "nope" })).toThrow(/AGENT_PRIVATE_KEY/);
  });
  it("saves a policy, needs the token, and has no way to approve a payment", async () => {
    const store = freshStore();
    const deps: ApiDeps = { store, tokens, apiToken: "t".repeat(20), now: () => NOW, indexHtmlPath: "/dev/null",
      chain: { id: 1, rpcUrl: "http://x", nativeSymbol: "ETH", explorer: null, agent: OWNER }, vaultView: async () => { throw new Error("offline"); } };
    const server = createApi(deps);
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { "content-type": "application/json", authorization: `Bearer ${"t".repeat(20)}` };
    const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    try {
      expect((await fetch(`${base}/api/owners/${OWNER}`)).status).toBe(401);
      expect((await post("/api/owners", { policy: json(policy()), expiry: 9999999999 })).status).toBe(200);
      expect((await fetch(`${base}/api/owners/${OWNER}`, { headers })).status).toBe(200);
      expect((await post("/api/jobs/x/decision", { decision: "approved" })).status).toBe(404);
      expect((await post(`/api/owners/${OWNER}/invoices`, { text: "x" })).status).toBe(409);
    } finally { server.close(); }
  });
});

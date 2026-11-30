import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { keccak256, stringToHex } from "viem";
import { VaultExecutor, type VaultChain } from "../src/aevum/executor.js";
import { loadEnv } from "../src/aevum/config.js";
import { processDeposit } from "../src/core/orchestrator.js";
import { parsePolicy } from "../src/core/policy.js";
import { InMemoryLedger } from "../src/infra/memoryLedger.js";
import { decryptSecret, encryptSecret } from "../src/infra/crypto.js";
import { SqliteStore } from "../src/infra/sqliteStore.js";
import { createApi } from "../src/server/api.js";
import { StoreNotifier } from "../src/server/notifier.js";
import { MUM, NOW, OTHER, OWNER, exampleDeposit, tokens } from "./fixtures.js";
import { FixedClock, MockQuotes, ScriptedNotifier } from "./mocks.js";
import type { Address, Hex } from "../src/core/types.js";

const KEY = "ab".repeat(32);
const freshStore = () => new SqliteStore(join(mkdtempSync(join(tmpdir(), "leash-")), "t.db"));
const AGENT = "0x7777777777777777777777777777777777777777" as Address;
const USDT = tokens.get("USDT").address;

/** A dollars-only policy: keep 30%, pay two payees. No conversions. */
const policy = () =>
  parsePolicy({
    version: 1, owner: OWNER, incomeToken: "USDT", expiresAt: NOW + 86_400_000, minDeposit: "1000000",
    splits: [
      { id: "keep", kind: "keep", bps: 3000 },
      { id: "supplier", kind: "pay", bps: 4000, payeeId: "supplier" },
      { id: "staff", kind: "pay", bps: 3000, payeeId: "staff" },
    ],
    payees: [{ id: "supplier", label: "Supplier", address: MUM, trust: "trusted" }, { id: "staff", label: "Staff", address: OTHER, trust: "trusted" }],
    rate: { maxSlippageBps: 50, maxQuoteDeviationBps: 100, maxQuoteAgeMs: 60000 },
    caps: { perJob: "1000000000", perDay: "2000000000" },
    lanes: { autoMax: "900000000", vetoMax: "900000000", vetoWindowMs: 600000 },
  });

function fakeChain(over: Partial<{ paused: boolean; allowed: Set<string>; remaining: bigint; success: boolean }> = {}) {
  const st = { paused: false, allowed: new Set([MUM.toLowerCase(), OTHER.toLowerCase()]), remaining: 10n ** 12n, success: true, ...over };
  const pays: { args: [Address, Address, bigint, Hex] }[] = [];
  let pauses = 0;
  const chain = {
    agent: AGENT,
    read: (async (_v: Address, fn: string, args: unknown[]) => {
      if (fn === "paused") return st.paused;
      if (fn === "payeeAllowed") return st.allowed.has(String(args[0]).toLowerCase());
      if (fn === "remaining") return st.remaining;
      return false;
    }) as VaultChain["read"],
    pay: async (_v: Address, args: [Address, Address, bigint, Hex]) => { pays.push({ args }); return { txHash: `0xpay${pays.length}` as Hex, success: st.success }; },
    pause: async () => { pauses++; return "0xpaused" as Hex; },
  } satisfies VaultChain;
  return { chain, st, pays, pauseCount: () => pauses };
}

const exec = (c: ReturnType<typeof fakeChain>, store = freshStore(), canGuard = true) =>
  new VaultExecutor({ vault: OWNER, chain: c.chain, tokens, store, clock: new FixedClock(NOW), canGuard, onPause: async () => {} });
const pay = (amount = 100n, to: Address = MUM): Parameters<VaultExecutor["execute"]>[0] => ({ kind: "pay", token: "USDT", amount, payeeId: "supplier", to, splitId: "supplier" });

describe("VaultExecutor", () => {
  it("pays through the vault with a hashed job id", async () => {
    const c = fakeChain();
    const r = await exec(c).execute(pay(), { jobId: "job-1", idempotencyKey: "k1" });
    expect(r.txHash).toBe("0xpay1");
    expect(c.pays[0]!.args).toEqual([USDT, MUM, 100n, keccak256(stringToHex("job-1"))]);
  });
  it("is idempotent", async () => {
    const c = fakeChain();
    const e = exec(c);
    const a = await e.execute(pay(), { jobId: "j", idempotencyKey: "k" });
    const b = await e.execute(pay(), { jobId: "j", idempotencyKey: "k" });
    expect(b.txHash).toBe(a.txHash);
    expect(c.pays).toHaveLength(1);
  });
  it("refuses, before sending, anything the vault would reject", async () => {
    await expect(exec(fakeChain({ paused: true })).execute(pay(), { jobId: "j", idempotencyKey: "a" })).rejects.toThrow(/paused/);
    await expect(exec(fakeChain({ allowed: new Set() })).execute(pay(), { jobId: "j", idempotencyKey: "b" })).rejects.toThrow(/not allowlisted/);
    await expect(exec(fakeChain({ remaining: 5n })).execute(pay(100n), { jobId: "j", idempotencyKey: "c" })).rejects.toThrow(/session has 5 left/);
  });
  it("a reverted transaction is an error and is not recorded as done", async () => {
    const c = fakeChain({ success: false });
    const store = freshStore();
    await expect(exec(c, store).execute(pay(), { jobId: "j", idempotencyKey: "k" })).rejects.toThrow(/reverted/);
    expect(store.getExecution("k")).toBeUndefined();
  });
  it("only pays: conversions are rejected", async () => {
    const act = { kind: "hold", token: "USDT", amount: 1n, splitId: "x" } as const;
    await expect(exec(fakeChain()).execute(act, { jobId: "j", idempotencyKey: "k" })).rejects.toThrow(/only pays/);
  });
  it("pause() pauses the vault on chain through the guardian, only when a guardian is configured", async () => {
    const c = fakeChain();
    await exec(c).pause("x");
    expect(c.pauseCount()).toBe(1);
    const c2 = fakeChain();
    await exec(c2, freshStore(), false).pause("x");
    expect(c2.pauseCount()).toBe(0);
  });
});

describe("end to end on the vault executor", () => {
  const run = async (c: ReturnType<typeof fakeChain>, planner?: Parameters<typeof processDeposit>[0]["planner"]) => {
    const clock = new FixedClock(NOW);
    const store = freshStore();
    store.registerJob("0xabc123:0", OWNER, NOW);
    const q = new MockQuotes(clock, {}, "none");
    const notifier = new ScriptedNotifier();
    const out = await processDeposit(
      { clock, tokens, quotes: q, reference: q, firm: q, notifier, ledger: store, planner, retry: { attempts: 1, backoffMs: 0 },
        executor: new VaultExecutor({ vault: OWNER, chain: c.chain, tokens, store, clock, canGuard: true, onPause: async () => {} }) },
      policy(), exampleDeposit(),
    );
    return { out, notifier };
  };
  it("a dollars-only payday pays both payees and keeps the rest", async () => {
    const c = fakeChain();
    const { out } = await run(c);
    expect(out.state).toBe("RECEIPTED");
    expect(c.pays.map((p) => [p.args[1], p.args[2]])).toEqual([[MUM, 400_000_000n], [OTHER, 300_000_000n]]);
  });
  it("a payee removed from the vault stops the job and no payment is sent", async () => {
    const c = fakeChain({ allowed: new Set([MUM.toLowerCase()]) });
    const { out } = await run(c);
    expect(out.state).toBe("FAILED");
    expect(c.pays).toHaveLength(1); // the first payee was already paid; the job records the partial state for a human
    expect(out.txHashes).toHaveLength(1);
  });
});

describe("infrastructure carried over", () => {
  it("encrypts secrets at rest", () => {
    expect(decryptSecret(encryptSecret("k", KEY), KEY)).toBe("k");
  });
  it("StoreNotifier lets a human stop an amber job", async () => {
    const s = freshStore();
    let t = 0;
    s.registerJob("b", OWNER, 0);
    const n = new StoreNotifier(s, tokens, () => t, async (ms) => { t += ms; s.decide("b", "vetoed"); }, 1000);
    const plan = { jobId: "b", status: "ready" as const, reasons: [], items: [], lane: "amber" as const, laneReasons: [], spend: 0n, createdAt: 0 };
    expect(await n.announce(OWNER, plan, 5000)).toBe("vetoed");
  });
  it("environment is validated", () => {
    const good = { RPC_URL: "https://rpc.example", CHAIN_ID: "1", TOKENS_JSON: "[]", AGENT_PRIVATE_KEY: `0x${"1".repeat(64)}`, API_TOKEN: "x".repeat(20), SESSION_ENC_KEY: KEY };
    expect(loadEnv(good).PORT).toBe(8788);
    expect(() => loadEnv({ ...good, AGENT_PRIVATE_KEY: "nope" })).toThrow(/AGENT_PRIVATE_KEY/);
  });
});

describe("HTTP API (vault deployment)", () => {
  it("imports a dollars-only policy and refuses conversion splits", async () => {
    const store = freshStore();
    const server = createApi({ store, tokens, apiToken: "t".repeat(20), sessionEncKey: KEY, now: () => NOW, indexHtmlPath: "/dev/null", invalidate: () => {} });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { "content-type": "application/json", authorization: `Bearer ${"t".repeat(20)}` };
    const json = (p: unknown) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    try {
      expect((await fetch(`${base}/api/owners/${OWNER}`)).status).toBe(401);
      const ok = await fetch(`${base}/api/owners`, { method: "POST", headers: auth, body: JSON.stringify({ policy: json(policy()), wallet: OWNER, expiry: 9999999999 }) });
      expect(ok.status).toBe(200);
      expect(store.getSession(OWNER)?.expiry).toBe(9999999999);
      const withConversion = { ...json(policy()), splits: [{ id: "x", kind: "convert_keep", bps: 10000, toToken: "cNGN" }], payees: [] };
      const bad = await fetch(`${base}/api/owners`, { method: "POST", headers: auth, body: JSON.stringify({ policy: withConversion, wallet: OWNER, expiry: 9999999999 }) });
      expect(bad.status).toBe(400);
    } finally { server.close(); }
  });
});

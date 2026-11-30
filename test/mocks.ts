import { TransientError } from "../src/core/errors.js";
import type { ApprovalDecision, Clock, ExecutionContext, Executor, Notifier, QuoteProvider, QuoteRequest, VetoDecision } from "../src/core/ports.js";
import type { Action, Plan, Quote } from "../src/core/types.js";
import { makeQuote, tokens } from "./fixtures.js";

export class FixedClock implements Clock {
  constructor(public t: number) {}
  now() {
    return this.t;
  }
  advance(ms: number) {
    this.t += ms;
  }
}

export class MockQuotes implements QuoteProvider {
  public failing = false;
  public rates: Record<string, bigint>;
  constructor(private readonly clock: Clock, rates: Record<string, bigint>, private readonly source: string, private readonly ttlMs = 30_000) {
    this.rates = { ...rates };
  }
  async getQuote(req: QuoteRequest): Promise<Quote> {
    if (this.failing) throw new Error("quote provider is down");
    const rate = this.rates[req.buyToken];
    if (rate === undefined) throw new Error(`no rate for ${req.buyToken}`);
    return makeQuote(req.sellToken, req.buyToken, req.amountIn, rate, this.clock.now(), this.source, this.ttlMs);
  }
}

export class MockExecutor implements Executor {
  public readonly calls: { action: Action; key: string; txHash: string }[] = [];
  public paused: string | undefined;
  public transientFailures = 0;
  public hardFail = false;
  private n = 0;
  private readonly byKey = new Map<string, string>();
  async execute(action: Action, ctx: ExecutionContext) {
    const done = this.byKey.get(ctx.idempotencyKey);
    if (done) return { txHash: done };
    if (this.hardFail) throw new Error("wallet rejected the transaction");
    if (this.transientFailures > 0) {
      this.transientFailures -= 1;
      throw new TransientError("rpc timeout");
    }
    const txHash = `0xmock${String(++this.n).padStart(4, "0")}`;
    this.byKey.set(ctx.idempotencyKey, txHash);
    this.calls.push({ action, key: ctx.idempotencyKey, txHash });
    return { txHash };
  }
  async pause(reason: string) {
    this.paused = reason;
  }
}

export class ScriptedNotifier implements Notifier {
  public readonly messages: string[] = [];
  public vetoDecision: VetoDecision = "proceed";
  public approvalDecision: ApprovalDecision = "approved";
  public onWait?: () => void;
  async info(_o: string, m: string) {
    this.messages.push(m);
  }
  async announce(_o: string, _p: Plan, _w: number) {
    this.messages.push("announce");
    this.onWait?.();
    return this.vetoDecision;
  }
  async requestApproval(_o: string, _p: Plan, _t: number) {
    this.messages.push("approval-request");
    this.onWait?.();
    return this.approvalDecision;
  }
}

export { tokens };

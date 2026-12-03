import { Refusal } from "../src/core/errors.js";
import type { ChainPaymentState, Clock, Notifier, PaymentIntent, VaultPort } from "../src/core/ports.js";
import type { Hex } from "../src/core/types.js";

export class FixedClock implements Clock {
  constructor(public t: number) {}
  now() {
    return this.t;
  }
  advance(ms: number) {
    this.t += ms;
  }
}

/** A stand-in for the contract: it decides the lane, and refuses a repeated id. */
export class FakeVault implements VaultPort {
  readonly states = new Map<string, ChainPaymentState>();
  readonly sent: { fn: "propose" | "execute"; id: Hex; hash: Hex }[] = [];
  readonly receipts = new Map<string, "success" | "reverted" | "pending">();
  pauses = 0;
  /** Errors thrown by the next writes, in order. */
  failures: Error[] = [];
  /** State a payment moves to when proposed. */
  onPropose: (p: PaymentIntent) => ChainPaymentState = () => "executed";
  /** When false, sent transactions stay unmined. */
  mine = true;
  private n = 0;

  async state(p: PaymentIntent) {
    return this.states.get(p.id) ?? "none";
  }
  async receipt(hash: Hex) {
    return this.receipts.get(hash) ?? "pending";
  }
  private write(fn: "propose" | "execute", p: PaymentIntent, to: ChainPaymentState): Hex {
    const failure = this.failures.shift();
    if (failure) throw failure;
    if (fn === "propose" && this.states.has(p.id)) throw new Refusal("DuplicatePayment");
    const hash = `0x${fn}${++this.n}` as Hex;
    this.sent.push({ fn, id: p.id, hash });
    if (this.mine) {
      this.states.set(p.id, to);
      this.receipts.set(hash, "success");
    }
    return hash;
  }
  async propose(p: PaymentIntent) {
    return this.write("propose", p, this.onPropose(p));
  }
  async execute(p: PaymentIntent) {
    return this.write("execute", p, "executed");
  }
  async pause() {
    this.pauses++;
    return true;
  }
}

export class Messages implements Notifier {
  readonly messages: string[] = [];
  async info(_owner: string, message: string) {
    this.messages.push(message);
  }
}

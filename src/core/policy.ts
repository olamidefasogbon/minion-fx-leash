import { z } from "zod";
import type { Address } from "./types.js";
import type { TokenRegistry } from "./tokens.js";

const AddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "invalid address")
  .transform((v) => v as Address);

/** Token base units. A bigint or a numeric string, so policies can be stored as JSON. */
const AmountSchema = z.coerce.bigint().refine((v) => v >= 0n, "must be >= 0");

const Symbol = z.string().min(1).max(16);

export const PayeeSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  address: AddressSchema,
  /** new: always needs a human. approved: veto window. trusted: may run automatically. */
  trust: z.enum(["new", "approved", "trusted"]),
});

export const SplitSchema = z.object({
  id: z.string().min(1),
  /**
   * keep:         leave the income token in the wallet
   * pay:          send the income token to a payee
   * convert_pay:  convert to `toToken`, then pay a payee
   * convert_keep: convert to `toToken` and keep it
   */
  kind: z.enum(["keep", "pay", "convert_pay", "convert_keep"]),
  bps: z.number().int().min(1).max(10_000),
  payeeId: z.string().optional(),
  toToken: Symbol.optional(),
  /** Never convert below this rate (whole buy-token units per whole income-token unit, scaled 1e6). */
  minRate: AmountSchema.optional(),
  /** Optional: the rate the user usually gets elsewhere, used only to report savings. */
  baselineRate: AmountSchema.optional(),
});

export const PolicySchema = z
  .object({
    version: z.literal(1),
    owner: AddressSchema,
    /** Symbol of the token deposits arrive in, e.g. USDT. */
    incomeToken: Symbol,
    /** ms since epoch. After this the policy does nothing. */
    expiresAt: z.number().int().positive(),
    revoked: z.boolean().default(false),
    /** Deposits below this (income-token base units) are left alone. */
    minDeposit: AmountSchema,
    splits: z.array(SplitSchema).min(1),
    payees: z.array(PayeeSchema),
    rate: z.object({
      maxSlippageBps: z.number().int().min(0).max(1_000),
      /** Max gap between the planning quote and the Sentinel's reference quote. */
      maxQuoteDeviationBps: z.number().int().min(0).max(1_000),
      maxQuoteAgeMs: z.number().int().positive(),
    }),
    caps: z.object({ perJob: AmountSchema, perDay: AmountSchema }),
    lanes: z.object({
      /** A single payment up to this, to a trusted payee, can pay with no wait (green). */
      autoMax: AmountSchema,
      /** All no-wait payments per day, combined. Defaults to autoMax. */
      autoBudget: AmountSchema.optional(),
      /** Up to this with approved or trusted payees gets a veto window (amber). Above it: approval (red). */
      vetoMax: AmountSchema,
      vetoWindowMs: z.number().int().min(1_000),
    }),
  })
  .superRefine((p, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });

    const total = p.splits.reduce((sum, s) => sum + s.bps, 0);
    if (total !== 10_000) issue(`split bps must sum to 10000, got ${total}`, ["splits"]);

    const splitIds = new Set<string>();
    for (const [i, s] of p.splits.entries()) {
      if (splitIds.has(s.id)) issue(`duplicate split id: ${s.id}`, ["splits", i, "id"]);
      splitIds.add(s.id);
    }
    const payeeIds = new Set<string>();
    for (const [i, payee] of p.payees.entries()) {
      if (payeeIds.has(payee.id)) issue(`duplicate payee id: ${payee.id}`, ["payees", i, "id"]);
      payeeIds.add(payee.id);
    }

    for (const [i, s] of p.splits.entries()) {
      const needsPayee = s.kind === "pay" || s.kind === "convert_pay";
      const converts = s.kind === "convert_pay" || s.kind === "convert_keep";
      if (needsPayee && !s.payeeId) issue(`split ${s.id} needs a payeeId`, ["splits", i, "payeeId"]);
      if (needsPayee && s.payeeId && !payeeIds.has(s.payeeId))
        issue(`split ${s.id} references unknown payee ${s.payeeId}`, ["splits", i, "payeeId"]);
      if (!needsPayee && s.payeeId) issue(`split ${s.id} must not set a payeeId`, ["splits", i, "payeeId"]);
      if (converts && !s.toToken) issue(`split ${s.id} needs a toToken`, ["splits", i, "toToken"]);
      if (!converts && (s.toToken || s.minRate || s.baselineRate))
        issue(`split ${s.id} sets conversion fields but does not convert`, ["splits", i]);
      if (converts && s.toToken === p.incomeToken) issue(`split ${s.id} converts a token into itself`, ["splits", i, "toToken"]);
    }

    if (!(p.lanes.autoMax <= p.lanes.vetoMax && p.lanes.vetoMax <= p.caps.perJob && p.caps.perJob <= p.caps.perDay)) {
      issue("require lanes.autoMax <= lanes.vetoMax <= caps.perJob <= caps.perDay", ["lanes"]);
    }
    if (p.lanes.autoBudget !== undefined && p.lanes.autoBudget > p.caps.perDay) issue("require lanes.autoBudget <= caps.perDay", ["lanes", "autoBudget"]);
  });

export type Policy = z.output<typeof PolicySchema>;
export type Payee = z.output<typeof PayeeSchema>;
export type Split = z.output<typeof SplitSchema>;

export function parsePolicy(input: unknown): Policy {
  return PolicySchema.parse(input);
}

/** Throws if the policy names a token the registry does not know. Run after parsing, at load time. */
export function assertTokensKnown(policy: Policy, tokens: TokenRegistry): void {
  const names = new Set<string>([policy.incomeToken]);
  for (const s of policy.splits) if (s.toToken) names.add(s.toToken);
  for (const n of names) if (!tokens.has(n)) throw new Error(`policy uses unknown token ${n}`);
}

/** Policies are stored as JSON; bigints become strings. */
export function policyToJson(policy: Policy): string {
  return JSON.stringify(policy, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

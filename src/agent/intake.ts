import { z } from "zod";
import { keccakId } from "../core/ids.js";
import { formatUnits } from "../core/money.js";
import type { Clock, Ledger } from "../core/ports.js";
import type { Policy } from "../core/policy.js";
import type { TokenRegistry } from "../core/tokens.js";

/**
 * The invoice agent. A model reads untrusted text and says what it thinks is being asked.
 * That answer is treated as untrusted too: it has no key, it cannot add or change a payee,
 * and everything it says is checked here and again by the contract.
 */
export interface InvoiceReader {
  read(text: string, payees: { id: string; label: string }[]): Promise<unknown>;
}

export const ReadingSchema = z.object({
  payee: z.string().min(1).max(100),
  /** Whole token units as text, e.g. "125.50". */
  amount: z.string().min(1).max(40),
  /** Any wallet address the text asks to be paid at. */
  address: z.string().max(100).optional(),
  reference: z.string().max(100).optional(),
});
export type Reading = z.infer<typeof ReadingSchema>;

export interface IntakeResult {
  jobId: string;
  status: "queued" | "blocked" | "duplicate";
  reasons: string[];
  reading: Reading;
}

const DAY_MS = 86_400_000;

function parseAmount(text: string, decimals: number): bigint | undefined {
  const m = /^(\d{1,30})(?:\.(\d+))?$/.exec(text.replaceAll(",", "").trim());
  if (!m || (m[2]?.length ?? 0) > decimals) return undefined;
  return BigInt(m[1]! + (m[2] ?? "").padEnd(decimals, "0"));
}

export async function processInvoice(
  deps: { clock: Clock; tokens: TokenRegistry; ledger: Ledger; reader: InvoiceReader },
  policy: Policy,
  text: string,
): Promise<IntakeResult> {
  const { ledger, clock, tokens } = deps;
  const owner = policy.owner;
  const reading = ReadingSchema.parse(await deps.reader.read(text, policy.payees.map(({ id, label }) => ({ id, label }))));
  const now = clock.now();
  const token = tokens.get(policy.incomeToken);
  const reasons: string[] = [];

  const wanted = reading.payee.trim().toLowerCase();
  const named = policy.payees.find((p) => p.id.toLowerCase() === wanted || p.label.toLowerCase() === wanted);
  const asked = reading.address?.trim().toLowerCase() || undefined;
  if (!named) reasons.push(`"${reading.payee}" is not on your payee list`);
  else if (asked && asked !== named.address.toLowerCase()) reasons.push(`the invoice asks to pay a different address than the one saved for ${named.label}`);

  const amount = parseAmount(reading.amount, token.decimals);
  if (amount === undefined || amount === 0n) reasons.push(`"${reading.amount}" is not a valid amount`);
  else {
    if (amount > policy.caps.perJob) reasons.push(`amount is above your limit of ${formatUnits(policy.caps.perJob, token.decimals)} per payment`);
    if (ledger.spentSince(owner, now - DAY_MS) + amount > policy.caps.perDay) reasons.push("amount would pass your daily limit");
  }
  if (policy.revoked || now >= policy.expiresAt) reasons.push("your policy is revoked or expired");

  const blocked = reasons.length > 0;
  // The same invoice (payee, reference and amount) is only ever paid once.
  const identity = [owner.toLowerCase(), named?.address.toLowerCase(), amount, (reading.reference || text).trim().toLowerCase().replace(/\s+/g, " ")].join("|");
  const jobId = blocked ? `invoice:blocked:${keccakId(`${identity}|${JSON.stringify(reading)}|${text}|${now}`)}` : `invoice:${keccakId(identity)}`;
  if (ledger.state(jobId)) return { jobId, status: "duplicate", reasons: ["this invoice was already submitted"], reading };

  ledger.atomically(() => {
    ledger.registerJob(jobId, owner, now);
    const log = (state: "DETECTED" | "PLANNED" | "BLOCKED" | "VERIFIED" | "SUBMITTED", note: string) => ledger.append({ jobId, state, at: now, note });
    log("DETECTED", `invoice read: ${reading.amount} ${policy.incomeToken} for ${reading.payee}`);
    log("PLANNED", reading.reference ? `reference ${reading.reference}` : "no reference");
    if (blocked) return log("BLOCKED", reasons.join("; "));
    log("VERIFIED", "payee and amount match your rules");
    ledger.addPayment({ id: keccakId(`${jobId}|0`), jobId, owner, token: token.address, to: named!.address, amount: amount!, status: "queued" });
    ledger.recordSpend(owner, jobId, amount!, now);
    log("SUBMITTED", "payment queued for the vault");
  });
  return { jobId, status: blocked ? "blocked" : "queued", reasons, reading };
}

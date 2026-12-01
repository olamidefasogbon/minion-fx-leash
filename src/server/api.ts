import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { processInvoice, type InvoiceReader } from "../agent/intake.js";
import { assertTokensKnown, parsePolicy } from "../core/policy.js";
import type { PaymentRecord } from "../core/ports.js";
import type { TokenRegistry } from "../core/tokens.js";
import type { SqliteStore } from "../infra/sqliteStore.js";

/** Live numbers read from the vault for the dashboard. */
export interface VaultView {
  paused: boolean;
  balance: bigint;
  session: { cap: bigint; spent: bigint; autoBudget: bigint; autoSpent: bigint; autoMax: bigint; reviewMax: bigint; expiresAt: number } | null;
  /** Keyed by payment id, for payments still pending on chain. */
  pending: Record<string, { lane: "green" | "amber" | "red"; readyAt: number; approved: boolean }>;
}

export interface ApiDeps {
  store: SqliteStore;
  tokens: TokenRegistry;
  apiToken: string;
  now: () => number;
  indexHtmlPath: string;
  /** What a browser wallet needs to reach the chain and call the vault. */
  chain: { id: number; rpcUrl: string; nativeSymbol: string; explorer: string | null; agent: string };
  vaultView(owner: string, open: PaymentRecord[]): Promise<VaultView>;
  reader?: InvoiceReader;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readBody(req: IncomingMessage, limit = 64_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function authorised(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * HTTP API for the dashboard and the setup CLI. It cannot approve, cancel, pause or revoke:
 * those are signed by the owner's wallet and sent straight to the vault.
 */
export function createApi(deps: ApiDeps): Server {
  const { store } = deps;
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;

      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(deps.indexHtmlPath));
        return;
      }
      if (req.method === "GET" && path === "/api/health") return json(res, 200, { ok: true });
      if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
      if (!authorised(req, deps.apiToken)) return json(res, 401, { error: "That API token is not right" });

      const match = /^\/api\/owners\/(0x[a-fA-F0-9]{40})(\/active|\/invoices)?$/.exec(path);
      const owner = match?.[1];
      const action = match?.[2];

      if (req.method === "GET" && owner && !action) {
        const policy = store.getPolicy(owner);
        if (!policy) return json(res, 404, { error: "No rules saved for this vault yet. Run the setup command" });
        const payments = store.paymentsFor(owner);
        const open = payments.filter((p) => p.status === "queued" || p.status === "waiting");
        // The dashboard stays usable when the RPC is down; it just shows no live numbers.
        const vault = await deps.vaultView(owner, open).catch(() => null);
        return json(res, 200, {
          policy,
          active: store.isActive(owner),
          sessionExpiry: store.sessionExpiry(owner) ?? null,
          chain: deps.chain,
          tokens: deps.tokens.list(),
          agentEnabled: Boolean(deps.reader),
          vault,
          payments,
          jobs: store.jobsFor(owner).map((j) => ({ ...j, entries: store.entries(j.jobId) })),
          messages: store.messages(owner, 20),
        });
      }

      if (req.method === "POST" && owner && action === "/active") {
        const body = (await readBody(req)) as { active?: boolean };
        store.setActive(owner, body.active === true);
        return json(res, 200, { ok: true });
      }

      if (req.method === "POST" && owner && action === "/invoices") {
        if (!deps.reader) return json(res, 409, { error: "The invoice agent is off. Set ANTHROPIC_API_KEY on the server" });
        const policy = store.getPolicy(owner);
        if (!policy) return json(res, 404, { error: "No rules saved for this vault yet" });
        if (!store.isActive(owner)) return json(res, 409, { error: "Payments are paused" });
        const body = (await readBody(req)) as { text?: unknown };
        if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 8_000) return json(res, 400, { error: "Paste an invoice of up to 8,000 characters" });
        return json(res, 200, await processInvoice({ clock: { now: deps.now }, tokens: deps.tokens, ledger: store, reader: deps.reader }, policy, body.text));
      }

      if (req.method === "POST" && path === "/api/owners") {
        const body = (await readBody(req)) as { policy?: unknown; expiry?: number };
        const policy = parsePolicy(body.policy);
        assertTokensKnown(policy, deps.tokens);
        if (!Number.isInteger(body.expiry)) return json(res, 400, { error: "expiry (unix seconds) is required" });
        if (policy.splits.some((s) => s.kind === "convert_pay" || s.kind === "convert_keep")) return json(res, 400, { error: "this deployment has no conversion step: use keep and pay splits only" });
        store.savePolicy(policy, deps.now());
        store.setSessionExpiry(policy.owner, body.expiry!);
        return json(res, 200, { ok: true, owner: policy.owner });
      }

      return json(res, 404, { error: "not found" });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** ABI of contracts/src/PolicyVault.sol (the parts the runtime and CLI use). */
type In = { name: string; type: string; components?: readonly In[] };
const p = (spec: string): In[] => (spec ? spec.split(",").map((s) => { const [type, name] = s.trim().split(" "); return { type: type!, name: name ?? "" }; }) : []);
const view = (name: string, inputs: string, outputs: In[]) => ({ type: "function" as const, name, stateMutability: "view" as const, inputs: p(inputs), outputs });
const write = (name: string, inputs: In[]) => ({ type: "function" as const, name, stateMutability: "nonpayable" as const, inputs, outputs: [] as In[] });
const error = (name: string, inputs = "") => ({ type: "error" as const, name, inputs: p(inputs) });

const LIMITS: In[] = p("uint128 cap, uint128 maxPerPayment, uint128 reviewMax, uint128 autoMax, uint128 autoBudget, uint64 period, uint64 vetoDelay, uint64 expiresAt");
const SESSION: In = { name: "", type: "tuple", components: [{ name: "limits", type: "tuple", components: LIMITS }, ...p("uint128 spent, uint128 autoSpent, uint64 windowStart, bool active")] };
const PAYMENT: In = { name: "", type: "tuple", components: p("address agent, address token, address to, uint128 amount, uint64 readyAt, uint64 expiresAt, uint64 sessionEpoch, uint64 pauseEpoch, uint8 lane, uint8 status, bool approved") };

export const vaultAbi = [
  view("owner", "", p("address")),
  view("guardian", "", p("address")),
  view("paused", "", p("bool")),
  view("payeeTrust", "address payee", p("uint8")),
  view("remaining", "address agent, address token", p("uint256")),
  view("paymentState", "bytes32 id", p("uint8")),
  view("getSession", "address agent, address token", [SESSION]),
  view("getPayment", "bytes32 id", [PAYMENT]),
  write("setToken", p("address token, bool allowed")),
  write("setPayee", p("address payee, uint8 trust")),
  write("setGuardian", p("address guardian_")),
  write("grantSession", [...p("address agent, address token"), { name: "limits", type: "tuple", components: LIMITS }]),
  write("revokeSession", p("address agent, address token")),
  write("withdraw", p("address token, address to, uint256 amount")),
  write("pause", []),
  write("unpause", []),
  write("propose", p("bytes32 id, address token, address to, uint128 amount")),
  write("approve", p("bytes32 id, address token, address to, uint128 amount")),
  write("cancel", p("bytes32 id")),
  write("execute", p("bytes32 id")),
  error("NotOwner"), error("NotOwnerOrGuardian"), error("NotAgentOrOwner"), error("Paused"), error("Reentrancy"), error("ZeroAddress"), error("ZeroAmount"),
  error("TokenNotAllowed", "address token"), error("PayeeNotAllowed", "address payee"), error("NoSession", "address agent, address token"),
  error("SessionExpired", "uint64 expiredAt"), error("AboveMaxPerPayment", "uint256 requested, uint256 max"), error("CapExceeded", "uint256 requested, uint256 remaining"),
  error("BadSession"), error("DuplicatePayment", "bytes32 id"), error("NotPending", "bytes32 id"), error("PaymentVoid", "bytes32 id"),
  error("TermsMismatch", "bytes32 id"), error("NeedsApproval", "bytes32 id"), error("StillWaiting", "uint64 readyAt"), error("TransferFailed"),
] as const;

/** `PolicyVault.Trust`: 0 means not a payee. */
export const TRUST = { new: 1, approved: 2, trusted: 3 } as const;

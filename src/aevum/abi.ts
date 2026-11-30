/** ABI of contracts/src/PolicyVault.sol (the parts the runtime and CLI use). */
export const vaultAbi = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "guardian", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "tokenAllowed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "payeeAllowed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "remaining", stateMutability: "view", inputs: [{ name: "agent", type: "address" }, { name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setToken", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "allowed", type: "bool" }], outputs: [] },
  { type: "function", name: "setPayee", stateMutability: "nonpayable", inputs: [{ name: "payee", type: "address" }, { name: "allowed", type: "bool" }], outputs: [] },
  { type: "function", name: "setGuardian", stateMutability: "nonpayable", inputs: [{ name: "guardian_", type: "address" }], outputs: [] },
  { type: "function", name: "grantSession", stateMutability: "nonpayable", inputs: [{ name: "agent", type: "address" }, { name: "token", type: "address" }, { name: "cap", type: "uint128" }, { name: "period", type: "uint64" }, { name: "expiresAt", type: "uint64" }], outputs: [] },
  { type: "function", name: "revokeSession", stateMutability: "nonpayable", inputs: [{ name: "agent", type: "address" }, { name: "token", type: "address" }], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "pause", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "unpause", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "pay", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "to", type: "address" }, { name: "amount", type: "uint256" }, { name: "jobId", type: "bytes32" }], outputs: [] },
  { type: "event", name: "Paid", inputs: [{ name: "agent", type: "address", indexed: true }, { name: "token", type: "address", indexed: true }, { name: "payee", type: "address", indexed: true }, { name: "amount", type: "uint256", indexed: false }, { name: "jobId", type: "bytes32", indexed: false }] },
] as const;

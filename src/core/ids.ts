import { keccak256, stringToHex } from "viem";
import type { Hex } from "./types.js";

/** Deterministic payment id: the same job and position always give the same id, so the vault can refuse repeats. */
export const keccakId = (text: string): Hex => keccak256(stringToHex(text));

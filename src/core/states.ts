export type JobState =
  | "DETECTED"
  | "PLANNED"
  | "VERIFIED"
  | "AWAITING_HUMAN"
  | "SUBMITTED"
  | "CONFIRMED"
  | "RECEIPTED"
  | "SKIPPED"
  | "DEFERRED"
  | "BLOCKED"
  | "BLOCKED_BY_SENTINEL"
  | "CANCELLED"
  | "EXPIRED"
  | "FAILED";

const NEXT: Record<JobState, JobState[]> = {
  DETECTED: ["PLANNED", "FAILED"],
  PLANNED: ["VERIFIED", "SKIPPED", "DEFERRED", "BLOCKED", "BLOCKED_BY_SENTINEL", "FAILED"],
  VERIFIED: ["AWAITING_HUMAN", "SUBMITTED", "DEFERRED", "BLOCKED", "BLOCKED_BY_SENTINEL", "EXPIRED", "FAILED"],
  AWAITING_HUMAN: ["SUBMITTED", "CANCELLED", "EXPIRED", "DEFERRED", "BLOCKED", "BLOCKED_BY_SENTINEL", "FAILED"],
  SUBMITTED: ["SUBMITTED", "CONFIRMED", "FAILED"],
  CONFIRMED: ["RECEIPTED"],
  RECEIPTED: [],
  SKIPPED: [],
  DEFERRED: [],
  BLOCKED: [],
  BLOCKED_BY_SENTINEL: [],
  CANCELLED: [],
  EXPIRED: [],
  FAILED: [],
};

export const TERMINAL_STATES: JobState[] = (Object.keys(NEXT) as JobState[]).filter((s) => NEXT[s].length === 0);

export function canTransition(from: JobState | undefined, to: JobState): boolean {
  if (from === undefined) return to === "DETECTED";
  return NEXT[from].includes(to);
}

export function isTerminal(state: JobState): boolean {
  return TERMINAL_STATES.includes(state);
}

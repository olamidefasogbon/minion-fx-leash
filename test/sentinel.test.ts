import { describe, expect, it } from "vitest";
import { CONTROLS, FAULTS, check, runFaultEval } from "../evals/faults.js";
import { makeBaseScenario } from "./fixtures.js";

describe("Sentinel", () => {
  it("accepts the correct base plan", () => {
    expect(check(makeBaseScenario()).violations).toEqual([]);
  });
  it.each(FAULTS.map((f) => [f.id, f] as const))("catches fault: %s", (_id, fault) => {
    const s = structuredClone(makeBaseScenario());
    fault.mutate(s);
    const codes = check(s).violations.map((v) => v.code);
    expect(codes.some((c) => fault.expect.includes(c)), `got ${codes.join(", ") || "nothing"}`).toBe(true);
  });
  it.each(CONTROLS.map((c) => [c.id, c] as const))("does not object to harmless change: %s", (_id, control) => {
    const s = structuredClone(makeBaseScenario());
    control.mutate(s);
    expect(check(s).violations).toEqual([]);
  });
  it("catches every injected fault with zero false positives", () => {
    const r = runFaultEval();
    expect(r.caught).toBe(r.faults.length);
    expect(r.falsePositives).toBe(0);
  });
});

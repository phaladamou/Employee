import { describe, expect, it } from "vitest";

import { evaluateProgress } from "../../orchestration/progress-evaluator.js";

describe("evaluateProgress", () => {
  it("never satisfies on failed tools", () => {
    const r = evaluateProgress("exit_code: 0", "do anything", false);
    expect(r.objectiveSatisfied).toBe(false);
  });

  it("satisfies on any successful tool", () => {
    expect(evaluateProgress("exit_code: 0\nstdout: hi", "do anything", true).objectiveSatisfied).toBe(true);
    expect(evaluateProgress("anything at all", "do anything", true).objectiveSatisfied).toBe(true);
  });

  it("satisfies count missions when a number appears", () => {
    const r = evaluateProgress("total 42", "count the files", true);
    expect(r.objectiveSatisfied).toBe(true);
    expect(r.evidence).toContain("42");
  });

  it("holds count missions until a number appears", () => {
    const r = evaluateProgress("no digits here", "count the files", true);
    expect(r.objectiveSatisfied).toBe(false);
    expect(r.evidence).toContain("No count yet");
  });
});

import { describe, expect, it } from "vitest";

import { evaluateProgress } from "../../orchestration/progress-evaluator.js";

describe("evaluateProgress", () => {
  it("never satisfies on failed tools", () => {
    const r = evaluateProgress("exit_code: 0", "do anything", false);
    expect(r.objectiveSatisfied).toBe(false);
  });

  it("satisfies on success markers", () => {
    expect(evaluateProgress("exit_code: 0\nstdout: hi", "do anything", true).objectiveSatisfied).toBe(true);
    expect(evaluateProgress("operation success", "do anything", true).objectiveSatisfied).toBe(true);
  });

  it("satisfies count missions when a number appears", () => {
    const r = evaluateProgress("total 42", "count the files", true);
    expect(r.objectiveSatisfied).toBe(true);
    expect(r.evidence).toContain("42");
  });

  it("stays unsatisfied without evidence", () => {
    const r = evaluateProgress("nothing here", "do anything", true);
    expect(r.objectiveSatisfied).toBe(false);
  });
});

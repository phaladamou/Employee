import { describe, expect, it } from "vitest";

import { buildConfirmPrompt, cleanMissionText, createPlan } from "../../orchestration/mission-plan.js";

describe("cleanMissionText", () => {
  it("strips the inbox framing prefix", () => {
    expect(cleanMissionText("[Message from operator]: Do the thing")).toBe("Do the thing");
  });

  it("strips every message part", () => {
    expect(cleanMissionText("[Message from a]: One\n\n[Message from b]: Two")).toBe("One\n\nTwo");
  });

  it("leaves plain text untouched", () => {
    expect(cleanMissionText("Do the thing")).toBe("Do the thing");
  });
});

describe("createPlan", () => {
  it("uses clean text for generic tasks", () => {
    const plan = createPlan("g", "[Message from operator]: Peux-tu me montrer X ?");
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0].description).toBe("Peux-tu me montrer X ?");
  });
});

describe("buildConfirmPrompt", () => {
  it("forbids busywork and demands honest blockers", () => {
    const p = buildConfirmPrompt();
    expect(p).toContain("directly serves the mission");
    expect(p).toContain("do NOT do unrelated work");
  });
});

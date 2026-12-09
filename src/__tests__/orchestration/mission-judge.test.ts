import { describe, expect, it } from "vitest";

import { buildJudgePrompt, judgeMissionDone, parseJudgeVerdict } from "../../orchestration/mission-judge.js";

describe("parseJudgeVerdict", () => {
  it("accepts DONE verdicts", () => {
    expect(parseJudgeVerdict("DONE - all proven.")).toBe("done");
    expect(parseJudgeVerdict("  done: file listed.")).toBe("done");
  });

  it("accepts CONTINUE verdicts", () => {
    expect(parseJudgeVerdict("CONTINUE - README missing.")).toBe("continue");
    expect(parseJudgeVerdict("continue, need verification.")).toBe("continue");
  });

  it("defaults to CONTINUE when unparseable", () => {
    expect(parseJudgeVerdict("Looks good to me.")).toBe("continue");
    expect(parseJudgeVerdict("")).toBe("continue");
  });
});

describe("judgeMissionDone", () => {
  it("asks with goal, results and reply, then parses", async () => {
    let seen = "";
    const inference = {
      chat: async (messages: { content: string }[]) => {
        seen = messages.map((m) => m.content).join("\n");
        return { id: "j", model: "fake", message: { role: "assistant", content: "DONE - proven." }, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
      },
      setLowComputeMode: () => {},
      getDefaultModel: () => "fake",
    };
    const out = await judgeMissionDone(inference as never, "Create X", ["exec: ok"], "X created.");
    expect(out.verdict).toBe("done");
    expect(seen).toContain("Create X");
    expect(seen).toContain("exec: ok");
    expect(seen).toContain("X created.");
  });
});

describe("buildJudgePrompt", () => {
  it("handles empty results", () => {
    expect(buildJudgePrompt("Do Y", [], "Working on it.")).toContain("(no tool results)");
  });
});

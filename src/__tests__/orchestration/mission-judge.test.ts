import { describe, expect, it } from "vitest";

import { buildArtifactCheckCommand, buildJudgePrompt, extractArtifactPaths, judgeMissionDone, parseArtifactCheck, parseJudgeVerdict } from "../../orchestration/mission-judge.js";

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

describe("extractArtifactPaths", () => {
  it("finds absolute paths and strips trailing punctuation", () => {
    expect(extractArtifactPaths("Create /tmp/a.txt and /tmp/b/c, then list /tmp.")).toEqual([
      "/tmp/a.txt",
      "/tmp/b/c",
      "/tmp",
    ]);
  });

  it("ignores versions, ratios and URLs", () => {
    expect(extractArtifactPaths("Bump 0.2.11, ratio 1/2, see https://x.io/y for details.")).toEqual([]);
  });

  it("caps at 10 paths", () => {
    const mission = Array.from({ length: 15 }, (_, i) => `/tmp/f${i}`).join(" ");
    expect(extractArtifactPaths(mission)).toHaveLength(10);
  });
});

describe("buildArtifactCheckCommand", () => {
  it("checks existence and quotes paths", () => {
    const cmd = buildArtifactCheckCommand(["/tmp/a.txt"]);
    expect(cmd).toContain("'/tmp/a.txt'");
    expect(cmd).toContain('echo "OK /tmp/a.txt"');
    expect(cmd).toContain('echo "MISSING /tmp/a.txt"');
  });
});

describe("parseArtifactCheck", () => {
  it("collects missing and empty entries", () => {
    expect(parseArtifactCheck('OK /tmp/a\nMISSING /tmp/b\nEMPTY /tmp/c\n')).toEqual({
      missing: ["/tmp/b"],
      empty: ["/tmp/c"],
    });
  });
});

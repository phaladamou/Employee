import { describe, expect, it } from "vitest";

import { MAX_TOOL_RESULT_SIZE, buildContextMessages, truncateToolResult } from "../../agent/context.js";
import type { AgentTurn } from "../../types.js";

function turn(overrides: Partial<AgentTurn>): AgentTurn {
  return {
    id: "t",
    timestamp: new Date().toISOString(),
    state: "running",
    thinking: "",
    toolCalls: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    costCents: 0,
    ...overrides,
  };
}

describe("buildContextMessages history", () => {
  it("attaches pending images to the last user message", () => {
    const msgs = buildContextMessages("sys", [], { content: "see", source: "system", images: ["data:image/png;base64,AAA"] });
    const last = msgs[msgs.length - 1];
    expect(last.role).toBe("user");
    expect(last.images).toEqual(["data:image/png;base64,AAA"]);
  });

  it("replays operator messages as instructions", () => {
    const msgs = buildContextMessages(
      "sys",
      [turn({ input: "Who is Sigil Wen?", inputSource: "inbox", thinking: "Searching." })],
      { content: "more", source: "inbox" },
    );
    expect(msgs.some((m) => m.role === "user" && m.content === "Who is Sigil Wen?")).toBe(true);
  });

  it("never replays stale system directives", () => {
    const msgs = buildContextMessages(
      "sys",
      [
        turn({
          input: "reply with your final summary (no tool call) to finish",
          inputSource: "system",
          thinking: "Some thought.",
        }),
      ],
      { content: "go", source: "inbox" },
    );
    const joined = msgs.map((m) => m.content).join("\n");
    expect(joined).not.toContain("no tool call");
    // The thinking itself is still useful context.
    expect(joined).toContain("Some thought.");
  });

  it("caps history tool results at 4000 chars with an omission note", () => {
    expect(MAX_TOOL_RESULT_SIZE).toBe(4000);
    expect(truncateToolResult("x".repeat(100))).toBe("x".repeat(100));
    const cut = truncateToolResult("y".repeat(5000));
    expect(cut.length).toBeLessThan(5000);
    expect(cut).toContain("TRUNCATED");
    expect(cut).toContain("1000 characters omitted");
  });

  it("compresses old turns once history passes the budget", () => {
    const big = "z".repeat(30000);
    const turns = [
      turn({ input: "first", inputSource: "inbox", thinking: "old-" + big }),
      turn({ input: "second", inputSource: "inbox", thinking: "mid-" + big }),
      turn({ input: "third", inputSource: "inbox", thinking: "new work here" }),
    ];
    const msgs = buildContextMessages("sys", turns, { content: "go", source: "inbox" });
    const joined = msgs.map((m) => m.content).join("\n");
    expect(joined).toContain("turns compressed");
    expect(joined).toContain("new work here");
    expect(joined).not.toContain("old-" + big);
    expect(joined).toContain("mid-");
  });
});

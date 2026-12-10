import { describe, expect, it } from "vitest";

import { buildContextMessages } from "../../agent/context.js";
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
});

import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";

import { DEMO_MISSION, playDemoScript } from "../../tui/demo.js";
import { App, type TuiRunner } from "../../tui/App.js";
import type { AgentLoopEvent, AgentLoopEventHandler } from "../../agent/loop-events.js";

describe("demo showcase", () => {
  it("plays every color through the real event path", async () => {
    const events: AgentLoopEvent[] = [];
    await playDemoScript(
      (e) => events.push(e),
      async () => {},
    );
    const types = events.map((e) => e.type);
    expect(DEMO_MISSION).toContain("/tmp/demo");
    expect(types[0]).toBe("message-delta");
    const streamed = events
      .filter((e) => e.type === "message-delta")
      .map((e) => (e as { delta: string }).delta)
      .join("");
    expect(streamed).toContain("/tmp/demo");
    const obs = events.filter((e) => e.type === "observation") as Array<{ success: boolean }>;
    expect(obs.map((o) => o.success)).toEqual([true, false]);
    const todos = events.find((e) => e.type === "todos") as unknown as { items: Array<{ status: string }> };
    expect(todos.items.map((t) => t.status)).toEqual(["completed", "completed", "in_progress"]);
    const msgs = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
    expect(msgs.some((m) => m.includes("/tmp/demo/photo.png"))).toBe(true);
    expect(types).toContain("mission-completed");
    expect(types).toContain("verify");
    const sugg = events.find((e) => e.type === "suggestions") as unknown as { items: string[] };
    expect(sugg.items).toHaveLength(2);
  });

  it("autoMission plays the showcase inside the real App", async () => {
    const runner: TuiRunner = {
      submitMission: async (_m: string, onEvent: AgentLoopEventHandler) => {
        await playDemoScript(onEvent, async () => {});
      },
      cancelMission: () => {},
    };
    const { lastFrame, unmount } = render(
      React.createElement(App, { runner, agentName: "Employee", connectionLabel: "demo", autoMission: DEMO_MISSION }),
    );
    await new Promise((r) => setTimeout(r, 300));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/tmp/demo/photo.png");
    expect(frame).toContain("Mission completed");
    expect(frame).toContain("Plan final");
    expect(frame).toContain("Relance avec plus de détails");
    unmount();
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { PNG } from "pngjs";

import { App, planMarker, type TuiRunner } from "../../tui/App.js";
import { makeLine } from "../../tui/lines.js";
import type { AgentLoopEvent } from "../../agent/loop-events.js";

function makeRunner(): TuiRunner & { calls: Array<{ mission: string; onEvent: (e: AgentLoopEvent) => void }> } {
  const calls: Array<{ mission: string; onEvent: (e: AgentLoopEvent) => void }> = [];
  return {
    calls,
    submitMission: vi.fn(async (mission: string, onEvent: (e: AgentLoopEvent) => void) => {
      calls.push({ mission, onEvent });
    }),
    cancelMission: vi.fn(),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 30));

describe("TUI App", () => {
  it("greets on start with header and input", () => {
    const runner = makeRunner();
    const { lastFrame, unmount } = render(<App runner={runner} agentName="Employee" connectionLabel="test" />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Employee");
    expect(frame).toContain("Hi, I'm Employee");
    expect(frame).toContain("Type a mission");
    expect(frame).toContain("[+] Options");
    unmount();
  });

  it("submits a mission and renders streamed events", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Count files");
    await tick();
    stdin.write("\r");
    await tick();
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].mission).toBe("Count files");
    runner.calls[0].onEvent({ type: "thought", text: "I will count" });
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: { command: "ls" } });
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: true, output: "a\nb", durationMs: 5 });
    runner.calls[0].onEvent({ type: "mission-completed" });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Count files");
    // Every action is announced: the thought's first line always shows.
    expect(frame).toContain("I will count");
    expect(frame).toContain("exec");
    expect(frame).toContain("Mission completed");
    unmount();
  });

  it("hides step outputs by default, reveals them when verbose", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Go tab");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: { command: "ls" } });
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: true, output: "hidden line", durationMs: 5 });
    await tick();
    expect(lastFrame() ?? "").not.toContain("hidden line");
    stdin.write("\x16"); // Ctrl+V: verbose applies to new steps (history is append-only)
    await tick();
    runner.calls[0].onEvent({ type: "tool", name: "goto_tab", args: { query: "gmail" } });
    runner.calls[0].onEvent({
      type: "observation",
      tool: "goto_tab",
      success: true,
      output: "RESULT: now on tab: Gmail",
      durationMs: 41,
    });
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: { command: "bad" } });
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: false, output: "boom failed", durationMs: 3 });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("hidden line");
    expect(frame).toContain("now on tab: Gmail");
    expect(frame).toContain("boom failed");
    unmount();
  });

  it("keeps ctrl+v out of the input and still toggles verbose", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("ab");
    await tick();
    stdin.write("\x16"); // Ctrl+V
    await tick();
    await tick();
    expect(lastFrame() ?? "").toContain("\u276f ab");
    expect(lastFrame() ?? "").not.toContain("\u276f abv");
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "thought", text: "head\ntail" });
    await tick();
    expect(lastFrame() ?? "").toContain("tail");
    unmount();
  });

  it("keeps ctrl+o out of the input", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("ab");
    await tick();
    stdin.write("\x0f"); // Ctrl+O opens the menu
    await tick();
    await tick();
    stdin.write("\x0f"); // Ctrl+O closes it again
    await tick();
    await tick();
    expect(lastFrame() ?? "").toContain("\u276f ab");
    expect(lastFrame() ?? "").not.toContain("\u276f abo");
    unmount();
  });

  it("flushes streamed decision text to history on mission-start", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do Y");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "message-delta", delta: "On it, " });
    runner.calls[0].onEvent({ type: "message-delta", delta: "starting now." });
    runner.calls[0].onEvent({ type: "mission-start", mission: "Do Y", planTasks: [] });
    await tick();
    const frame = lastFrame() ?? "";
    // Displayed once, never disappears: the streamed intro joins history.
    expect(frame).toContain("On it, starting now.");
    expect(frame).toContain("Mission started");
    unmount();
  });

  it("shows thought first lines, full thoughts only when verbose", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do X");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "thought", text: "first line\nsecond line" });
    await tick();
    expect(lastFrame() ?? "").toContain("first line");
    expect(lastFrame() ?? "").not.toContain("second line");
    stdin.write("\x16"); // Ctrl+V: history stays append-only, past stays short
    await tick();
    expect(lastFrame() ?? "").not.toContain("second line");
    runner.calls[0].onEvent({ type: "thought", text: "full head\nfull tail" });
    await tick();
    expect(lastFrame() ?? "").toContain("full head");
    expect(lastFrame() ?? "").toContain("full tail");
    unmount();
  });

  it("streams deltas into a live bubble finalized by the message", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "message-delta", delta: "Hel" });
    runner.calls[0].onEvent({ type: "message-delta", delta: "lo" });
    await tick();
    expect(lastFrame() ?? "").toContain("Hello");
    expect(lastFrame() ?? "").toContain("▍");
    expect(lastFrame() ?? "").toMatch(/[◆◇]/);
    runner.calls[0].onEvent({ type: "message", text: "Hello" });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Employee: Hello");
    expect(frame).not.toContain("▍");
    expect(frame).toContain("◆ Employee: Hello");
    expect(frame).not.toContain("◇");
    unmount();
  });

  it("renders markdown instead of showing markers", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "message", text: "**Exécuter des tâches** et `code`" });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Exécuter des tâches");
    expect(frame).not.toContain("**");
    expect(frame).not.toContain("`");
    unmount();
  });

  it("navigates suggestions with arrows and sends on Enter", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "suggestions", items: ["First next", "Second next"] });
    await tick();
    await tick();
    expect(lastFrame() ?? "").toContain("[1] First next");
    stdin.write("\u001B[B"); // down arrow -> select second
    await tick();
    stdin.write("\r"); // Enter sends directly (input was empty)
    await tick();
    expect(lastFrame() ?? "").toContain("Second next");
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1].mission).toBe("Second next");
    unmount();
  });

  it("renders tables and code fences instead of raw markdown", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({
      type: "message",
      text: "Intro\n| A | B |\n|---|---|\n| 1 | 2 |\n```diff\n+ added\n- removed\n```\nDone",
    });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("A │ B");
    expect(frame).not.toContain("|---|---|");
    expect(frame).not.toContain("```");
    expect(frame).toContain("added");
    unmount();
  });

  it("keeps finished steps before later lines", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: {} });
    await tick();
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: true, output: "ok", durationMs: 1 });
    runner.calls[0].onEvent({ type: "message", text: "after-step-marker" });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame.indexOf("✓ exec")).toBeGreaterThan(-1);
    expect(frame.indexOf("✓ exec")).toBeLessThan(frame.indexOf("after-step-marker"));
    unmount();
  });

  it("renders agent answers and offers verbose in the menu", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("hi");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "message", text: "Hello to you" });
    await tick();
    expect(lastFrame() ?? "").toContain("Employee: Hello to you");
    stdin.write("\x0f"); // Ctrl+O
    await tick();
    expect(lastFrame() ?? "").toContain("Verbose thoughts: off");
    unmount();
  });

  it("collapses finished steps to one line and keeps failures visible", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do X");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: { command: "ls -la /tmp/some/long/path" } });
    await tick();
    expect(lastFrame() ?? "").toContain("⚙ exec");
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: true, output: "line1\nline2\nline3", durationMs: 12 });
    runner.calls[0].onEvent({ type: "tool", name: "write_file", args: {} });
    runner.calls[0].onEvent({ type: "observation", tool: "write_file", success: false, output: "disk full", durationMs: 3 });
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("◆ ✓ exec · 12ms");
    expect(frame).not.toContain("line1");
    expect(frame).toContain("◆ ✗ write_file");
    expect(frame).not.toContain("disk full");
    unmount();
  });

  it("shows suggestions and sends directly on 1/2/3", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do X");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "suggestions", items: ["First next", "Second next"] });
    await tick();
    // runner resolves immediately (fake) -> running false -> suggestions visible
    await tick();
    expect(lastFrame() ?? "").toContain("First next");
    stdin.write("2");
    await tick();
    expect(lastFrame() ?? "").toContain("Second next");
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1].mission).toBe("Second next");
    unmount();
  });

  it("shows at most two suggestions to keep the frame compact", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do X");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "suggestions", items: ["One", "Two", "Three"] });
    await tick();
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("One");
    expect(frame).toContain("Two");
    expect(frame).not.toContain("Three");
    expect(frame).toContain("or type 1-2");
    unmount();
  });

  it("leaves a blank line between finished steps", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Do X");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "tool", name: "exec", args: {} });
    runner.calls[0].onEvent({ type: "observation", tool: "exec", success: true, output: "ok", durationMs: 12 });
    runner.calls[0].onEvent({ type: "tool", name: "write_file", args: {} });
    runner.calls[0].onEvent({ type: "observation", tool: "write_file", success: true, output: "ok", durationMs: 3 });
    await tick();
    const frame = lastFrame() ?? "";
    const first = frame.indexOf("✓ exec · 12ms");
    const second = frame.indexOf("✓ write_file · 3ms");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(frame.slice(first, second)).toContain("\n\n");
    unmount();
  });

  it("opens the options menu on Ctrl+O and clears chat", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("\x0f"); // Ctrl+O
    await tick();
    expect(lastFrame() ?? "").toContain("Clear chat");
    stdin.write("\r"); // activate first item
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Hi, I'm Employee");
    expect(frame).not.toContain("Connection info\n");
    unmount();
  });

  it("renders message images as art without flashing the markdown", async () => {
    const runner = makeRunner();
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "employee-img-app-"));
    const file = path.join(dir, "tiny.png");
    const png = new PNG({ width: 4, height: 2 });
    for (let i = 0; i < png.data.length; i += 4) {
      png.data[i] = 255;
      png.data[i + 3] = 255;
    }
    fs.writeFileSync(file, PNG.sync.write(png));
    stdin.write("show me");
    await tick();
    stdin.write("\r");
    await tick();
    runner.calls[0].onEvent({ type: "message", text: `Here it is:\n![tiny](${file})` });
    let frame = "";
    for (let i = 0; i < 60 && !frame.includes("🖼"); i++) {
      await tick();
      frame = lastFrame() ?? "";
    }
    expect(frame).toContain("▀");
    expect(frame).toContain("🖼 tiny (4×2)");
    expect(frame).not.toContain("![tiny]");
    unmount();
  });

  it("queues missions typed while running and starts them in order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const runner: TuiRunner = {
      submitMission: vi.fn(async (mission: string) => {
        calls.push(mission);
        if (calls.length === 1) await gate;
      }),
      cancelMission: vi.fn(),
    };
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("First");
    await tick();
    stdin.write("\r");
    await tick();
    stdin.write("Second");
    await tick();
    stdin.write("\r");
    await tick();
    expect(lastFrame() ?? "").toContain("Queue (1)");
    expect(calls).toEqual(["First"]);
    release();
    await tick();
    await tick();
    await tick();
    expect(calls).toEqual(["First", "Second"]);
    unmount();
  });

  it("renders resumed history above new work", async () => {
    const runner = makeRunner();
    const { lastFrame, unmount } = render(
      <App
        runner={runner}
        agentName="Employee"
        connectionLabel="test"
        initialLines={[makeLine("user", "Old ask"), makeLine("agent", "Old answer")]}
      />,
    );
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Old ask");
    expect(frame).toContain("Old answer");
    unmount();
  });

  it("ctrl+C cancels the running mission instead of quitting", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const cancelMission = vi.fn();
    const runner: TuiRunner = {
      submitMission: vi.fn(async () => {
        await gate;
      }),
      cancelMission,
    };
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Long");
    await tick();
    stdin.write("\r");
    await tick();
    stdin.write("\x03");
    await tick();
    expect(cancelMission).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("Stopping…");
    release();
    unmount();
  });

  it("prints Stopping once no matter how often ctrl+C is mashed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const cancelMission = vi.fn();
    const runner: TuiRunner = {
      submitMission: vi.fn(async () => {
        await gate;
      }),
      cancelMission,
    };
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Long");
    await tick();
    stdin.write("\r");
    await tick();
    stdin.write("\x03");
    await tick();
    stdin.write("\x03");
    await tick();
    stdin.write("\x03");
    await tick();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Stopping…");
    expect(frame.match(/Stopping…/g)).toHaveLength(1);
    release();
    unmount();
  });

  it("shows thinking seconds until the first real response", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls: Array<{ mission: string; onEvent: (e: AgentLoopEvent) => void }> = [];
    const runner: TuiRunner = {
      submitMission: vi.fn(async (mission: string, onEvent: (e: AgentLoopEvent) => void) => {
        calls.push({ mission, onEvent });
        await gate;
      }),
      cancelMission: vi.fn(),
    };
    const { lastFrame, stdin, unmount } = render(
      <App runner={runner} agentName="Employee" connectionLabel="test" />,
    );
    stdin.write("Hey");
    await tick();
    stdin.write("\r");
    await tick();
    expect(lastFrame() ?? "").toContain("Thinking (");
    expect(lastFrame() ?? "").toMatch(/[\u25c6\u25c7]/);
    calls[0]?.onEvent({ type: "message-delta", delta: "half" });
    await tick();
    expect(lastFrame() ?? "").toContain("Thinking (");
    expect(lastFrame() ?? "").toMatch(/[\u25c6\u25c7]/);
    calls[0]?.onEvent({ type: "tool", name: "exec", args: {} });
    await tick();
    expect(lastFrame() ?? "").toContain("Thinking (");
    expect(lastFrame() ?? "").toMatch(/[◆◇]/);
    release();
    unmount();
  });
});

describe("planMarker", () => {
  it("pulses only the in-progress step", () => {
    expect(planMarker("completed", true)).toBe("✓ ");
    expect(planMarker("completed", false)).toBe("✓ ");
    expect(planMarker("in_progress", true)).toBe("▶ ");
    expect(planMarker("in_progress", false)).toBe("▷ ");
    expect(planMarker("pending", true)).toBe("○ ");
    expect(planMarker("pending", false)).toBe("○ ");
  });
});

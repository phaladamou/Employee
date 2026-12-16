import { describe, expect, it } from "vitest";

import { eventToLines, previewLines } from "../../tui/lines.js";

describe("eventToLines", () => {
  it("renders mission start with tasks", () => {
    const lines = eventToLines({ type: "mission-start", mission: "Do X", planTasks: ["a", "b"] });
    expect(lines.map((l) => l.text).join("\n")).toContain("2 tasks");
  });

  it("renders tool calls with args", () => {
    const lines = eventToLines({ type: "tool", name: "exec", args: { command: "ls" } });
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("tool");
    expect(lines[0].text).toContain("exec");
  });

  it("marks failed observations", () => {
    const lines = eventToLines({ type: "observation", tool: "exec", success: false, output: "boom", durationMs: 3 });
    expect(lines[0].kind).toBe("obs-fail");
    expect(lines[0].text).toContain("✗");
  });

  it("renders completion and errors", () => {
    expect(eventToLines({ type: "mission-completed" })[0].kind).toBe("success");
    expect(eventToLines({ type: "error", message: "x" })[0].kind).toBe("error");
  });

  it("renders interruption as neutral info, never success", () => {
    const lines = eventToLines({ type: "mission-interrupted" });
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("info");
    expect(lines[0].text).toBe("Mission interrupted.");
  });

  it("renders agent messages", () => {
    const lines = eventToLines({ type: "message", text: "Hello there" });
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("agent");
    expect(lines[0].text).toBe("Hello there");
  });

  it("emits no lines for state and suggestions", () => {
    expect(eventToLines({ type: "state", state: "running" })).toEqual([]);
    expect(eventToLines({ type: "suggestions", items: ["a"] })).toEqual([]);
  });
});

describe("previewLines", () => {
  it("keeps the first lines and slices long ones", () => {
    expect(previewLines("a\n\nb\nc", 2)).toEqual({ lines: ["a", "b"], truncated: true });
    expect(previewLines("short", 2)).toEqual({ lines: ["short"], truncated: false });
    expect(previewLines("", 2)).toEqual({ lines: [], truncated: false });
    const long = "x".repeat(200);
    const one = previewLines(long, 2);
    expect(one.lines[0].length).toBeLessThan(200);
    expect(one.lines[0].endsWith("…")).toBe(true);
    expect(one.truncated).toBe(false);
  });
});

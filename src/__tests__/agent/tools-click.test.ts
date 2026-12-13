import { describe, expect, it } from "vitest";

import {
  buildClickCommand,
  createBuiltinTools,
  executeTool,
  parseClickArgs,
} from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function decodePowershell(cmd: string): string {
  const b64 = cmd.split(" ").pop() as string;
  return Buffer.from(b64, "base64").toString("utf16le");
}

describe("click args", () => {
  it("accepts numbers and numeric strings, floors floats, defaults to left", () => {
    expect(parseClickArgs({ x: 100, y: 200 })).toEqual({ x: 100, y: 200, button: "left" });
    expect(parseClickArgs({ x: "10", y: "20", button: "RIGHT" })).toEqual({ x: 10, y: 20, button: "right" });
    expect(parseClickArgs({ x: 100.9, y: 200.1, button: "middle" })).toEqual({ x: 100, y: 200, button: "middle" });
  });

  it("rejects missing, null, NaN, and negative coordinates", () => {
    for (const args of [
      {},
      { x: null, y: 1 },
      { x: 1 },
      { x: "abc", y: 1 },
      { x: -5, y: 1 },
      { x: 1, y: -1 },
    ]) {
      expect(() => parseClickArgs(args)).toThrow(/screenshot pixels/);
    }
  });

  it("rejects unknown buttons", () => {
    expect(() => parseClickArgs({ x: 1, y: 2, button: "double" })).toThrow(/Use left, right, or middle/);
  });
});

describe("click command per platform", () => {
  it("builds DPI-aware PowerShell on Windows", () => {
    const cmd = buildClickCommand(100, 200, "left", "win32");
    expect(cmd.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand ")).toBe(true);
    const script = decodePowershell(cmd);
    expect(script).toContain("SetProcessDpiAwareness(2)");
    expect(script).toContain("SetCursorPos(100, 200)");
    expect(script).toContain("mouse_event(2, 0, 0, 0");
    expect(script).toContain("mouse_event(4, 0, 0, 0");
  });

  it("maps right and middle buttons on Windows", () => {
    expect(decodePowershell(buildClickCommand(1, 2, "right", "win32"))).toContain("mouse_event(8, 0, 0, 0");
    expect(decodePowershell(buildClickCommand(1, 2, "right", "win32"))).toContain("mouse_event(16, 0, 0, 0");
    expect(decodePowershell(buildClickCommand(1, 2, "middle", "win32"))).toContain("mouse_event(32, 0, 0, 0");
    expect(decodePowershell(buildClickCommand(1, 2, "middle", "win32"))).toContain("mouse_event(64, 0, 0, 0");
  });

  it("builds osascript on macOS, left button only", () => {
    expect(buildClickCommand(100, 200, "left", "darwin")).toBe(
      `osascript -e 'tell application "System Events" to click at {100, 200}'`,
    );
    expect(() => buildClickCommand(1, 2, "right", "darwin")).toThrow(/not supported on macOS/);
  });

  it("builds xdotool on Linux", () => {
    expect(buildClickCommand(100, 200, "left", "linux")).toBe("xdotool mousemove 100 200 click 1");
    expect(buildClickCommand(100, 200, "middle", "linux")).toBe("xdotool mousemove 100 200 click 2");
    expect(buildClickCommand(100, 200, "right", "linux")).toBe("xdotool mousemove 100 200 click 3");
  });
});

describe("click tool wiring", () => {
  it("clicks through exec and asks for screenshot verification", async () => {
    const tools = createBuiltinTools("test");
    const seen: string[] = [];
    const local = {
      exec: async (cmd: string) => {
        seen.push(cmd);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("click", { x: 100, y: 200 }, tools, toolCtx(local));
    expect(res.error || "").toBe("");
    expect(res.result).toContain("Clicked (100, 200) with the left button");
    expect(res.result).toContain("fresh screenshot");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("xdotool mousemove 100 200 click 1");
  });

  it("never runs exec when args are invalid", async () => {
    const tools = createBuiltinTools("test");
    let ran = false;
    const local = {
      exec: async () => {
        ran = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("click", { x: -1, y: 2 }, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(ran).toBe(false);
  });

  it("guides xdotool install when the click fails on Linux", async () => {
    const tools = createBuiltinTools("test");
    const local = {
      exec: async () => ({ stdout: "", stderr: "xdotool: command not found", exitCode: 127 }),
    };
    const res = await executeTool("click", { x: 5, y: 5 }, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(res.result).toContain("apt install xdotool");
  });
});

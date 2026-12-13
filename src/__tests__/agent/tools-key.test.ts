import { describe, expect, it } from "vitest";

import {
  buildKeyCommand,
  createBuiltinTools,
  executeTool,
  parseKeySpec,
} from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function decodePowershell(cmd: string): string {
  const b64 = cmd.split(" ").pop() as string;
  return Buffer.from(b64, "base64").toString("utf16le");
}

describe("key spec parsing", () => {
  it("accepts single keys, case-insensitive", () => {
    expect(parseKeySpec("enter")).toEqual({ spec: "enter", modifiers: [], base: "enter" });
    expect(parseKeySpec("Escape")).toEqual({ spec: "escape", modifiers: [], base: "escape" });
    expect(parseKeySpec("a")).toEqual({ spec: "a", modifiers: [], base: "a" });
    expect(parseKeySpec("F5")).toEqual({ spec: "f5", modifiers: [], base: "f5" });
  });

  it("accepts modifier combos", () => {
    expect(parseKeySpec("ctrl+l")).toEqual({ spec: "ctrl+l", modifiers: ["ctrl"], base: "l" });
    expect(parseKeySpec("ALT+F4")).toEqual({ spec: "alt+f4", modifiers: ["alt"], base: "f4" });
    expect(parseKeySpec("ctrl+shift+t")).toEqual({
      spec: "ctrl+shift+t",
      modifiers: ["ctrl", "shift"],
      base: "t",
    });
  });

  it("rejects garbage with guidance", () => {
    for (const bad of ["", "ctrl+", "ctrl+ctrl+a", "win+l", "ctrl+!", "return", "del", "up-arrow", 42, null]) {
      expect(() => parseKeySpec(bad as never)).toThrow(/modifiers/);
    }
  });
});

describe("key command per platform", () => {
  it("builds SendKeys on Windows", () => {
    const plain = decodePowershell(buildKeyCommand(parseKeySpec("enter"), "win32"));
    expect(plain).toContain("SendKeys]::SendWait('{ENTER}')");
    expect(decodePowershell(buildKeyCommand(parseKeySpec("ctrl+l"), "win32"))).toContain("SendWait('^l')");
    expect(decodePowershell(buildKeyCommand(parseKeySpec("alt+f4"), "win32"))).toContain("SendWait('%{F4}')");
    expect(decodePowershell(buildKeyCommand(parseKeySpec("ctrl+shift+t"), "win32"))).toContain("SendWait('^+t')");
    expect(decodePowershell(buildKeyCommand(parseKeySpec("ctrl+tab"), "win32"))).toContain("SendWait('^{TAB}')");
  });

  it("builds osascript on macOS", () => {
    expect(buildKeyCommand(parseKeySpec("enter"), "darwin")).toBe(
      `osascript -e 'tell application "System Events" to key code 36'`,
    );
    expect(buildKeyCommand(parseKeySpec("ctrl+l"), "darwin")).toBe(
      `osascript -e 'tell application "System Events" to keystroke "l" using {control down}'`,
    );
    expect(buildKeyCommand(parseKeySpec("ctrl+shift+t"), "darwin")).toContain("using {control down, shift down}");
  });

  it("builds xdotool on Linux", () => {
    expect(buildKeyCommand(parseKeySpec("enter"), "linux")).toBe("xdotool key Return");
    expect(buildKeyCommand(parseKeySpec("ctrl+l"), "linux")).toBe("xdotool key ctrl+l");
    expect(buildKeyCommand(parseKeySpec("alt+f4"), "linux")).toBe("xdotool key alt+F4");
    expect(buildKeyCommand(parseKeySpec("pageup"), "linux")).toBe("xdotool key Page_Up");
  });
});

describe("key tool wiring", () => {
  it("presses through exec without demanding a screenshot", async () => {
    const tools = createBuiltinTools("test");
    const seen: string[] = [];
    const local = {
      exec: async (cmd: string) => {
        seen.push(cmd);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("key", { key: "ctrl+l" }, tools, toolCtx(local));
    expect(res.error || "").toBe("");
    expect(res.result).toBe("Pressed ctrl+l in the focused window.");
    expect(seen).toEqual(["xdotool key ctrl+l"]);
  });

  it("never runs exec on invalid specs", async () => {
    const tools = createBuiltinTools("test");
    let ran = false;
    const local = {
      exec: async () => {
        ran = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("key", { key: "win+l" }, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(ran).toBe(false);
  });

  it("guides xdotool install when the press fails on Linux", async () => {
    const tools = createBuiltinTools("test");
    const local = {
      exec: async () => ({ stdout: "", stderr: "xdotool: command not found", exitCode: 127 }),
    };
    const res = await executeTool("key", { key: "enter" }, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(res.result).toContain("apt install xdotool");
  });
});

import { describe, expect, it } from "vitest";

import {
  buildInspectCommand,
  createBuiltinTools,
  executeTool,
  formatInspectResult,
} from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function decodePowershell(cmd: string): string {
  const b64 = cmd.split(" ").pop() as string;
  return Buffer.from(b64, "base64").toString("utf16le");
}

describe("inspect command", () => {
  it("walks Windows UI Automation with taskbar first", () => {
    const cmd = buildInspectCommand("win32");
    expect(cmd.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand ")).toBe(true);
    const script = decodePowershell(cmd);
    expect(script).toContain("UIAutomationClient");
    expect(script).toContain("Shell_TrayWnd");
    expect(script).toContain("BoundingRectangle");
    expect(script).toContain("FindAll");
    expect(script).toContain("ControlType.Document");
    expect(script).toContain("1500");
    expect(script).toContain("$r.X + $r.Width / 2");
  });

  it("refuses honestly off Windows", () => {
    expect(() => buildInspectCommand("darwin")).toThrow(/not supported on macOS/);
    expect(() => buildInspectCommand("linux")).toThrow(/not supported on Linux/);
  });
});

describe("inspect result formatting", () => {
  it("wraps element lines with exact-center guidance", () => {
    const out = formatInspectResult(
      "Google Chrome | Button | 121,888 | 32x32\nMozilla Firefox | Button | 160,888 | 32x32\n",
    );
    expect(out).toContain("click its center NOW");
    expect(out).toContain("Screenshot only if the target is NOT listed");
    expect(out).toContain("Google Chrome | Button | 121,888");
    expect(out).toContain("2 shown");
  });

  it("guides to the grid when nothing is listed", () => {
    expect(formatInspectResult("")).toContain("No named on-screen elements");
    expect(formatInspectResult("   \n ")).toContain("screenshot");
  });

  it("caps huge listings", () => {
    const out = formatInspectResult(("w | Button | 1,1 | 2x2\n").repeat(500));
    expect(out.length).toBeLessThan(9000);
  });
});

describe("inspect tool wiring", () => {
  it("fails honest on non-Windows without running exec", async () => {
    const tools = createBuiltinTools("test");
    let ran = false;
    const local = {
      exec: async () => {
        ran = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("inspect", {}, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(res.result).toContain("not supported");
    expect(ran).toBe(false);
  });
});

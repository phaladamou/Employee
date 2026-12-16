import { describe, expect, it } from "vitest";

import {
  buildGotoTabCommand,
  createBuiltinTools,
  executeTool,
} from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function decodePowershell(cmd: string): string {
  const b64 = cmd.split(" ").pop() as string;
  return Buffer.from(b64, "base64").toString("utf16le");
}

describe("goto_tab command", () => {
  it("jumps straight via tab search on Windows", () => {
    const plain = decodePowershell(buildGotoTabCommand("gmail", "win32"));
    expect(plain).toContain("$q = 'gmail'");
    expect(plain).toContain("$typed = 'gmail'");
    expect(plain).toContain("MainWindowTitle");
    expect(plain).toContain("GetForegroundWindow");
    expect(plain).toContain("function Fg-Title");
    expect(plain).toContain("already on tab in the foreground window");
    expect(plain).toContain("AppActivate");
    expect(plain).toContain("Send('^+a')");
    expect(plain).toContain("Send($typed)");
    expect(plain).toContain("Send('{ENTER}')");
    expect(plain).toContain("now on tab");
    expect(plain).toContain("no further check needed");
    expect(plain).toContain("chrome not running");
    expect(plain).toContain("Windows refused");
    expect(plain).toContain("Windows: ");
    expect(plain).not.toContain("SendWait");
    expect(plain).not.toContain("^{TAB}");
  });

  it("escapes quotes and SendKeys specials in the query", () => {
    expect(decodePowershell(buildGotoTabCommand("l'onglet", "win32"))).toContain("$q = 'l''onglet'");
    expect(decodePowershell(buildGotoTabCommand("c++", "win32"))).toContain("$typed = 'c{+}{+}'");
  });

  it("refuses non-Windows with guidance", () => {
    expect(() => buildGotoTabCommand("gmail", "linux")).toThrow(/Windows/);
    expect(() => buildGotoTabCommand("gmail", "darwin")).toThrow(/ctrl\+tab/);
  });
});

describe("goto_tab tool wiring", () => {
  it("returns the tab result through exec", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const tools = createBuiltinTools("test");
      const seen: string[] = [];
      const local = {
        exec: async (cmd: string) => {
          seen.push(cmd);
          return { stdout: "RESULT: now on tab: Gmail", stderr: "", exitCode: 0 };
        },
      };
      const res = await executeTool("goto_tab", { query: "gmail" }, tools, toolCtx(local));
      expect(res.error || "").toBe("");
      expect(res.result).toContain("now on tab: Gmail");
      expect(seen.length).toBe(1);
      expect(seen[0]).toContain("-EncodedCommand");
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("needs a query and reports failures honestly", async () => {
    const tools = createBuiltinTools("test");
    let ran = false;
    const local = {
      exec: async () => {
        ran = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool("goto_tab", { query: "  " }, tools, toolCtx(local));
    expect(res.result).toContain("ERROR");
    expect(ran).toBe(false);
  });
});

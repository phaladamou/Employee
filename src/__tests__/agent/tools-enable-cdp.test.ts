import { describe, expect, it } from "vitest";

import {
  buildEnableCdpCommand,
  createBuiltinTools,
  executeTool,
} from "../../agent/tools.js";
import { closedPort, mockCdp, withCdpEnv } from "./cdp-mock.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

function decodePowershell(cmd: string): string {
  const b64 = cmd.split(" ").pop() as string;
  return Buffer.from(b64, "base64").toString("utf16le");
}

describe("enable_cdp command", () => {
  it("closes, relaunches with the flag and persists shortcuts", () => {
    const plain = decodePowershell(buildEnableCdpCommand("win32"));
    expect(plain).toContain("HKLM:\\SOFTWARE");
    expect(plain).toContain("chrome.exe not found");
    expect(plain).toContain("Stop-Process -Force");
    expect(plain).toContain("--remote-debugging-port=9222 --restore-last-session");
    expect(plain).toContain("WScript.Shell");
    expect(plain).toContain("shortcuts updated");
    expect(plain).not.toContain("SendKeys");
  });

  it("is Windows-only", () => {
    expect(() => buildEnableCdpCommand("linux")).toThrow(/Windows/);
  });
});

describe("enable_cdp wiring", () => {
  it("touches nothing when CDP is already on", async () => {
    const cdp = await mockCdp([{ id: "G", title: "Gmail", url: "https://mail.google.com/", type: "page" }]);
    try {
      await withCdpEnv(cdp.port, async () => {
        const tools = createBuiltinTools("test");
        let ran = false;
        const local = {
          exec: async () => {
            ran = true;
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        };
        const res = await executeTool("enable_cdp", {}, tools, toolCtx(local));
        expect(res.result).toContain("already on");
        expect(ran).toBe(false);
      });
    } finally {
      await cdp.close();
    }
  });

  it("relaunches and verifies through the mock endpoint", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const port = await closedPort();
    let mock: { close: () => Promise<void> } | null = null;
    try {
      await withCdpEnv(port, async () => {
        const tools = createBuiltinTools("test");
        const local = {
          exec: async () => {
            // Simulate the relaunch: CDP appears on the env port mid-call.
            mock = await mockCdp([{ id: "G", title: "Gmail", url: "https://mail.google.com/", type: "page" }], { port });
            return { stdout: "RESULT: Chrome relaunched with CDP on 9222 (3 shortcuts updated).", stderr: "", exitCode: 0 };
          },
        };
        const res = await executeTool("enable_cdp", {}, tools, toolCtx(local));
        expect(res.result).toContain("relaunched");
        expect(res.result).toContain("Open tabs: Gmail");
      });
    } finally {
      if (mock) await mock.close();
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("reports relaunch failures honestly", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      await withCdpEnv(await closedPort(), async () => {
        const tools = createBuiltinTools("test");
        const local = {
          exec: async () => ({ stdout: "", stderr: "boom", exitCode: 1 }),
        };
        const res = await executeTool("enable_cdp", {}, tools, toolCtx(local));
        expect(res.result).toContain("ERROR");
        expect(res.result).toContain("boom");
      });
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("stops honestly on non-Windows without CDP", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      await withCdpEnv(await closedPort(), async () => {
        const tools = createBuiltinTools("test");
        let ran = false;
        const local = {
          exec: async () => {
            ran = true;
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        };
        const res = await executeTool("enable_cdp", {}, tools, toolCtx(local));
        expect(res.result).toContain("--remote-debugging-port");
        expect(ran).toBe(false);
      });
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });
});

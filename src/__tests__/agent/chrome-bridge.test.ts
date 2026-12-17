import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  chromeAsk,
  ChromeNotConnectedError,
  chromeExtensionDir,
  formatChromeReply,
  stopChromeBridge,
} from "../../chrome/bridge.js";
import { createBuiltinTools, executeTool } from "../../agent/tools.js";
import {
  fakeChromeState,
  freePort,
  resetFakeChrome,
  setFakeTabs,
  startFakeChrome,
  stopFakeChrome,
} from "./chrome-fake.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

const GMAIL = { id: 2, title: "Inbox - Gmail", url: "https://mail.google.com/", active: false, windowId: 1 };
const NEWS = { id: 1, title: "News", url: "https://news.example/", active: true, windowId: 1 };

let port = 0;

describe("chrome bridge", () => {
  beforeAll(async () => {
    port = await freePort();
    process.env.EMPLOYEE_CHROME_BRIDGE_PORT = String(port);
  });

  afterAll(async () => {
    await stopFakeChrome();
    await stopChromeBridge();
  });

  it("refuses plainly when the extension is not connected", async () => {
    await expect(chromeAsk({ action: "list_tabs" }, { connectWaitMs: 300 })).rejects.toBeInstanceOf(
      ChromeNotConnectedError,
    );
  });

  it("lists, activates and opens through the extension", async () => {
    await startFakeChrome(port, [NEWS, GMAIL]);
    const listed = await chromeAsk({ action: "list_tabs" });
    expect(listed.ok).toBe(true);
    expect(listed.tabs).toHaveLength(2);
    expect(formatChromeReply({ action: "list_tabs" }, listed)).toContain("Inbox - Gmail");

    const activated = await chromeAsk({ action: "activate", query: "gmail" });
    expect(activated.ok).toBe(true);
    expect(fakeChromeState.activated).toEqual([2]);
    expect(formatChromeReply({ action: "activate", query: "gmail" }, activated)).toContain(
      "now on tab: Inbox - Gmail",
    );

    resetFakeChrome();
    const missing = await chromeAsk({ action: "activate", query: "bank" });
    expect(missing.ok).toBe(false);
    expect(formatChromeReply({ action: "activate", query: "bank" }, missing)).toContain("tab not found");

    const opened = await chromeAsk({ action: "open", url: "https://bank.example/" });
    expect(opened.ok).toBe(true);
    expect(fakeChromeState.opened).toEqual(["https://bank.example/"]);

    // Ambiguity: a chat page ABOUT Gmail must not win over real Gmail.
    const CHAT = { id: 3, title: "Agent Chrome Gmail réussi - DeepSeek", url: "https://chat.deepseek.com/a/chat/1", active: false, windowId: 1 };
    setFakeTabs([CHAT, GMAIL]);
    resetFakeChrome();
    const ambiguous = await chromeAsk({ action: "activate", query: "gmail" });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error).toBe("multiple_matches");
    expect(formatChromeReply({ action: "activate", query: "gmail" }, ambiguous)).toContain("several tabs match");
    expect(fakeChromeState.activated).toEqual([]);
    const picked = await chromeAsk({ action: "activate", query: "mail.google.com" });
    expect(picked.ok).toBe(true);
    expect(fakeChromeState.activated).toEqual([2]);
    setFakeTabs([NEWS, GMAIL]);
    fakeChromeState.opened = ["https://bank.example/"];

    const reused = await chromeAsk({ action: "open", url: "https://mail.google.com/", query: "gmail" });
    expect(reused.ok).toBe(true);
    expect(fakeChromeState.opened).toEqual(["https://bank.example/"]);
  });

  it("points at the extension folder to install", () => {
    expect(chromeExtensionDir()).toContain("extension");
  });
});

describe("chrome_ask tool wiring", () => {
  it("talks instead of piloting: no exec is ever run", async () => {
    await startFakeChrome(port, [NEWS, GMAIL]);
    const tools = createBuiltinTools("test");
    let execRan = false;
    const local = {
      exec: async () => {
        execRan = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const res = await executeTool(
      "chrome_ask",
      { action: "activate", query: "gmail" },
      tools,
      toolCtx(local),
    );
    expect(res.error || "").toBe("");
    expect(res.result).toContain("now on tab: Inbox - Gmail");
    expect(execRan).toBe(false);
  });

  it("validates its arguments", async () => {
    const tools = createBuiltinTools("test");
    const local = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
    const noQuery = await executeTool("chrome_ask", { action: "activate" }, tools, toolCtx(local));
    expect(noQuery.result).toContain("ERROR");
    const noUrl = await executeTool("chrome_ask", { action: "open" }, tools, toolCtx(local));
    expect(noUrl.result).toContain("ERROR");
    const bad = await executeTool("chrome_ask", { action: "pilot" }, tools, toolCtx(local));
    expect(bad.result).toContain("ERROR");
  });
});

describe("chrome_ask not-connected fact", () => {
  it("reports the fact and the folder, with no hard-coded script", async () => {
    await stopFakeChrome();
    await stopChromeBridge();
    const tools = createBuiltinTools("test");
    const local = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
    const res = await executeTool("chrome_ask", { action: "list_tabs" }, tools, toolCtx(local));
    expect(res.result).toContain("not connected");
    expect(res.result).toContain(chromeExtensionDir());
    expect(res.result).not.toContain("Load unpacked");
    expect(res.result).not.toContain("1. Open");
  }, 30_000);
});

describe("removed piloting tools", () => {
  it("goto_tab and enable_cdp no longer exist", () => {
    const names = createBuiltinTools("test").map((t) => t.name);
    expect(names).toContain("chrome_ask");
    expect(names).not.toContain("goto_tab");
    expect(names).not.toContain("enable_cdp");
  });
});

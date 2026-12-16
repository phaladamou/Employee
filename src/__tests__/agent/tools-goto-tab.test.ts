import http from "node:http";
import { describe, expect, it } from "vitest";

import {
  buildChromeFrontCommand,
  buildGotoTabCommand,
  createBuiltinTools,
  executeTool,
  tryCdpGotoTab,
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
    expect(plain).toContain("open the page instead of searching again");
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

function mockCdp(
  tabs: Array<{ id: string; title: string; url: string; type: string }>,
  opts?: { activateStatus?: number },
): Promise<{ port: number; activated: string[]; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const activated: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/json/list" && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(tabs));
      } else if (req.url?.startsWith("/json/activate/") && req.method === "PUT") {
        activated.push(req.url.split("/").pop() as string);
        res.statusCode = opts?.activateStatus ?? 200;
        res.end("Target activated");
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, activated, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

describe("cdp tab targeting", () => {
  it("activates the exact tab by title", async () => {
    const cdp = await mockCdp([
      { id: "AAA", title: "Google Agenda", url: "https://calendar.google.com/", type: "page" },
      { id: "BBB", title: "Inbox - me@gmail.com - Gmail", url: "https://mail.google.com/", type: "page" },
    ]);
    try {
      const out = await tryCdpGotoTab("gmail", { port: cdp.port });
      expect(out).toContain("now on tab: Inbox - me@gmail.com - Gmail");
      expect(cdp.activated).toEqual(["BBB"]);
    } finally {
      await cdp.close();
    }
  });

  it("matches by URL and skips non-pages", async () => {
    const cdp = await mockCdp([
      { id: "W", title: "", url: "https://x/", type: "worker" },
      { id: "G", title: "Boite mail", url: "https://mail.google.com/mail", type: "page" },
    ]);
    try {
      const out = await tryCdpGotoTab("mail.google", { port: cdp.port });
      expect(out).toContain("now on tab: Boite mail");
      expect(cdp.activated).toEqual(["G"]);
    } finally {
      await cdp.close();
    }
  });

  it("reports misses with the open tab list", async () => {
    const cdp = await mockCdp([{ id: "A", title: "News", url: "https://news.example/", type: "page" }]);
    try {
      const out = await tryCdpGotoTab("gmail", { port: cdp.port });
      expect(out).toContain("tab not found via CDP");
      expect(out).toContain("News");
      expect(out).toContain("open the page instead of searching again");
      expect(cdp.activated).toEqual([]);
    } finally {
      await cdp.close();
    }
  });

  it("returns null when CDP is unreachable and reports failed activates", async () => {
    expect(await tryCdpGotoTab("gmail", { port: await closedPort() })).toBeNull();
    const cdp = await mockCdp([{ id: "A", title: "Gmail", url: "https://mail.google.com/", type: "page" }], {
      activateStatus: 500,
    });
    try {
      expect(await tryCdpGotoTab("gmail", { port: cdp.port })).toContain("activate failed");
    } finally {
      await cdp.close();
    }
  });
});

describe("chrome front check", () => {
  it("observes and foregrounds without any keystrokes", () => {
    const plain = decodePowershell(buildChromeFrontCommand("win32"));
    expect(plain).toContain("already in front");
    expect(plain).toContain("AppActivate");
    expect(plain).toContain("GetForegroundWindow");
    expect(plain).toContain("chrome not running");
    expect(plain).not.toContain("SendKeys");
    expect(plain).not.toContain("Send(");
  });

  it("is Windows-only", () => {
    expect(() => buildChromeFrontCommand("linux")).toThrow(/Windows/);
  });
});

describe("goto_tab CDP wiring", () => {
  it("takes the CDP path without exec on non-Windows", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const oldEnv = process.env.EMPLOYEE_CDP_PORT;
    const cdp = await mockCdp([{ id: "G", title: "Gmail", url: "https://mail.google.com/", type: "page" }]);
    try {
      process.env.EMPLOYEE_CDP_PORT = String(cdp.port);
      const tools = createBuiltinTools("test");
      let ran = false;
      const local = {
        exec: async () => {
          ran = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
      const res = await executeTool("goto_tab", { query: "gmail" }, tools, toolCtx(local));
      expect(res.result).toContain("now on tab: Gmail");
      expect(ran).toBe(false);
    } finally {
      await cdp.close();
      if (oldEnv === undefined) delete process.env.EMPLOYEE_CDP_PORT;
      else process.env.EMPLOYEE_CDP_PORT = oldEnv;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("stops honestly on non-Windows without CDP", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const oldEnv = process.env.EMPLOYEE_CDP_PORT;
    try {
      process.env.EMPLOYEE_CDP_PORT = String(await closedPort());
      const tools = createBuiltinTools("test");
      let ran = false;
      const local = {
        exec: async () => {
          ran = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
      const res = await executeTool("goto_tab", { query: "gmail" }, tools, toolCtx(local));
      expect(res.result).toContain("--remote-debugging-port");
      expect(ran).toBe(false);
    } finally {
      if (oldEnv === undefined) delete process.env.EMPLOYEE_CDP_PORT;
      else process.env.EMPLOYEE_CDP_PORT = oldEnv;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("combines CDP activation with the window state on Windows", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const oldEnv = process.env.EMPLOYEE_CDP_PORT;
    const cdp = await mockCdp([{ id: "G", title: "Gmail", url: "https://mail.google.com/", type: "page" }]);
    try {
      process.env.EMPLOYEE_CDP_PORT = String(cdp.port);
      const tools = createBuiltinTools("test");
      const local = {
        exec: async () => ({ stdout: "RESULT: chrome already in front: x", stderr: "", exitCode: 0 }),
      };
      const res = await executeTool("goto_tab", { query: "gmail" }, tools, toolCtx(local));
      expect(res.result).toContain("now on tab: Gmail");
      expect(res.result).toContain("Window:");
    } finally {
      await cdp.close();
      if (oldEnv === undefined) delete process.env.EMPLOYEE_CDP_PORT;
      else process.env.EMPLOYEE_CDP_PORT = oldEnv;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });
});

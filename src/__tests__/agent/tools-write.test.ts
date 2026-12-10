import path from "node:path";
import { describe, expect, it } from "vitest";

import { confinePathToSandbox, createBuiltinTools, executeTool } from "../../agent/tools.js";

const toolCtx = (local: Record<string, unknown>) =>
  ({ identity: { sandboxId: "test" }, local }) as never;

describe("write_file confinement", () => {
  it("allows absolute paths under the launch directory", () => {
    const p = path.join(process.cwd(), "vitest-write-probe.txt");
    expect(confinePathToSandbox(p)).toBe(path.resolve(p));
  });

  it("allows absolute paths under the sandbox home", () => {
    const home = process.env.USERPROFILE || process.env.HOME || "/root";
    const got = confinePathToSandbox(path.join(home, "probe.txt"));
    expect(got).toBe(path.resolve(home, "probe.txt"));
  });

  it("resolves relative paths under the sandbox home", () => {
    const home = process.env.USERPROFILE || process.env.HOME || "/root";
    expect(confinePathToSandbox("probe.txt")).toBe(path.join(home, "probe.txt"));
  });

  it("rejects paths outside every writable root with a heredoc hint", () => {
    const outside = path.join(path.parse(process.cwd()).root, "nope-employee-test-probe", "x.txt");
    const res = confinePathToSandbox(outside);
    expect(typeof res).toBe("object");
    const err = (res as { error: string }).error;
    expect(err).toContain("Blocked");
    expect(err).toContain("heredoc");
  });

  it("fails the tool call (not a fake success) when blocked", async () => {
    const tools = createBuiltinTools("test");
    const outside = path.join(path.parse(process.cwd()).root, "nope-employee-test-probe", "x.txt");
    const res = await executeTool("write_file", { path: outside, content: "x" }, tools, toolCtx({}));
    expect(res.error || "").toContain("Blocked");
    expect(res.result).toBe("");
  });

  it("writes through the local client when allowed", async () => {
    const tools = createBuiltinTools("test");
    const written: Array<[string, string]> = [];
    const local = {
      writeFile: async (p: string, c: string) => {
        written.push([p, c]);
      },
    };
    const target = path.join(process.cwd(), "vitest-write-probe.txt");
    const res = await executeTool(
      "write_file",
      { path: target, content: "hello" },
      tools,
      toolCtx(local),
    );
    expect(res.error || "").toBe("");
    expect(res.result).toContain("File written");
    expect(written).toHaveLength(1);
    expect(written[0][0]).toBe(path.resolve(target));
  });

  it("advertises writable roots and the heredoc rule up front", () => {
    const tools = createBuiltinTools("test");
    const desc = tools.find((t) => t.name === "write_file")?.description || "";
    const home = path.resolve(process.env.USERPROFILE || process.env.HOME || "/root");
    expect(desc).toContain("Writable roots:");
    expect(desc).toContain(home);
    expect(desc).toContain("BLOCKED");
    expect(desc).toContain("exec heredoc");
  });
});

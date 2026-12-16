import { describe, expect, it } from "vitest";

import { detectEnvironment, formatEnvironmentProfile } from "../../agent/environment-profile.js";

describe("environment profile capabilities", () => {
  it("advertises web search when keyed", () => {
    const saved = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = "test-key";
    try {
      const text = formatEnvironmentProfile(detectEnvironment());
      expect(text).toContain("web search (web_search tool)");
    } finally {
      if (saved === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = saved;
    }
  });

  it("bans Unix tools explicitly on Windows", () => {
    const text = formatEnvironmentProfile({
      os: "Windows",
      shell: "cmd.exe",
      workingDirectory: "C:\\work",
      capabilities: ["command execution"],
      unavailable: ["Unix tools (ls, grep, head, tail, cat, find, timeout, …) — cmd/PowerShell equivalents only on Windows"],
      homeDirectory: "C:\\Users\\me",
    });
    expect(text).toContain("cmd/PowerShell equivalents only");
    expect(text).toContain("head");
  });

  it("names the missing key when unkeyed", () => {
    const saved = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
      const text = formatEnvironmentProfile(detectEnvironment());
      expect(text).toContain("web search (set TAVILY_API_KEY to enable)");
    } finally {
      if (saved !== undefined) process.env.TAVILY_API_KEY = saved;
    }
  });
});

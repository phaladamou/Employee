import { describe, expect, it } from "vitest";

import { isWithinRoots, writeBlockedHint } from "../../agent/path-guard.js";

describe("isWithinRoots", () => {
  it("accepts windows backslash paths under a root", () => {
    expect(isWithinRoots("C:\\Users\\Dell\\employee-app\\a.md", ["C:\\Users\\Dell"], true)).toBe(true);
    expect(isWithinRoots("C:\\Users\\Dell\\employee-app\\a.md", ["C:\\Users\\Dell\\employee-app"], true)).toBe(
      true,
    );
  });

  it("compares case-insensitively when asked", () => {
    expect(isWithinRoots("c:\\users\\dell\\a.md", ["C:\\Users\\Dell"], true)).toBe(true);
    expect(isWithinRoots("c:\\users\\dell\\a.md", ["C:\\Users\\Dell"], false)).toBe(false);
  });

  it("rejects prefix lookalikes and escapes", () => {
    expect(isWithinRoots("C:\\Users\\Dell2\\a.md", ["C:\\Users\\Dell"], true)).toBe(false);
    expect(isWithinRoots("C:\\Windows\\a.md", ["C:\\Users\\Dell"], true)).toBe(false);
  });

  it("keeps posix behavior", () => {
    expect(isWithinRoots("/home/u/app/a.md", ["/home/u"], false)).toBe(true);
    expect(isWithinRoots("/home/u2/a.md", ["/home/u"], false)).toBe(false);
    expect(isWithinRoots("/home/u", ["/home/u"], false)).toBe(true);
  });
});

describe("writeBlockedHint", () => {
  it("suggests powershell on win32, heredoc elsewhere", () => {
    expect(writeBlockedHint("C:\\x", "win32")).toContain("Set-Content");
    expect(writeBlockedHint("C:\\x", "win32")).not.toContain("heredoc");
    expect(writeBlockedHint("/x", "linux")).toContain("heredoc");
  });
});

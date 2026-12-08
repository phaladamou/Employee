import { afterEach, describe, expect, it, vi } from "vitest";

import {
  commentOnIssue,
  createIssue,
  formatIssues,
  listIssues,
  readRepoFile,
} from "../../github/api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockJson(payload: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("github api", () => {
  it("sends User-Agent and bearer auth when keyed", async () => {
    const saved = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "tok";
    try {
      const fn = mockJson([]);
      await listIssues("o", "r");
      const init = fn.mock.calls[0][1] as { headers: Record<string, string> };
      expect(init.headers["User-Agent"]).toBe("phaladamou-employee");
      expect(init.headers["Authorization"]).toBe("Bearer tok");
      expect(fn.mock.calls[0][0]).toContain("/repos/o/r/issues");
    } finally {
      if (saved === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = saved;
    }
  });

  it("filters pull requests out of issue lists", async () => {
    mockJson([
      { number: 1, title: "Real", state: "open", html_url: "u", body: "", comments: 0 },
      { number: 2, title: "PR", state: "open", html_url: "u", pull_request: {} },
    ]);
    const issues = await listIssues("o", "r");
    expect(issues.map((i) => i.number)).toEqual([1]);
    expect(formatIssues(issues)).toContain("#1 [open] Real");
    expect(formatIssues([])).toBe("No issues found.");
  });

  it("decodes repo files from base64", async () => {
    mockJson({
      path: "README.md",
      sha: "abc",
      size: 11,
      content: Buffer.from("hello world").toString("base64"),
    });
    const file = await readRepoFile("o", "r", "README.md");
    expect(file?.content).toBe("hello world");
    expect(file?.truncated).toBe(false);
  });

  it("refuses writes without a token before any network call", async () => {
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const fn = mockJson({});
      await expect(createIssue("o", "r", "t", "")).rejects.toThrow("GITHUB_TOKEN");
      await expect(commentOnIssue("o", "r", 1, "hi")).rejects.toThrow("GITHUB_TOKEN");
      expect(fn).not.toHaveBeenCalled();
    } finally {
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });

  it("maps HTTP errors to clear messages", async () => {
    mockJson({ message: "bad" }, 404);
    await expect(listIssues("o", "nope")).rejects.toThrow("not found");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  commentOnIssue,
  createIssue,
  diagnose403,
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

  function mockRoutes(routes: Record<string, { status: number; body: unknown }>): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = String(url).replace("https://api.github.com", "");
        const hit = Object.entries(routes).find(([prefix]) => path === prefix || path.startsWith(prefix + "?"));
        const status = hit ? hit[1].status : 404;
        const body = hit ? hit[1].body : {};
        return { ok: status >= 200 && status < 300, status, json: async () => body };
      }),
    );
  }

  it("diagnoses wrong-identity 403 with the fix", async () => {
    mockRoutes({
      "/user": { status: 200, body: { login: "peretsanointing-lang" } },
      "/repos/o/r": { status: 200, body: { permissions: { push: false, admin: false, pull: true } } },
      "/rate_limit": { status: 200, body: { resources: { core: { remaining: 4990, reset: 1796727711 } } } },
    });
    const msg = await diagnose403("o", "r");
    expect(msg).toContain("peretsanointing-lang");
    expect(msg).toContain("no write access");
    expect(msg).toContain("GITHUB_TOKEN");
  });

  it("diagnoses exhausted rate limit with reset time", async () => {
    mockRoutes({
      "/user": { status: 200, body: { login: "someone" } },
      "/repos/o/r": { status: 200, body: { permissions: { push: true } } },
      "/rate_limit": { status: 200, body: { resources: { core: { remaining: 0, reset: 1796727711 } } } },
    });
    const msg = await diagnose403("o", "r");
    expect(msg).toContain("rate limit exhausted");
    expect(msg).toContain("resets at");
  });

  it("diagnoses unreadable repos", async () => {
    mockRoutes({
      "/user": { status: 200, body: { login: "someone" } },
      "/repos/o/r": { status: 404, body: {} },
      "/rate_limit": { status: 200, body: { resources: { core: { remaining: 50 } } } },
    });
    const msg = await diagnose403("o", "r");
    expect(msg).toContain("cannot even read");
  });
});

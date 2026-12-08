import { afterEach, describe, expect, it, vi } from "vitest";

import {
  formatWebResults,
  parseTavilyResponse,
  tavilySearch,
} from "../../web/search.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseTavilyResponse", () => {
  it("narrows results and drops url-less entries", () => {
    const res = parseTavilyResponse({
      answer: "yes",
      results: [
        { title: "A", url: "https://a.test", content: "snippet", score: 0.9 },
        { title: "No URL", content: "x" },
        "garbage",
      ],
    });
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ title: "A", url: "https://a.test" });
    expect(res.answer).toBe("yes");
  });

  it("returns empty on malformed payloads", () => {
    expect(parseTavilyResponse(null)).toEqual({ results: [], answer: "" });
    expect(parseTavilyResponse({ results: "nope" })).toEqual({ results: [], answer: "" });
  });
});

describe("formatWebResults", () => {
  it("numbers entries with urls and snippets", () => {
    const out = formatWebResults("q", {
      results: [{ title: "A", url: "https://a.test", snippet: "s", score: 1 }],
      answer: "done",
    });
    expect(out).toContain('Web results for "q" (1)');
    expect(out).toContain("1. A");
    expect(out).toContain("https://a.test");
    expect(out).toContain("Summary: done");
  });
});

describe("tavilySearch", () => {
  it("posts the query and parses the response", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        results: [{ title: "A", url: "https://a.test", content: "s", score: 1 }],
        answer: "",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await tavilySearch("k", "query", { maxResults: 3 });
    expect(res.results).toHaveLength(1);
    const init = fetchMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toMatchObject({ api_key: "k", query: "query", max_results: 3 });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.tavily.com/search");
  });

  it("clamps maxResults to 1-10", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ results: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    await tavilySearch("k", "q", { maxResults: 99 });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body)) as {
      max_results: number;
    };
    expect(body.max_results).toBe(10);
  });

  it("surfaces HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401 })));
    await expect(tavilySearch("bad", "q")).rejects.toThrow("Tavily HTTP 401");
  });

  it("times out loudly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: unknown, opts: { signal?: AbortSignal }) =>
          new Promise((_, rej) => {
            opts.signal?.addEventListener("abort", () =>
              rej(new DOMException("timed out", "TimeoutError")),
            );
          }),
      ),
    );
    await expect(tavilySearch("k", "q", {}, 50)).rejects.toThrow("timed out after 50ms");
  });
});

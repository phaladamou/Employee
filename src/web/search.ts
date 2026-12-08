/** Web research via the Tavily search API (strictly narrowed, fully tested). */

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  score: number;
}

export interface WebSearchOptions {
  maxResults?: number;
  advanced?: boolean;
  answer?: boolean;
}

export interface WebSearchResponse {
  results: WebSearchResult[];
  answer: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseTavilyResponse(json: unknown): WebSearchResponse {
  if (!isRecord(json)) return { results: [], answer: "" };
  const raw = json["results"];
  const results: WebSearchResult[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const url = asString(entry["url"]);
      if (url === "") continue;
      results.push({
        title: asString(entry["title"]) || url,
        url,
        snippet: asString(entry["content"]).slice(0, 600),
        score: asNumber(entry["score"]),
      });
    }
  }
  return { results, answer: asString(json["answer"]) };
}

export async function tavilySearch(
  apiKey: string,
  query: string,
  opts: WebSearchOptions = {},
  timeoutMs = 30_000,
): Promise<WebSearchResponse> {
  const maxResults = Math.min(10, Math.max(1, Math.floor(opts.maxResults ?? 5) || 5));
  let response: Response;
  try {
    response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        search_depth: opts.advanced ? "advanced" : "basic",
        max_results: maxResults,
        include_answer: opts.answer ?? true,
        include_raw_content: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(`Web search timed out after ${timeoutMs}ms.`);
    }
    throw err;
  }
  if (!response.ok) {
    throw new Error(`Web search failed: Tavily HTTP ${response.status}.`);
  }
  return parseTavilyResponse((await response.json()) as unknown);
}

export function formatWebResults(query: string, res: WebSearchResponse): string {
  const lines = [`Web results for "${query}" (${res.results.length}):`];
  res.results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`);
  });
  if (res.answer !== "") lines.push(`\nSummary: ${res.answer.slice(0, 800)}`);
  return lines.join("\n");
}

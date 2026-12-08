/** Startup capability audit: what is configured, what is missing, and how to fix it. */

export interface CapabilityStatus {
  name: string;
  ok: boolean;
  detail: string;
}

export function checkCapabilities(env: NodeJS.ProcessEnv = process.env): CapabilityStatus[] {
  const has = (key: string): boolean => (env[key] ?? "").trim() !== "";
  return [
    {
      name: "inference",
      ok: has("EMPLOYEE_API_KEY"),
      detail: has("EMPLOYEE_API_KEY")
        ? `model ${env["EMPLOYEE_MODEL"] || "deepseek-chat"} @ ${env["EMPLOYEE_BASE_URL"] || "https://api.deepseek.com/v1"}`
        : "Set EMPLOYEE_API_KEY (any OpenAI-compatible key) or missions cannot think.",
    },
    {
      name: "web_search",
      ok: has("TAVILY_API_KEY"),
      detail: has("TAVILY_API_KEY")
        ? "Web research enabled."
        : "Set TAVILY_API_KEY (https://tavily.com) to enable web research.",
    },
    {
      name: "github_writes",
      ok: has("GITHUB_TOKEN"),
      detail: has("GITHUB_TOKEN")
        ? "GitHub issues/PRs/merges enabled (reads work regardless)."
        : "Set GITHUB_TOKEN (classic 'repo' scope) to let the agent write to GitHub; reads still work.",
    },
  ];
}

export function formatMissingCapabilities(statuses: CapabilityStatus[]): string[] {
  return statuses.filter((s) => !s.ok).map((s) => `Warning: ${s.name} not configured — ${s.detail}`);
}

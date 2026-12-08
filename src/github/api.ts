/** Minimal GitHub REST client (no dependencies, strictly narrowed). */

export interface GitHubIssue {
  number: number;
  title: string;
  state: string;
  url: string;
  body: string;
  comments: number;
}

export interface GitHubComment {
  author: string;
  body: string;
  createdAt: string;
}

export interface GitHubPull {
  number: number;
  title: string;
  state: string;
  url: string;
  head: string;
  base: string;
  body: string;
  mergeable: boolean | null;
}

export interface GitHubFile {
  path: string;
  sha: string;
  size: number;
  content: string;
  truncated: boolean;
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

export function apiToken(): string {
  return process.env.GITHUB_TOKEN || "";
}

async function gh<T>(
  path: string,
  init?: { method?: string; body?: unknown },
  ctx?: { owner: string; repo: string },
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "phaladamou-employee",
  };
  const token = apiToken();
  if (token !== "") headers["Authorization"] = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(`https://api.github.com${path}`, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error("GitHub request timed out after 30000ms.");
    }
    throw err;
  }
  if (response.status === 401) {
    throw new Error("GitHub rejected the credentials: check GITHUB_TOKEN.");
  }
  if (response.status === 403) {
    if (ctx) throw new Error(await diagnose403(ctx.owner, ctx.repo));
    throw new Error("GitHub refused (403): rate limit or missing permission.");
  }
  if (response.status === 404) {
    throw new Error("GitHub object not found (owner, repo, or number wrong?).");
  }
  if (!response.ok) {
    throw new Error(`GitHub request failed: HTTP ${response.status}.`);
  }
  return (await response.json()) as T;
}

/**
 * Self-diagnosis for 403s: identify the token owner, its permissions on the
 * repo, and the rate-limit state, then tell the operator exactly what to fix.
 * Every probe is best-effort; unknown parts are reported as unknown.
 */
export async function diagnose403(owner: string, repo: string): Promise<string> {
  let who = "unknown user";
  try {
    const me: unknown = await gh("/user");
    if (isRecord(me) && asString(me["login"]) !== "") who = asString(me["login"]);
  } catch {
    // ignore: who stays unknown
  }
  let perms: Record<string, unknown> | null = null;
  try {
    const r: unknown = await gh(`/repos/${owner}/${repo}`);
    if (isRecord(r) && isRecord(r["permissions"])) perms = r["permissions"];
  } catch {
    // ignore: perms stays null
  }
  let remaining = -1;
  let resetAt = "";
  try {
    const l: unknown = await gh("/rate_limit");
    if (isRecord(l) && isRecord(l["resources"]) && isRecord(l["resources"]["core"])) {
      const core = l["resources"]["core"];
      if (typeof core["remaining"] === "number") remaining = core["remaining"];
      if (typeof core["reset"] === "number") resetAt = new Date(core["reset"] * 1000).toISOString();
    }
  } catch {
    // ignore: rate state stays unknown
  }
  if (remaining === 0) {
    return `GitHub refused (403): rate limit exhausted for ${who}${resetAt !== "" ? `, resets at ${resetAt}` : ""}. Wait for the reset, then retry.`;
  }
  if (perms && perms["push"] !== true && perms["admin"] !== true) {
    return (
      `GitHub refused (403): authenticated as ${who}, who has no write access to ${owner}/${repo}. ` +
      `Fix: set GITHUB_TOKEN to a token from an account with write access (classic 'repo' scope or fine-grained contents/issues write).`
    );
  }
  if (!perms) {
    return `GitHub refused (403): authenticated as ${who}, who cannot even read ${owner}/${repo}. Fix: use a token with access to that repository.`;
  }
  return `GitHub refused (403) for ${who} despite write access: likely branch protection, SSO enforcement, or an organization rule. Check the repository settings.`;
}

function toIssue(e: unknown): GitHubIssue | null {
  if (!isRecord(e) || typeof e["number"] !== "number") return null;
  return {
    number: e["number"],
    title: asString(e["title"]),
    state: asString(e["state"]),
    url: asString(e["html_url"]),
    body: asString(e["body"]).slice(0, 2000),
    comments: asNumber(e["comments"]),
  };
}

function toPull(e: unknown): GitHubPull | null {
  if (!isRecord(e) || typeof e["number"] !== "number") return null;
  const head = isRecord(e["head"]) ? asString(e["head"]["ref"]) : "";
  const base = isRecord(e["base"]) ? asString(e["base"]["ref"]) : "";
  return {
    number: e["number"],
    title: asString(e["title"]),
    state: asString(e["state"]),
    url: asString(e["html_url"]),
    head,
    base,
    body: asString(e["body"]).slice(0, 2000),
    mergeable: typeof e["mergeable"] === "boolean" ? e["mergeable"] : null,
  };
}

export async function listIssues(owner: string, repo: string, state = "open"): Promise<GitHubIssue[]> {
  const data: unknown = await gh(`/repos/${owner}/${repo}/issues?state=${state}&per_page=20`, undefined, { owner, repo });
  if (!Array.isArray(data)) return [];
  // The issues endpoint also returns pull requests: keep real issues only.
  return data.filter((e) => !isRecord(e) || e["pull_request"] === undefined).flatMap((e) => {
    const issue = toIssue(e);
    return issue ? [issue] : [];
  });
}

export async function readIssue(owner: string, repo: string, num: number): Promise<{ issue: GitHubIssue | null; comments: GitHubComment[] }> {
  const data: unknown = await gh(`/repos/${owner}/${repo}/issues/${num}`, undefined, { owner, repo });
  const issue = toIssue(data);
  const raw: unknown = await gh(`/repos/${owner}/${repo}/issues/${num}/comments?per_page=20`, undefined, { owner, repo });
  const comments: GitHubComment[] = [];
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (!isRecord(e)) continue;
      comments.push({
        author: isRecord(e["user"]) ? asString(e["user"]["login"]) : "",
        body: asString(e["body"]).slice(0, 2000),
        createdAt: asString(e["created_at"]),
      });
    }
  }
  return { issue, comments };
}

export async function createIssue(owner: string, repo: string, title: string, body: string): Promise<GitHubIssue> {
  requireToken();
  const data: unknown = await gh(`/repos/${owner}/${repo}/issues`, { method: "POST", body: { title, body } }, { owner, repo });
  const issue = toIssue(data);
  if (!issue) throw new Error("GitHub returned an unexpected issue payload.");
  return issue;
}

export async function commentOnIssue(owner: string, repo: string, num: number, body: string): Promise<void> {
  requireToken();
  await gh(`/repos/${owner}/${repo}/issues/${num}/comments`, { method: "POST", body: { body } }, { owner, repo });
}

export async function listPulls(owner: string, repo: string, state = "open"): Promise<GitHubPull[]> {
  const data: unknown = await gh(`/repos/${owner}/${repo}/pulls?state=${state}&per_page=20`, undefined, { owner, repo });
  if (!Array.isArray(data)) return [];
  return data.flatMap((e) => {
    const pr = toPull(e);
    return pr ? [pr] : [];
  });
}

export async function readPull(owner: string, repo: string, num: number): Promise<GitHubPull | null> {
  const data: unknown = await gh(`/repos/${owner}/${repo}/pulls/${num}`, undefined, { owner, repo });
  return toPull(data);
}

export async function createPull(
  owner: string,
  repo: string,
  title: string,
  head: string,
  base: string,
  body: string,
): Promise<GitHubPull> {
  requireToken();
  const data: unknown = await gh(`/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: { title, head, base, body },
  }, { owner, repo });
  const pr = toPull(data);
  if (!pr) throw new Error("GitHub returned an unexpected pull payload.");
  return pr;
}

export async function mergePull(owner: string, repo: string, num: number): Promise<{ merged: boolean; message: string }> {
  requireToken();
  const data: unknown = await gh(`/repos/${owner}/${repo}/pulls/${num}/merge`, { method: "PUT", body: {} }, { owner, repo });
  if (!isRecord(data)) throw new Error("GitHub returned an unexpected merge payload.");
  return { merged: data["merged"] === true, message: asString(data["message"]) };
}

export async function readRepoFile(owner: string, repo: string, filePath: string, ref?: string): Promise<GitHubFile | null> {
  const clean = filePath.replace(/^\/+/, "");
  const data: unknown = await gh(
    `/repos/${owner}/${repo}/contents/${clean.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
    undefined,
    { owner, repo },
  );
  if (!isRecord(data) || typeof data["content"] !== "string") return null;
  const content = Buffer.from(data["content"].replace(/\n/g, ""), "base64").toString("utf8");
  return {
    path: asString(data["path"]) || clean,
    sha: asString(data["sha"]),
    size: asNumber(data["size"]),
    content: content.slice(0, 8000),
    truncated: content.length > 8000,
  };
}

function requireToken(): void {
  if (apiToken() === "") {
    throw new Error("GitHub writes need an API token: set GITHUB_TOKEN in the environment first.");
  }
}

export function formatIssues(issues: GitHubIssue[]): string {
  if (issues.length === 0) return "No issues found.";
  return issues.map((i) => `#${i.number} [${i.state}] ${i.title} (${i.comments} comments)\n   ${i.url}`).join("\n");
}

export function formatPulls(pulls: GitHubPull[]): string {
  if (pulls.length === 0) return "No pull requests found.";
  return pulls.map((p) => `#${p.number} [${p.state}] ${p.title} (${p.head} → ${p.base})\n   ${p.url}`).join("\n");
}

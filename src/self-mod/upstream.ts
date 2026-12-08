import { execFileSync } from "node:child_process";

export interface UpstreamDiff {
  hash: string;
  author: string;
  message: string;
  diff: string;
}

const MAX_DIFF_COMMITS = 20;

function git(cwd: string, args: string[], timeoutMs: number): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const msg = (err as { stderr?: unknown }).stderr;
    throw new Error(typeof msg === "string" && msg.trim() !== "" ? msg.trim() : (err as Error).message);
  }
}

function ensureRepo(cwd: string): void {
  try {
    git(cwd, ["rev-parse", "--git-dir"], 10_000);
  } catch {
    throw new Error(`checkUpstream: "${cwd}" is not a git repository.`);
  }
}

/** How many origin/main commits are missing locally (fetches first, best effort). */
export async function checkUpstream(cwd: string = process.cwd()): Promise<{ behind: number }> {
  ensureRepo(cwd);
  try {
    git(cwd, ["fetch", "origin", "main"], 30_000);
  } catch {
    // Offline or no origin: fall back to the last fetched refs.
  }
  let count: string;
  try {
    count = git(cwd, ["rev-list", "--count", "HEAD..origin/main"], 10_000);
  } catch {
    throw new Error("checkUpstream: no origin/main ref (fetch failed and never fetched?).");
  }
  return { behind: Number.parseInt(count, 10) || 0 };
}

/** Per-commit diffs for everything in origin/main missing locally (capped). */
export async function getUpstreamDiffs(cwd: string = process.cwd()): Promise<UpstreamDiff[]> {
  ensureRepo(cwd);
  const log = git(cwd, ["log", "--pretty=format:%H%x1f%an%x1f%s", "HEAD..origin/main"], 10_000);
  if (log === "") return [];
  const lines = log.split("\n").slice(0, MAX_DIFF_COMMITS);
  return lines.map((line) => {
    const [hash = "", author = "", message = ""] = line.split("\x1f");
    const diff = git(cwd, ["show", "--pretty=", "--patch", hash], 10_000);
    return { hash, author, message, diff };
  });
}

export async function getRepoInfo(): Promise<{ repo: string }> {
  return { repo: "local" };
}

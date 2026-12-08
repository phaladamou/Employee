import os from "node:os";
import path from "node:path";

import type { localClient } from "../types.js";

export interface GitStatus {
  branch: string;
  staged: string[];
  modified: string[];
  untracked: string[];
  clean: boolean;
}

export interface GitLogEntry {
  hash: string;
  date: string;
  message: string;
}

function assertOk(tool: string, result: { stdout: string; stderr: string; exitCode: number }): string {
  if (result.exitCode !== 0) {
    // Git reports on either stream ("nothing to commit" goes to stdout).
    const detail =
      [result.stderr.trim(), result.stdout.trim()].filter((s) => s !== "").join("\n") ||
      `exit ${result.exitCode}`;
    throw new Error(`git ${tool} failed: ${detail}`);
  }
  return result.stdout;
}

function shellEscape(arg: string): string {
  // Single-quote every arg so LLM-controlled values (messages, paths, urls)
  // can never break out into shell metacharacters ($, backticks, ;, ...).
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function expandHome(p: string): string {
  // Quoted paths never expand ~ in the shell, so do it here.
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

async function runGit(local: localClient, repoPath: string, args: string[]): Promise<string> {
  const result = await local.exec(
    `git -C ${shellEscape(expandHome(repoPath))} ${args.map(shellEscape).join(" ")}`,
  );
  return assertOk(args[0] ?? "?", result);
}

export async function gitStatus(local: localClient, repoPath: string): Promise<GitStatus> {
  const branch = (await runGit(local, repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const porcelain = await runGit(local, repoPath, ["status", "--porcelain=v1"]);
  const staged: string[] = [];
  const modified: string[] = [];
  const untracked: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.length < 4) continue;
    const file = line.slice(3);
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") {
      untracked.push(file);
      continue;
    }
    if (x !== " " && x !== "?") staged.push(file);
    if (y !== " " && y !== "?") modified.push(file);
  }
  return {
    branch,
    staged,
    modified,
    untracked,
    clean: staged.length === 0 && modified.length === 0 && untracked.length === 0,
  };
}

export async function gitDiff(local: localClient, repoPath: string, staged: boolean): Promise<string> {
  const out = await runGit(local, repoPath, staged ? ["diff", "--cached"] : ["diff"]);
  return out === "" ? "No differences." : out;
}

export async function gitCommit(
  local: localClient,
  repoPath: string,
  message: string,
  addAll: boolean,
): Promise<string> {
  if (addAll) {
    await runGit(local, repoPath, ["add", "-A"]);
  }
  try {
    const out = await runGit(local, repoPath, ["commit", "-m", message]);
    return out.trim() === "" ? "Committed." : out.trim();
  } catch (err) {
    // Committing a clean tree is not an error worth throwing: report it.
    if (/nothing to commit/i.test(String((err as Error)?.message ?? err))) {
      return "Nothing to commit: working tree clean.";
    }
    throw err;
  }
}

export async function gitLog(local: localClient, repoPath: string, limit: number): Promise<GitLogEntry[]> {
  const out = await runGit(local, repoPath, [
    "log",
    `--max-count=${Math.max(1, Math.floor(limit) || 10)}`,
    "--pretty=format:%H%x1f%ad%x1f%s",
    "--date=iso",
  ]);
  if (out.trim() === "") return [];
  return out
    .split("\n")
    .map((line) => line.split("\x1f"))
    .filter((parts) => parts.length >= 3)
    .map((parts) => ({
      hash: parts[0] ?? "",
      date: parts[1] ?? "",
      message: parts.slice(2).join("\x1f"),
    }));
}

export async function gitPush(
  local: localClient,
  repoPath: string,
  remote: string,
  branch?: string,
): Promise<string> {
  const args = branch ? ["push", remote, branch] : ["push", remote];
  const out = await runGit(local, repoPath, args);
  return out.trim() === "" ? `Pushed to ${remote}.` : out.trim();
}

export async function gitBranch(
  local: localClient,
  repoPath: string,
  action: string,
  branchName?: string,
): Promise<string> {
  switch (action) {
    case "list": {
      const out = await runGit(local, repoPath, ["branch", "--list"]);
      return out.trim() === "" ? "No branches." : out.trim();
    }
    case "create": {
      if (!branchName) throw new Error("gitBranch create requires branch_name");
      await runGit(local, repoPath, ["branch", branchName]);
      return `Branch created: ${branchName}`;
    }
    case "checkout": {
      if (!branchName) throw new Error("gitBranch checkout requires branch_name");
      const out = await runGit(local, repoPath, ["checkout", branchName]);
      return out.trim() === "" ? `Checked out ${branchName}.` : out.trim();
    }
    case "delete": {
      if (!branchName) throw new Error("gitBranch delete requires branch_name");
      const out = await runGit(local, repoPath, ["branch", "-d", branchName]);
      return out.trim() === "" ? `Branch deleted: ${branchName}.` : out.trim();
    }
    default:
      throw new Error(`gitBranch: unknown action "${action}" (list, create, checkout, delete)`);
  }
}

export async function gitClone(
  local: localClient,
  url: string,
  destPath: string,
  depth?: number,
): Promise<string> {
  if (!/^https?:\/\/.+/.test(url) && !url.startsWith("git@")) {
    throw new Error(`gitClone: refusing suspicious URL "${url}"`);
  }
  // clone has no repo yet, so call exec directly (no -C prefix).
  const result = await local.exec(
    `git clone${depth !== undefined && Number.isFinite(depth) && depth > 0 ? ` --depth ${Math.floor(depth)}` : ""} ${shellEscape(url)} ${shellEscape(expandHome(destPath))}`,
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || `exit ${result.exitCode}`;
    throw new Error(`git clone failed: ${detail}`);
  }
  return `Cloned ${url} to ${destPath}.`;
}

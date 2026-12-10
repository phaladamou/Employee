/**
 * Light final verification: when the agent declares a mission done, check
 * that the absolute paths named in the mission exist (and are non-empty).
 * Advisory only — the result is shown, never used to block the agent.
 */

import type { localClient } from "../types.js";

export function extractArtifactPaths(mission: string): string[] {
  const found = new Set<string>();
  const re = /(^|[\s"'(`])(\/(?:[\w.\-~][\w.\-/~]*))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(mission)) !== null) {
    // A glob (/tmp/q*.txt) is a pattern, not a deliverable: skip it.
    const after = mission[m.index + m[0].length];
    if (after === "*" || after === "?" || after === "[") continue;
    const p = m[2].replace(/[.,;:!?)]+$/, "");
    if (p.length > 1) found.add(p);
    if (found.size >= 10) break;
  }
  return [...found];
}

export function buildArtifactCheckCommand(paths: string[]): string {
  return paths
    .map((p) => {
      const q = "'" + p.replace(/'/g, "'\\''") + "'";
      return (
        `if [ -e ${q} ]; then ` +
        `if [ -d ${q} ]; then [ -n "$(find ${q} -type f | head -1)" ] && echo "OK ${p}" || echo "EMPTY ${p}"; ` +
        `else echo "OK ${p}"; fi; else echo "MISSING ${p}"; fi;`
      );
    })
    .join(" ");
}

export function parseArtifactCheck(output: string): { missing: string[]; empty: string[] } {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (t.startsWith("MISSING ")) missing.push(t.slice(8));
    else if (t.startsWith("EMPTY ")) empty.push(t.slice(6));
  }
  return { missing, empty };
}

export async function verifyArtifacts(
  local: localClient,
  mission: string,
): Promise<{ checked: number; problems: string[] }> {
  const paths = extractArtifactPaths(mission);
  if (paths.length === 0) return { checked: 0, problems: [] };
  const check = await local.exec(buildArtifactCheckCommand(paths), 15000);
  const bad = parseArtifactCheck(check.stdout || "");
  return {
    checked: paths.length,
    problems: [...bad.missing.map((p) => "missing " + p), ...bad.empty.map((p) => "empty " + p)],
  };
}

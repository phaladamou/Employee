/**
 * Light final verification: when the agent declares a mission done, check
 * that the artifacts named in the mission exist (and are non-empty).
 * Understands Unix + Windows absolute paths and bare names after
 * "fichier"/"file" (resolved against the agent working directory).
 * Advisory only — the result is shown, never used to block the agent.
 */

import path from "node:path";

import type { localClient } from "../types.js";

export function extractArtifactPaths(mission: string): string[] {
  const found = new Set<string>();
  const add = (raw: string): void => {
    if (found.size >= 10) return;
    const p = raw.replace(/[.,;:!?)]+$/, "");
    if (p.length > 1) found.add(p);
  };
  const scan = (re: RegExp): void => {
    let m: RegExpExecArray | null;
    while ((m = re.exec(mission)) !== null) {
      // A glob (/tmp/q*.txt) is a pattern, not a deliverable: skip it.
      const after = mission[m.index + m[0].length];
      if (after === "*" || after === "?" || after === "[") continue;
      add(m[2]);
      if (found.size >= 10) break;
    }
  };
  // Unix absolute paths.
  scan(/(^|[\s"'(`])(\/(?:[\w.\-~][\w.\-/~]*))/g);
  // Windows absolute paths (C:\... or C:/...).
  scan(/(^|[\s"'(`])([A-Za-z]:[\\/][\w.\-~][\w.\-/~\\]*)/g);
  // Bare or relative names after "fichier"/"file"/"dans"/"crée" (singular or
  // plural). Only file-ish tokens (dash, dot, slash) or quoted names count —
  // plain words like "par" in "fichiers par type" are not deliverables.
  const kw = /(?:\bfichiers?\s+|\bfiles?\s+|\bdossier\s+|\bdirectory\s+|\bfolder\s+|\br[ée]pertoire\s+|\bdans\s+(?:le\s+|la\s+|les\s+|l[’']\s*)?|\bcr[ée]es?\s+(?:dans\s+)?|(?:^|[^\w])écris\s+|\bwrite\s+|\bsave\s+|\bsauvegarde\s+|\bcreates?\s+)(?:"([^"]+)"|'([^']+)'|«([^»]+)»|([\w]*(?:[.\-_/][\w.\-/]*)+))/gi;
  let k: RegExpExecArray | null;
  while ((k = kw.exec(mission)) !== null) {
    const name = k[1] ?? k[2] ?? k[3] ?? k[4];
    if (name !== undefined) add(path.resolve(name));
    if (found.size >= 10) break;
  }
  return [...found];
}

export function buildArtifactCheckCommand(paths: string[], platform: string = process.platform): string {
  if (platform === "win32") {
    const stmts = paths.map((p) => {
      const q = p.replace(/'/g, "''");
      return (
        `if (Test-Path '${q}') { ` +
        `if ((Get-Item '${q}') -is [System.IO.DirectoryInfo]) { ` +
        `if (Get-ChildItem '${q}' -File -Recurse | Select-Object -First 1) { 'OK ${p}' } else { 'EMPTY ${p}' } } ` +
        `else { 'OK ${p}' } } else { 'MISSING ${p}' }`
      );
    });
    return `powershell -NoProfile -Command "${stmts.join("; ")}"`;
  }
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

/** Separator-proof root containment for confined file writes.
 *  Windows resolves to backslashes, so a naive `startsWith(root + "/")`
 *  blocks EVERYTHING there — normalize first, compare case-insensitively
 *  on win32. Trailing slashes never smuggle a boundary escape. */

function normalize(p: string, ignoreCase: boolean): string {
  let out = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (ignoreCase) out = out.toLowerCase();
  return out;
}

export function isWithinRoots(resolved: string, roots: string[], ignoreCase: boolean): boolean {
  const rp = normalize(resolved, ignoreCase);
  return roots.some((r) => {
    const rr = normalize(r, ignoreCase);
    return rp === rr || rp.startsWith(rr + "/");
  });
}

/** Fallback hint when a write lands outside the roots (heredocs don't exist on Windows). */
export function writeBlockedHint(resolvedPath: string, platform: string = process.platform): string {
  if (platform === "win32") {
    return (
      `Write it inside a writable root instead (a relative path lands under your home), or use PowerShell via exec: ` +
      `powershell -NoProfile -Command "Set-Content -Path '${resolvedPath}' -Value '<content>'". Do not retry write_file for this path.`
    );
  }
  return (
    `Write it with an exec heredoc instead: cat > '${resolvedPath}' <<'EOF' ... EOF — then verify with exec. ` +
    `Do not retry write_file for this path.`
  );
}

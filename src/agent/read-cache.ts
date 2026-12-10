/** Content-validated memo for file reads: an unchanged file is never re-read.
 *  Validation is by stat (mtime + size), so any intervening write busts the
 *  cache — the agent can never see stale content. Comfort re-read loops go
 *  sterile: same bytes, zero new information, plus a note saying so. */
import fs from "node:fs";
import path from "node:path";

export interface FileStat {
  mtimeMs: number;
  size: number;
}

export interface ReadCache {
  get(key: string, stat: FileStat): string | undefined;
  set(key: string, stat: FileStat, result: string): void;
}

export function createReadCache(maxEntries = 100): ReadCache {
  const entries = new Map<string, { stat: FileStat; result: string }>();
  return {
    get(key, stat) {
      const e = entries.get(key);
      if (!e) return undefined;
      if (e.stat.mtimeMs !== stat.mtimeMs || e.stat.size !== stat.size) {
        entries.delete(key);
        return undefined;
      }
      return e.result;
    },
    set(key, stat, result) {
      if (entries.size >= maxEntries) entries.clear();
      entries.set(key, { stat, result });
    },
  };
}

function keyOf(filePath: string): string {
  return path.resolve(filePath);
}

/** Memoized content when the file is unchanged since it was stored. */
export function cachedRead(cache: ReadCache, filePath: string): string | undefined {
  let stat: FileStat;
  try {
    const s = fs.statSync(filePath);
    stat = { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return undefined;
  }
  return cache.get(keyOf(filePath), stat);
}

/** Store a fresh read (best-effort: unstatable files are never cached). */
export function storeRead(cache: ReadCache, filePath: string, result: string): void {
  try {
    const s = fs.statSync(filePath);
    cache.set(keyOf(filePath), { mtimeMs: s.mtimeMs, size: s.size }, result);
  } catch {
    // Unstatable: skip caching, the read itself already succeeded.
  }
}

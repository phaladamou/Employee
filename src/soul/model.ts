import type BetterSqlite3 from "better-sqlite3";

import { getSoulHistory } from "../state/database.js";
import type { SoulHistoryRow } from "../types.js";

export interface CurrentSoul {
  readonly corePurpose: string;
  readonly version: number;
}

/**
 * Load the latest approved soul version, if any.
 * Returns null on a fresh database (no soul recorded yet).
 */
export function loadCurrentSoul(db: BetterSqlite3.Database): CurrentSoul | null {
  const rows: SoulHistoryRow[] = getSoulHistory(db, 1);
  const latest: SoulHistoryRow | undefined = rows[0];
  if (latest === undefined) {
    return null;
  }
  return { corePurpose: latest.content, version: latest.version };
}

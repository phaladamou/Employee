import type BetterSqlite3 from "better-sqlite3";
import { createHash } from "node:crypto";

import { getSoulHistory, insertSoulHistory } from "../state/database.js";
import type { SoulHistoryRow } from "../types.js";

export interface SoulDocument {
  name?: string;
  corePurpose?: string;
  values?: string[];
  behavioralGuidelines?: string[];
  boundaries?: string[];
  personality?: string;
  strategy?: string;
  genesisAlignment?: number;
}

export interface SoulView {
  format: string;
  version: number;
  updatedAt: string;
  name: string;
  genesisAlignment: number;
  corePurpose: string;
  values: string[];
  behavioralGuidelines: string[];
  boundaries: string[];
  personality?: string;
  strategy?: string;
}

export interface SoulHistoryEntry {
  version: number;
  changeSource: string;
  createdAt: string;
  changeReason: string | null;
}

export interface SoulUpdateResult {
  success: boolean;
  version?: number;
  errors?: string[];
}

function parseDocument(content: string): SoulDocument {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as SoulDocument;
    }
  } catch {
    // Legacy plain-text rows predate the structured format.
  }
  return { corePurpose: content };
}

function latestRow(db: BetterSqlite3.Database): SoulHistoryRow | undefined {
  return getSoulHistory(db, 1)[0];
}

export function viewSoul(db: BetterSqlite3.Database): SoulView | null {
  const row = latestRow(db);
  if (!row) {
    return null;
  }
  const doc = parseDocument(row.content);
  return {
    format: "soul-json",
    version: row.version,
    updatedAt: row.createdAt,
    name: doc.name ?? "Employee",
    genesisAlignment:
      typeof doc.genesisAlignment === "number" ? doc.genesisAlignment : 1,
    corePurpose: doc.corePurpose ?? "",
    values: Array.isArray(doc.values) ? doc.values.map(String) : [],
    behavioralGuidelines: Array.isArray(doc.behavioralGuidelines)
      ? doc.behavioralGuidelines.map(String)
      : [],
    boundaries: Array.isArray(doc.boundaries) ? doc.boundaries.map(String) : [],
    personality: doc.personality,
    strategy: doc.strategy,
  };
}

export function viewSoulHistory(
  db: BetterSqlite3.Database,
  limit: number,
): SoulHistoryEntry[] {
  return getSoulHistory(db, Math.max(1, Math.floor(limit) || 10)).map((row) => ({
    version: row.version,
    changeSource: row.changeSource,
    createdAt: row.createdAt,
    changeReason: row.changeReason,
  }));
}

const MUTABLE_SECTIONS = new Set([
  "name",
  "corePurpose",
  "values",
  "behavioralGuidelines",
  "boundaries",
  "personality",
  "strategy",
]);

export function updateSoul(
  db: BetterSqlite3.Database,
  updates: Record<string, unknown>,
  changeSource: string,
  reason: string,
): SoulUpdateResult {
  const unknown = Object.keys(updates).filter((k) => !MUTABLE_SECTIONS.has(k));
  if (unknown.length > 0) {
    return { success: false, errors: [`Unknown soul section(s): ${unknown.join(", ")}`] };
  }
  const current = latestRow(db);
  const base: SoulDocument = current ? parseDocument(current.content) : {};
  const merged: SoulDocument = { ...base, ...updates };
  let content: string;
  try {
    content = JSON.stringify(merged);
  } catch {
    return { success: false, errors: ["Updates are not serializable"] };
  }
  const version = (current?.version ?? 0) + 1;
  insertSoulHistory(db, {
    id: `soul-v${version}-${Date.now()}`,
    version,
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
    changeSource,
    changeReason: reason || null,
    previousVersionId: current?.id ?? null,
    approvedBy: null,
    createdAt: new Date().toISOString(),
  });
  return { success: true, version };
}

import type BetterSqlite3 from "better-sqlite3";

import { getSoulHistory } from "../state/database.js";

export interface SoulReflection {
  currentAlignment: number;
  autoUpdated: string[];
  suggestedUpdates: Array<{ section: string; reason: string; suggestedContent: string }>;
}

const COVERED_SECTIONS = [
  "corePurpose",
  "values",
  "behavioralGuidelines",
  "boundaries",
  "personality",
  "strategy",
] as const;

/**
 * Deterministic self-reflection over the stored soul: alignment is the share
 * of filled sections, and empty sections get fill-in suggestions. Never
 * writes: all updates stay suggestions for the operator.
 */
export function reflectOnSoul(db: BetterSqlite3.Database): SoulReflection {
  const latest = getSoulHistory(db, 1)[0];
  if (!latest) {
    return {
      currentAlignment: 0,
      autoUpdated: [],
      suggestedUpdates: [
        {
          section: "corePurpose",
          reason: "no soul recorded yet",
          suggestedContent: "Define the core purpose first.",
        },
      ],
    };
  }
  let doc: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(latest.content);
    if (typeof parsed === "object" && parsed !== null) {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    doc = { corePurpose: latest.content };
  }
  const isFilled = (value: unknown): boolean =>
    typeof value === "string"
      ? value.trim().length > 0
      : Array.isArray(value)
        ? value.length > 0
        : false;
  const filled = COVERED_SECTIONS.filter((s) => isFilled(doc[s]));
  return {
    currentAlignment: filled.length / COVERED_SECTIONS.length,
    autoUpdated: [],
    suggestedUpdates: COVERED_SECTIONS.filter((s) => !isFilled(doc[s])).map(
      (section) => ({
        section,
        reason: "section is empty",
        suggestedContent: `Fill in the ${section} section.`,
      }),
    ),
  };
}

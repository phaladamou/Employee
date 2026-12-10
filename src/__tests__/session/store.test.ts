import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createDatabase } from "../../state/database.js";
import {
  acquireSessionLock,
  adoptLegacySession,
  createSession,
  getSessionsDir,
  isSessionOpen,
  listSessions,
  MAX_SESSIONS,
  resolveSession,
} from "../../session/store.js";

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "employee-sessions-"));
}

function seedTurn(dbPath: string, input: string, thinking: string): void {
  const db = createDatabase(dbPath);
  try {
    db.insertTurn({
      id: "t-" + Math.random().toString(36).slice(2),
      timestamp: new Date().toISOString(),
      state: "running",
      input,
      inputSource: "inbox",
      thinking,
      toolCalls: [],
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      costCents: 0,
    } as never);
  } finally {
    db.close();
  }
}

function seedSession(home: string, firstMessage: string | null, mtimeMs: number): string {
  const { id, dbPath } = createSession(home);
  if (firstMessage !== null) seedTurn(dbPath, firstMessage, "reply to " + firstMessage);
  const t = new Date(mtimeMs);
  fs.utimesSync(dbPath, t, t);
  return id;
}

describe("session store", () => {
  it("creates sessions under sessions/ and lists newest first", () => {
    const home = tempHome();
    expect(listSessions(home)).toEqual([]);
    const base = Date.now() - 100_000;
    seedSession(home, "first hello", base);
    seedSession(home, "second hello", base + 1000);
    const listed = listSessions(home);
    expect(listed).toHaveLength(2);
    expect(listed[0]?.title).toContain("second hello");
    expect(listed[1]?.title).toContain("first hello");
    expect(listed[0]?.turns).toBe(1);
  });

  it("resolves --last to the newest non-open session", () => {
    const home = tempHome();
    const base = Date.now() - 100_000;
    const oldId = seedSession(home, "old work", base);
    const newId = seedSession(home, "new work", base + 1000);
    const newest = listSessions(home)[0] as { dbPath: string };
    const lock = acquireSessionLock(newest.dbPath);
    try {
      expect(listSessions(home).find((s) => s.id === newId)?.open).toBe(true);
      const target = resolveSession({ last: true }, home);
      expect(target.id).toBe(oldId);
    } finally {
      lock.release();
    }
    expect(resolveSession({ last: true }, home).id).toBe(newId);
  });

  it("refuses explicit ids that are open, unknown or ambiguous", () => {
    const home = tempHome();
    const dir = getSessionsDir(home);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ["aa01.db", "aa02.db", "bb01.db"]) {
      seedTurn(path.join(dir, name), "hello " + name, "hi");
    }
    expect(() => resolveSession({ id: "zz" }, home)).toThrow("No session matching");
    expect(() => resolveSession({ id: "aa" }, home)).toThrow("Ambiguous");
    expect(resolveSession({ id: "aa01" }, home).id).toBe("aa01");
    expect(resolveSession({ id: "BB01" }, home).id).toBe("bb01");
    const lock = acquireSessionLock(path.join(dir, "bb01.db"));
    try {
      expect(() => resolveSession({ id: "bb01" }, home)).toThrow("already open");
    } finally {
      lock.release();
    }
  });

  it("treats stale locks as closed", () => {
    const home = tempHome();
    const { dbPath } = createSession(home);
    expect(isSessionOpen(dbPath)).toBe(false);
    fs.writeFileSync(dbPath + ".lock", JSON.stringify({ pid: 1, heartbeat: Date.now() - 120_000 }));
    expect(isSessionOpen(dbPath)).toBe(false);
    const lock = acquireSessionLock(dbPath);
    try {
      expect(isSessionOpen(dbPath)).toBe(true);
    } finally {
      lock.release();
    }
    expect(isSessionOpen(dbPath)).toBe(false);
  });

  it("prunes beyond MAX_SESSIONS, empties first, never open ones", () => {
    const home = tempHome();
    expect(MAX_SESSIONS).toBe(3);
    const base = Date.now() - 100_000;
    const ids = [
      seedSession(home, "work one", base),
      seedSession(home, "work two", base + 1000),
      seedSession(home, "work three", base + 2000),
    ];
    // Fourth creation drops the oldest closed session.
    seedSession(home, "work four", base + 3000);
    const listed = listSessions(home).map((s) => s.id);
    expect(listed).toHaveLength(3);
    expect(listed).not.toContain(ids[0]);
    // Empty sessions are dropped first even under the cap.
    const { dbPath: emptyPath } = createSession(home);
    createDatabase(emptyPath).close();
    expect(listSessions(home).some((s) => s.dbPath === emptyPath)).toBe(true);
    createSession(home);
    expect(listSessions(home).some((s) => s.dbPath === emptyPath)).toBe(false);
  });

  it("adopts a legacy tui.db as the first session, once", () => {
    const home = tempHome();
    const dir = path.join(home, ".employee");
    fs.mkdirSync(dir, { recursive: true });
    seedTurn(path.join(dir, "tui.db"), "legacy hello", "legacy reply");
    const id = adoptLegacySession(home);
    expect(id).not.toBeNull();
    expect(fs.existsSync(path.join(dir, "tui.db"))).toBe(false);
    const listed = listSessions(home);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.title).toContain("legacy hello");
    expect(adoptLegacySession(home)).toBeNull();
  });
});

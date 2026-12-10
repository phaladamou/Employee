/**
 * TUI sessions: one conversation each, isolated memory each.
 *
 * Layout under ~/.employee/:
 *   sessions/<id>.db        one sqlite database per session (turns + memory)
 *   sessions/<id>.db.lock   open-session lock { pid, heartbeat }
 * A legacy single-file ~/.employee/tui.db is adopted as the first session.
 * At most MAX_SESSIONS closed sessions are kept; empties go first.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ulid } from "ulid";

export const MAX_SESSIONS = 3;
const LOCK_STALE_MS = 30_000;
const HEARTBEAT_MS = 5_000;

export interface SessionInfo {
  id: string;
  dbPath: string;
  title: string;
  /** File mtime in ms; newest first when listing. */
  updatedAt: number;
  turns: number;
  open: boolean;
}

export function getSessionsDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".employee", "sessions");
}

function lockPath(dbPath: string): string {
  return dbPath + ".lock";
}

export function isSessionOpen(dbPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath(dbPath), "utf8");
    const lock = JSON.parse(raw) as { heartbeat?: unknown };
    return typeof lock.heartbeat === "number" && Date.now() - lock.heartbeat < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function readSessionMeta(dbPath: string): { title: string; turns: number } {
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const count = (db.prepare("SELECT COUNT(*) AS c FROM turns").get() as { c: number }).c;
      let title = "Empty session";
      if (count > 0) {
        const first = db
          .prepare("SELECT input FROM turns WHERE input_source = 'inbox' ORDER BY rowid ASC LIMIT 1")
          .get() as { input?: string } | undefined;
        const text = (first?.input || "")
          .replace(/\s+/g, " ")
          .replace(/^\[Message from [^\]]+\]:\s*/, "")
          .trim();
        title = text !== "" ? text.slice(0, 60) : `${count} turn${count === 1 ? "" : "s"}`;
      }
      return { title, turns: count };
    } finally {
      db.close();
    }
  } catch {
    return { title: "Unreadable session", turns: 0 };
  }
}

/** Move a legacy single-file tui.db into sessions/ as the first session. */
export function adoptLegacySession(homeDir: string = os.homedir()): string | null {
  const dir = path.join(homeDir, ".employee");
  const legacy = path.join(dir, "tui.db");
  if (!fs.existsSync(legacy)) return null;
  const sessionsDir = getSessionsDir(homeDir);
  fs.mkdirSync(sessionsDir, { recursive: true });
  const existing = fs.readdirSync(sessionsDir).some((f) => f.endsWith(".db"));
  if (existing) return null;
  const id = ulid();
  // Move db + WAL sidecars together (WAL holds uncheckpointed rows).
  for (const ext of [".db", ".db-shm", ".db-wal"]) {
    const src = path.join(dir, "tui" + ext);
    if (fs.existsSync(src)) fs.renameSync(src, path.join(sessionsDir, id + ext));
  }
  return id;
}

export function listSessions(homeDir: string = os.homedir()): SessionInfo[] {
  adoptLegacySession(homeDir);
  const sessionsDir = getSessionsDir(homeDir);
  if (!fs.existsSync(sessionsDir)) return [];
  const out: SessionInfo[] = [];
  for (const file of fs.readdirSync(sessionsDir)) {
    if (!file.endsWith(".db")) continue;
    const dbPath = path.join(sessionsDir, file);
    let updatedAt = 0;
    try {
      updatedAt = fs.statSync(dbPath).mtimeMs;
    } catch {
      continue;
    }
    const meta = readSessionMeta(dbPath);
    out.push({ id: path.basename(file, ".db"), dbPath, updatedAt, open: isSessionOpen(dbPath), ...meta });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

function removeSessionFiles(dbPath: string): void {
  for (const p of [dbPath, dbPath + "-shm", dbPath + "-wal", lockPath(dbPath)]) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** Create a session id + path, pruning beyond MAX_SESSIONS (never open ones). */
export function createSession(homeDir: string = os.homedir()): { id: string; dbPath: string } {
  const sessionsDir = getSessionsDir(homeDir);
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sessions = listSessions(homeDir);
  // Empty sessions are useless: drop them first.
  for (const s of sessions) {
    if (!s.open && s.turns === 0) removeSessionFiles(s.dbPath);
  }
  // Room for the new one: closed sessions beyond the cap go, oldest first.
  const closed = listSessions(homeDir).filter((s) => !s.open);
  while (closed.length >= MAX_SESSIONS) {
    const oldest = closed.pop() as SessionInfo;
    removeSessionFiles(oldest.dbPath);
  }
  const id = ulid();
  return { id, dbPath: path.join(sessionsDir, id + ".db") };
}

function matchSessionId(sessions: SessionInfo[], ref: string): SessionInfo {
  const want = ref.toUpperCase();
  const hits = sessions.filter((s) => s.id.toUpperCase().startsWith(want));
  if (hits.length === 0) throw new Error(`No session matching '${ref}'.`);
  if (hits.length > 1) {
    throw new Error(`Ambiguous session id '${ref}' (${hits.length} matches, be more precise).`);
  }
  return hits[0] as SessionInfo;
}

/** Resolve --last (newest non-open) or an id prefix; explicit id refuses open ones. */
export function resolveSession(
  ref: { last: true } | { id: string },
  homeDir: string = os.homedir(),
): SessionInfo {
  const sessions = listSessions(homeDir);
  if ("last" in ref) {
    const target = sessions.find((s) => !s.open);
    if (!target) throw new Error("No closed session to resume.");
    return target;
  }
  const target = matchSessionId(sessions, ref.id);
  if (target.open) throw new Error(`Session ${target.id} is already open in another terminal.`);
  return target;
}

/** Hold the open-session lock with heartbeat; release() stops it and removes the file. */
export function acquireSessionLock(dbPath: string): { release: () => void } {
  const lp = lockPath(dbPath);
  const beat = () => {
    try {
      fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, heartbeat: Date.now() }));
    } catch {
      // Lock writes are best-effort; staleness expires them anyway.
    }
  };
  beat();
  const timer = setInterval(beat, HEARTBEAT_MS);
  if (typeof (timer as { unref?: () => void }).unref === "function") timer.unref();
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        fs.rmSync(lp, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { loadCurrentSoul } from "../../soul/model.js";
import { createDatabase, insertSoulHistory } from "../../state/database.js";

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "employee-soul-test-")),
    "test.db",
  );
}

describe("loadCurrentSoul", () => {
  it("returns null on a fresh database", () => {
    const db = createDatabase(tempDbPath());
    try {
      expect(loadCurrentSoul(db.raw)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("returns the latest soul version", () => {
    const db = createDatabase(tempDbPath());
    try {
      insertSoulHistory(db.raw, {
        id: "v1",
        version: 1,
        content: "first purpose",
        contentHash: "h1",
        changeSource: "genesis",
        changeReason: null,
        previousVersionId: null,
        approvedBy: null,
        createdAt: "now",
      });
      insertSoulHistory(db.raw, {
        id: "v2",
        version: 2,
        content: "second purpose",
        contentHash: "h2",
        changeSource: "human",
        changeReason: null,
        previousVersionId: "v1",
        approvedBy: null,
        createdAt: "now",
      });
      expect(loadCurrentSoul(db.raw)).toEqual({
        corePurpose: "second purpose",
        version: 2,
      });
    } finally {
      db.close();
    }
  });
});

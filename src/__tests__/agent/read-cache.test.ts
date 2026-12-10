import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { cachedRead, createReadCache, storeRead } from "../../agent/read-cache.js";

function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "employee-cache-"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, content);
  return file;
}

describe("read cache", () => {
  it("misses empty, hits after store", () => {
    const file = tempFile("hello");
    const cache = createReadCache();
    expect(cachedRead(cache, file)).toBeUndefined();
    storeRead(cache, file, "hello");
    expect(cachedRead(cache, file)).toBe("hello");
  });

  it("busts when the file changes", () => {
    const file = tempFile("v1");
    const cache = createReadCache();
    storeRead(cache, file, "v1");
    expect(cachedRead(cache, file)).toBe("v1");
    fs.writeFileSync(file, "v1 plus more bytes");
    expect(cachedRead(cache, file)).toBeUndefined();
  });

  it("never caches unstatable paths", () => {
    const cache = createReadCache();
    const missing = path.join(os.tmpdir(), "employee-nope-" + Math.random().toString(36).slice(2), "x.txt");
    storeRead(cache, missing, "ghost");
    expect(cachedRead(cache, missing)).toBeUndefined();
  });

  it("evicts everything when full", () => {
    const cache = createReadCache(2);
    cache.set("a", { mtimeMs: 1, size: 1 }, "A");
    cache.set("b", { mtimeMs: 1, size: 1 }, "B");
    cache.set("c", { mtimeMs: 1, size: 1 }, "C");
    expect(cache.get("a", { mtimeMs: 1, size: 1 })).toBeUndefined();
    expect(cache.get("c", { mtimeMs: 1, size: 1 })).toBe("C");
  });
});

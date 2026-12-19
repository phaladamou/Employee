import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { buildSystemPrompt } from "../../agent/system-prompt.js";
import { createBuiltinTools } from "../../agent/tools.js";
import { createDatabase } from "../../state/database.js";

describe("system prompt token diet", () => {
  it("points at callable tools instead of embedding every schema", () => {
    const db = createDatabase(
      path.join(os.tmpdir(), "employee-prompt-test-" + Math.random().toString(36).slice(2), "test.db"),
    );
    try {
      const tools = createBuiltinTools("test");
      const sys = buildSystemPrompt({
        identity: { name: "Employee" },
        config: { genesisPrompt: "x" },
        state: "awake",
        db,
        tools,
        skills: [],
        isFirstRun: false,
      } as never);
      expect(sys).toContain("callable functions");
      expect(sys).toContain("launch it directly by name");
      expect(sys).toContain("Launch each app ONCE per mission");
      expect(sys).toContain("Prefer deterministic commands over vision");
      expect(sys).toContain("no screenshot needed");
      expect(sys).toContain("ctrl+shift+tab");
      expect(sys).toContain("TALK to it");
      expect(sys).toContain("chrome_ask FIRST");
      expect(sys).toContain("never re-verify");
      expect(sys).toContain("never search twice");
      expect(sys).toContain("missing prerequisite");
      expect(sys).toContain("guide the user like a helpful human");
      expect(sys).toContain("what to do next");
      expect(sys).toContain("general-purpose digital employee");
      expect(sys).toContain("Clarify unclear scope; runtime policy sets authority.");
      expect(sys).not.toContain("goto_tab");
      expect(sys).not.toContain("enable_cdp");
      expect(sys).toContain("verify from the OS");
      expect(sys).toContain("never just to confirm");
      expect(sys).not.toContain("VERIFY a result");
      expect(sys).not.toContain("- exec (vm)");
      expect(sys.length).toBeLessThan(10000);

      const customMandate = buildSystemPrompt({
        identity: { name: "Employee" },
        config: { genesisPrompt: "x", mandate: "Coordinate the work assigned by the user." },
        state: "awake",
        db,
        tools,
        skills: [],
        isFirstRun: false,
      } as never);
      expect(customMandate).toContain("Coordinate the work assigned by the user.");
      expect(customMandate).toContain("runtime policy sets authority");
    } finally {
      db.close();
    }
  });
});

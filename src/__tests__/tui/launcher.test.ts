import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { enterWorkspace, turnsToLines, workspaceForRoot } from "../../tui/launcher.js";

function turn(input: string, inputSource: string, thinking: string): never {
  return { input, inputSource, thinking } as never;
}

describe("turnsToLines", () => {
  it("replays user asks and agent replies, skips mid-mission noise", () => {
    const lines = turnsToLines([
      turn("[Message from operator]: Hello there", "inbox", "Hi! How can I help?"),
      turn("Continue.\n\nLast tool result (exec, ok):\nok", "system", "Checking something."),
      turn("Continue.\n\nLast tool result (finish, ok):\ndone", "system", "All delivered."),
    ]);
    expect(lines.map((l) => [l.kind, l.text])).toEqual([
      ["user", "Hello there"],
      ["agent", "Hi! How can I help?"],
      ["agent", "All delivered."],
    ]);
  });

  it("caps replay at 300 lines", () => {
    const turns = Array.from({ length: 200 }, (_, i) => turn("ask " + i, "inbox", "ans " + i));
    const lines = turnsToLines(turns);
    expect(lines).toHaveLength(300);
    expect(lines[0]?.text).toBe("ask 50");
  });
});

describe("workspaceForRoot", () => {
  it("points persistent checkouts at ./workspace", () => {
    expect(workspaceForRoot(path.join("C:", "Users", "Dell", "employee-app"))).toBe(
      path.join("C:", "Users", "Dell", "employee-app", "workspace"),
    );
  });

  it("keeps ephemeral installs on the launch directory", () => {
    expect(workspaceForRoot(path.join("x", "node_modules", "employee-agent"))).toBeNull();
  });
});

describe("enterWorkspace", () => {
  it("creates the workspace and moves into it", () => {
    const prev = process.cwd();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "employee-ws-"));
    try {
      const ws = enterWorkspace(root);
      expect(ws).toBe(path.join(root, "workspace"));
      expect(process.cwd()).toBe(ws);
      expect(fs.existsSync(ws)).toBe(true);
    } finally {
      process.chdir(prev);
    }
  });
});

import { describe, expect, it } from "vitest";

import { isInspectionExec, isProgressTurn, isVerifyThinking } from "../../agent/loop.js";

describe("loop guards", () => {
  it("detects verify-state promises, accents included", () => {
    expect(isVerifyThinking("I'll verify the actual state first.")).toBe(true);
    expect(isVerifyThinking("La vérification montre que seul engine.js existe.")).toBe(true);
    expect(isVerifyThinking("Let me check what actually exists.")).toBe(true);
    expect(isVerifyThinking("I'll inspect the current state, then write.")).toBe(true);
    expect(isVerifyThinking("All done, here is the summary.")).toBe(false);
    expect(isVerifyThinking("")).toBe(false);
  });

  it("classifies inspection execs", () => {
    expect(isInspectionExec("ls -la /tmp/x")).toBe(true);
    expect(isInspectionExec("cd /tmp/x && find . -type f | sort")).toBe(true);
    expect(isInspectionExec("node --version")).toBe(true);
    expect(isInspectionExec("node --check a.js")).toBe(true);
    expect(isInspectionExec("git status")).toBe(true);
    expect(isInspectionExec("cat f | wc -l")).toBe(true);
    expect(isInspectionExec("node test/test.js")).toBe(false);
    expect(isInspectionExec("npm test")).toBe(false);
    expect(isInspectionExec("mkdir -p /tmp/x && ls /tmp/x")).toBe(false);
    expect(isInspectionExec("cat > /tmp/x <<'EOF'\nhi\nEOF")).toBe(false);
    expect(isInspectionExec("echo hi > /tmp/x")).toBe(false);
    expect(isInspectionExec("ls -la /t 2>&1 | head -50")).toBe(true);
    expect(isInspectionExec("find /t -type f 2>/dev/null | sort")).toBe(true);
    expect(isInspectionExec("cat <<'EOF'\nhello\nEOF")).toBe(true);
  });

  it("recognizes real progress toward deliverables", () => {
    expect(isProgressTurn("write_file", {}, true)).toBe(true);
    expect(isProgressTurn("write_file", {}, false)).toBe(false);
    expect(isProgressTurn("exec", { command: "cat > /x <<'EOF'\nhi" }, true)).toBe(true);
    expect(isProgressTurn("exec", { command: "cat > /x <<'EOF'\nhi" }, false)).toBe(false);
    expect(isProgressTurn("exec", { command: "cd /t && npm test" }, true)).toBe(true);
    expect(isProgressTurn("exec", { command: "node test/t.js" }, true)).toBe(true);
    expect(isProgressTurn("exec", { command: "node --version" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "mkdir -p /t && ls /t" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "ls /t" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "cp a.js b.js" }, true)).toBe(true);
    expect(isProgressTurn("web_search", { query: "x" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "ls -la /t 2>&1 | head" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "find /t -type f 2>/dev/null | sort" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "cat <<'EOF'\nhello\nEOF" }, true)).toBe(false);
    expect(isProgressTurn("exec", { command: "echo hello >> /t/log.txt" }, true)).toBe(true);
    expect(isProgressTurn("exec", { command: "cmd &> /t/out.txt" }, true)).toBe(true);
  });
});

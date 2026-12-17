import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDatabase } from "../../state/database.js";
import { isUsefulInspectResult, runAgentLoop } from "../../agent/loop.js";
import { WorkingMemoryManager } from "../../memory/working.js";
import { PNG } from "pngjs";
import { readPngDimensions } from "../../agent/screenshot-grid.js";
import type { AgentLoopEvent } from "../../agent/loop-events.js";
import { fakeChromeState, resetFakeChrome, startFakeChrome } from "./chrome-fake.js";
import type { InferenceClient } from "../../types.js";

function toolTurn(name: string, args: Record<string, unknown>, thinking: string) {
  return {
    id: "t-" + Math.random(),
    model: "fake",
    message: { role: "assistant", content: thinking, tool_calls: [{ id: "c1", name, arguments: args }] },
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    thinking,
    toolCalls: [{ name, arguments: args }],
  };
}

function textTurn(text: string) {
  return {
    id: "t-" + Math.random(),
    model: "fake",
    message: { role: "assistant", content: text },
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    thinking: text,
    toolCalls: [],
  };
}

function scriptedInference(script: unknown[]): InferenceClient {
  return {
    chat: async () => (script.shift() ?? textTurn("done")) as never,
    setLowComputeMode: () => {},
    getDefaultModel: () => "fake",
  };
}

function tempDbPath(): string {
  return path.join(os.tmpdir(), "employee-loop-test-" + Math.random().toString(36).slice(2), "test.db");
}

function testIdentity() {
  return {
    name: "Employee",
    address: "local",
    creatorAddress: "local",
    sandboxId: "test",
    apiKey: "",
    createdAt: new Date().toISOString(),
  };
}

function testConfig() {
  return { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never;
}

function inbox(db: { insertInboxMessage: (m: Record<string, string>) => void }, id: string, content: string) {
  db.insertInboxMessage({
    id,
    from: "tester",
    to: "Employee",
    content,
    signedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  });
}

// Chrome tests run against a fake extension speaking the bridge protocol.
const CHROME_PORT = 18777;
const TABS_WITH_GMAIL = [
  { id: 1, title: "News", url: "https://news.example/", active: true, windowId: 1 },
  { id: 2, title: "Inbox - Gmail", url: "https://mail.google.com/", active: false, windowId: 1 },
];
const TABS_NO_GMAIL = [
  { id: 1, title: "News", url: "https://news.example/", active: true, windowId: 1 },
];
process.env.EMPLOYEE_CDP_PORT = "1";

describe("runAgentLoop chaining", () => {
  afterEach(() => {
    try {
      fs.unlinkSync(path.join(process.cwd(), "last-screenshot.png"));
    } catch {
      // No stable screenshot left behind by this test.
    }
  });

  it("billing failures at decision time are guided, not dumped raw", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const inference: InferenceClient = {
        chat: async () => {
          throw new Error("Inference stream failed: HTTP 402");
        },
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m7", "Do something");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: {} as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "error")).toBe(false);
      const msg = events.find((e) => e.type === "message") as { text: string } | undefined;
      expect(msg?.text || "").toContain("402");
      expect(msg?.text || "").toContain("solde");
    } finally {
      db.close();
    }
  });

  it("answers directly when no action is needed", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([textTurn("I am Employee."), textTurn("1. A\n2. B")]);
      inbox(db, "m1", "What is your name?");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("I am Employee");
      expect(events.some((e) => e.type === "mission-start")).toBe(false);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      await vi.waitFor(() => expect(events.some((e) => e.type === "suggestions")).toBe(true));
      expect(db.getRecentTurns(10)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("runs an agent-driven mission to finish(done) with verified artifacts", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "OK /tmp/x-artifact.txt", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        toolTurn(
          "set_plan",
          { todos: [{ content: "Write file", status: "in_progress" }, { content: "Verify", status: "pending" }] },
          "Planning.",
        ),
        toolTurn("exec", { command: "echo hi" }, "Writing."),
        toolTurn("finish", { status: "done", summary: "File written and verified." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m2", "Create /tmp/x-artifact.txt with hello");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-start")).toBe(true);
      const todos = events.find((e) => e.type === "todos");
      expect(todos?.type === "todos" ? todos.items : []).toEqual([
        { content: "Write file", status: "in_progress" },
        { content: "Verify", status: "pending" },
      ]);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("File written and verified.");
      const verify = events.find((e) => e.type === "verify");
      expect(verify?.type === "verify" ? verify.text : "").toContain("présent");
      await vi.waitFor(() => expect(events.some((e) => e.type === "suggestions")).toBe(true));
      expect(execCalls).toBe(2);
      const recent = db.getRecentTurns(10);
      expect(recent.some((t) => (t.input || "").includes("- [>] Write file"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("finish(stuck) delivers honestly with missing artifacts listed", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "MISSING /tmp/y-missing.txt", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        toolTurn("finish", { status: "stuck", summary: "Blocked: cannot reach host." }, "Stuck."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m3", "Create /tmp/y-missing.txt");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-start")).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("Blocked");
      const verify = events.find((e) => e.type === "verify");
      expect(verify?.type === "verify" ? verify.text : "").toContain("manquants");
      expect(execCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  it("wakeup with nothing to do answers once and sleeps", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([textTurn("All quiet.")]);
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("All quiet");
      expect(events.some((e) => e.type === "mission-start")).toBe(false);
      expect(db.getRecentTurns(10)).toHaveLength(1);
      const states = events.filter((e) => e.type === "state");
      expect(states[states.length - 1]).toEqual({ type: "state", state: "sleeping" });
    } finally {
      db.close();
    }
  });

  it("hidden fuse stops runaway loops without ever telling the agent", async () => {
    const prev = process.env.EMPLOYEE_FAILSAFE_TURNS;
    process.env.EMPLOYEE_FAILSAFE_TURNS = "3";
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        textTurn("Still going."),
        textTurn("Still going."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m5", "Do stuff forever");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(db.getRecentTurns(10)).toHaveLength(3);
      // Silent landing: no error, no budget words, neutral interruption.
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.some((e) => e.type === "mission-interrupted")).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      await vi.waitFor(() => expect(events.some((e) => e.type === "suggestions")).toBe(true));
      const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
      expect(texts.some((t) => t.includes("Still going"))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.EMPLOYEE_FAILSAFE_TURNS;
      else process.env.EMPLOYEE_FAILSAFE_TURNS = prev;
      db.close();
    }
  });

  it("wrap nudge asks the agent to conclude itself before the hidden fuse", async () => {
    const prev = process.env.EMPLOYEE_FAILSAFE_TURNS;
    process.env.EMPLOYEE_FAILSAFE_TURNS = "12";
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        ...Array.from({ length: 14 }, (_, i) => textTurn("Still going " + i + ".")),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m6", "Do stuff forever");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      // wrapTurns = max(10, 12-10) = 10: a turn input carries the wrap,
      // with no numbers and no budget words.
      const inputs = db.getRecentTurns(20).map((t) => t.input);
      expect(inputs.some((i) => (i || "").includes("Conclude now"))).toBe(true);
      expect(events.some((e) => e.type === "mission-interrupted")).toBe(true);
      expect(events.some((e) => e.type === "error")).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.EMPLOYEE_FAILSAFE_TURNS;
      else process.env.EMPLOYEE_FAILSAFE_TURNS = prev;
      db.close();
    }
  });

  it("repetition mirror shows after the 3rd identical call, never blocks", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "same output", stderr: "", exitCode: 0 };
        },
      };
      const same = { command: "ls" };
      const inference = scriptedInference([
        toolTurn("exec", same, "One."),
        toolTurn("exec", same, "Two."),
        toolTurn("exec", same, "Three."),
        toolTurn("finish", { status: "done", summary: "Saw the mirror, stopped." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m8", "List things");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      // All 3 identical calls ran (mirror, not block) and the 4th turn saw it.
      expect(execCalls).toBe(3);
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("exact call has now run 3 times"))).toBe(true);
      expect(inputs.some((i) => i.includes("will not change by asking again"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("steers to finish on the 2nd identical info call", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("system_synopsis", {}, "Checking."),
        toolTurn("system_synopsis", {}, "Checking again."),
        toolTurn("finish", { status: "done", summary: "Overview delivered." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m8b", "Give me a system overview");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("exact call has now run 2 times"))).toBe(true);
      expect(inputs.some((i) => i.includes("deliver your answer and call finish"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("operator cancel lands silently at the next turn boundary", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m9", "Do stuff");
      const events: AgentLoopEvent[] = [];
      let checks = 0;
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
        shouldCancel: () => ++checks > 1,
      });
      expect(events.some((e) => e.type === "mission-interrupted")).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      expect(events.some((e) => e.type === "error")).toBe(false);
      await vi.waitFor(() => expect(events.some((e) => e.type === "suggestions")).toBe(true));
    } finally {
      db.close();
    }
  });

  it("mission start retires previous mission goals from memory", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const wm = new WorkingMemoryManager((db as any).raw);
      wm.add({ sessionId: "default", content: "Mission: Build snake game", contentType: "note", priority: 0.9 });
      wm.add({ sessionId: "default", content: "Follow-up suggestions: old one", contentType: "note", priority: 0.5 });
      wm.add({ sessionId: "default", content: "Follow-up suggestions: older two", contentType: "note", priority: 0.5 });
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        toolTurn("finish", { status: "done", summary: "Did the new thing." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m10", "Do the new thing");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const contents = wm.getBySession("default").map((e) => e.content);
      expect(contents.some((c) => c.includes("snake"))).toBe(false);
      expect(contents.filter((c) => c.startsWith("Mission: "))).toHaveLength(1);
      expect(contents.some((c) => c.includes("Do the new thing"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("stall mirror shows when the active plan item stops advancing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "same", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("set_plan", { todos: [{ content: "Verify file", status: "in_progress" }] }, "Planning."),
        ...Array.from({ length: 7 }, (_, i) => toolTurn("exec", { command: "check-" + i }, "Checking.")),
        toolTurn("finish", { status: "done", summary: "Verified." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m11", "Verify the file");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(20).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("has not advanced for 8 turns"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("echo mirror shows when a result repeats under different commands", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const outputs = ["OUT-X", "OUT-Y", "OUT-X"];
      const localStub = {
        exec: async () => ({ stdout: outputs.shift() || "OUT-Z", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "first" }, "One."),
        toolTurn("exec", { command: "second" }, "Two."),
        toolTurn("exec", { command: "third" }, "Three."),
        toolTurn("finish", { status: "done", summary: "Saw the echo, stopped." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m12", "Check things");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("already seen above"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("text turns during a mission show and continue without closing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        textTurn("Halfway there, continuing."),
        toolTurn("finish", { status: "done", summary: "Done after talking." }, "Done."),
        textTurn("1. A\n2. B"),
      ]);
      inbox(db, "m6", "Say hi");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
      expect(texts).toContain("Halfway there, continuing.");
      expect(texts).toContain("Done after talking.");
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const verify = events.find((e) => e.type === "verify");
      expect(verify?.type === "verify" ? verify.text : "").toContain("aucun livrable nommé");
    } finally {
      db.close();
    }
  });

  it("all-checked mirror shows when the agent acts instead of finishing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "again", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("set_plan", { todos: [{ content: "Sort files", status: "completed" }] }, "Planned."),
        toolTurn("exec", { command: "re-verify" }, "Verifying again."),
        toolTurn("finish", { status: "done", summary: "Sorted." }, "Done."),
        textTurn("1. A\\n2. B"),
      ]);
      inbox(db, "m13", "Sort the files");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("every plan item is already checked"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("churn mirror shows when the plan is rewritten without progress", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const plan = { todos: [{ content: "Sort files", status: "pending" }] };
      const inference = scriptedInference([
        toolTurn("set_plan", plan, "Planning."),
        toolTurn("set_plan", plan, "Re-planning."),
        toolTurn("finish", { status: "done", summary: "Sorted." }, "Done."),
        textTurn("1. A\\n2. B"),
      ]);
      inbox(db, "m14", "Sort the files");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("rewrote the plan without finishing anything"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("progress mirror shows when nothing gets checked off for ten turns", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "same state", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("set_plan", { todos: [{ content: "Step one", status: "completed" }, { content: "Step two", status: "in_progress" }] }, "Planned."),
        ...Array.from({ length: 10 }, (_, i) => toolTurn("exec", { command: "check-" + i }, "Checking.")),
        toolTurn("finish", { status: "done", summary: "Done after the mirror." }, "Done."),
        textTurn("1. A\\n2. B"),
      ]);
      inbox(db, "m15", "Verify the thing");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(20).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("no plan item has been checked off for 10 turns"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("second identical read_file is served from cache without re-executing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "employee-loop-cache-"));
      const file = path.join(dir, "note.txt");
      fs.writeFileSync(file, "cached content");
      let reads = 0;
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        readFile: async (p: string) => {
          reads += 1;
          return fs.readFileSync(p, "utf-8");
        },
      };
      const inference = scriptedInference([
        toolTurn("read_file", { path: file }, "Reading."),
        toolTurn("read_file", { path: file }, "Re-reading."),
        toolTurn("finish", { status: "done", summary: "Read twice." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m16", "Read the note");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      expect(reads).toBe(1);
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("memoized content"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("screenshot attaches to the next turn on the vision model", async () => {
    vi.stubEnv("EMPLOYEE_VISION_MODEL", "test-vision");
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const script = [
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
      ];
      const seen: Array<{ messages: Array<{ images?: string[] }>; options?: { model?: string } }> = [];
      const inference: InferenceClient = {
        chat: (async (messages: never, options?: never) => {
          seen.push({ messages: messages as never, options: options as never });
          return (script.shift() ?? textTurn("done")) as never;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m17", "Look at the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen[0].options?.model).toBeUndefined();
      const last = seen[1].messages[seen[1].messages.length - 1];
      expect(last.images?.[0]?.startsWith("data:image/png;base64,")).toBe(true);
      expect(seen[1].options?.model).toBe("test-vision");
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  });

  it("screenshot without capture support fails honestly", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("finish", { status: "done", summary: "No screen." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m18", "Look at the screen");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const obs = events.filter((e) => e.type === "observation") as Array<{ output: string }>;
      expect(obs.some((o) => o.output.includes("unavailable"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("screenshot attaches full once, thumbnail after", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const png = new PNG({ width: 400, height: 300 });
      for (let i = 0; i < 400 * 300; i++) {
        png.data[i * 4] = 10;
        png.data[i * 4 + 1] = 20;
        png.data[i * 4 + 2] = 30;
        png.data[i * 4 + 3] = 255;
      }
      const shot = PNG.sync.write(png);
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => shot,
      };
      const script = [
        toolTurn("screenshot", {}, "Looking."),
        textTurn("describing part one"),
        textTurn("describing part two"),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
      ];
      const dimsOf = (url: string) => readPngDimensions(Buffer.from(url.split(",")[1], "base64"));
      const seen: Array<{ messages: Array<{ images?: string[] }> }> = [];
      const inference: InferenceClient = {
        chat: (async (messages: never) => {
          seen.push({ messages: messages as never });
          return (script.shift() ?? textTurn("done")) as never;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m19", "Look at the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      expect(seen.length).toBeGreaterThanOrEqual(4);
      expect(seen[0].messages[seen[0].messages.length - 1].images).toBeUndefined();
      const first = seen[1].messages[seen[1].messages.length - 1];
      expect(dimsOf(first.images?.[0] as string)).toEqual({ width: 400, height: 300 });
      for (const call of seen.slice(2, 4)) {
        const last = call.messages[call.messages.length - 1];
        expect(dimsOf(last.images?.[0] as string)).toEqual({ width: 200, height: 150 });
      }
    } finally {
      db.close();
    }
  });

  it("second screenshot in a mission warns instead of silently re-shooting", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const inference = scriptedInference([
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("screenshot", {}, "Looking again."),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m20", "Look at the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("now a small thumbnail"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("failure mirror shows when tools keep failing without a plan", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("set_plan", { todos: [] }, "Bad plan one."),
        toolTurn("set_plan", { todos: [] }, "Bad plan two."),
        toolTurn("set_plan", { todos: [] }, "Bad plan three."),
        toolTurn("set_plan", { todos: [] }, "Bad plan four."),
        toolTurn("finish", { status: "stuck", summary: "Tools fail." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m21", "Do the thing");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("of your last") && i.includes("tools failed"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("retries once when the decision announces action without tools", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const inference = scriptedInference([
        textTurn("I will capture the screen."),
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m22", "Capture my screen");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-start")).toBe(true);
      const obs = events.filter((e) => e.type === "observation") as Array<{ tool: string }>;
      expect(obs.some((o) => o.tool === "screenshot")).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("second tool-less reply stands as the conversational answer", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([textTurn("Salut !"), textTurn("NO_ACTION")]);
      inbox(db, "m23", "salut");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-start")).toBe(false);
      const texts = events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);
      expect(texts).toContain("Salut !");
    } finally {
      db.close();
    }
  });

  it("identical narration across turns is announced only once", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const inference = scriptedInference([
        toolTurn("exec", { command: "one" }, "Same words."),
        toolTurn("exec", { command: "two" }, "Same words."),
        toolTurn("finish", { status: "done", summary: "Done." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m24", "Do two things");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const thoughts = events.filter((e) => e.type === "thought").map((e) => (e as { text: string }).text);
      expect(thoughts.filter((t) => t.includes("Same words"))).toHaveLength(1);
      expect(thoughts.some((t) => t.includes("Done"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("delivery mirror shows once a full answer was given without finish", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const long1 = "Summary one. " + "x".repeat(250);
      const long2 = "Summary two. " + "y".repeat(250);
      const inference = scriptedInference([
        toolTurn("exec", { command: "one" }, "Acting."),
        textTurn(long1),
        toolTurn("exec", { command: "two" }, "Acting."),
        textTurn(long2),
        toolTurn("exec", { command: "three" }, "Acting."),
        toolTurn("finish", { status: "done", summary: "Done." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m25", "Do things");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("already delivered a full answer"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("cancel during thinking drops the decided tools immediately", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      let chats = 0;
      let cancelled = false;
      const script = [
        toolTurn("exec", { command: "one" }, "Acting."),
        toolTurn("exec", { command: "two" }, "Acting."),
        toolTurn("finish", { status: "done", summary: "Done." }, "Done."),
      ];
      const inference: InferenceClient = {
        chat: (async () => {
          chats += 1;
          if (chats === 2) cancelled = true;
          return (script.shift() ?? textTurn("done")) as never;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m26", "Do two things");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
        shouldCancel: () => cancelled,
      });
      const obs = events.filter((ev) => ev.type === "observation");
      expect(obs).toHaveLength(1);
      expect(events.some((ev) => ev.type === "mission-interrupted")).toBe(true);
      expect(events.some((ev) => ev.type === "mission-completed")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("screenshot tool also refreshes the stable display path", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const inference = scriptedInference([
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m27", "Look at the screen");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const stable = path.join(process.cwd(), "last-screenshot.png");
      expect(fs.existsSync(stable)).toBe(true);
      expect(fs.readFileSync(stable)).toEqual(tinyPng);
      const obs = events.filter((e) => e.type === "observation") as Array<{ output: string }>;
      expect(obs.some((o) => o.output.includes("last-screenshot.png"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("auto-closes the mission on the second substantial talk without finish", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const first = "Voici la capture de ton \u00e9cran : " + "le bureau avec ses ic\u00f4nes, ".repeat(19) + "et la barre des t\u00e2ches.";
      const second = "Pour r\u00e9sumer ce que tu vois : " + "la fen\u00eatre au centre, ".repeat(19) + "rien de plus.";
      const script: unknown[] = [
        toolTurn("exec", { command: "echo ok" }, "Starting."),
        textTurn(first),
        textTurn(second),
      ];
      let chats = 0;
      let chatsAtCompletion = -1;
      const inference = {
        chat: (async () => {
          chats += 1;
          const next = script.shift();
          if (next === undefined) throw new Error("extra LLM turn after auto-close");
          return next;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      } as InferenceClient;
      inbox(db, "m28", "Describe my screen");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => {
          events.push(e);
          if (e.type === "mission-completed") chatsAtCompletion = chats;
        },
      });
      expect(chatsAtCompletion).toBe(3);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const messages = events
        .filter((e) => e.type === "message")
        .map((e) => (e as { text: string }).text);
      expect(messages).toContain(first);
      expect(messages).toContain(second);
      expect(events.some((e) => e.type === "verify")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("does not auto-close after a single substantial talk", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const delivery = "Voici le r\u00e9sultat complet : " + "tout est en place, ".repeat(29) + "mission accomplie.";
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo ok" }, "Starting."),
        textTurn(delivery),
        toolTurn("finish", { status: "done", summary: "All done." }, "Wrapping up."),
      ]);
      inbox(db, "m29", "Do the thing");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const messages = events
        .filter((e) => e.type === "message")
        .map((e) => (e as { text: string }).text);
      expect(messages).toContain(delivery);
      expect(messages).toContain("All done.");
    } finally {
      db.close();
    }
  });

  it("delivery mirror nudges finish right after a substantial talk", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const delivery = "First full answer. " + "x".repeat(250);
      const inference = scriptedInference([
        toolTurn("exec", { command: "one" }, "Acting."),
        textTurn(delivery),
        toolTurn("finish", { status: "done", summary: "Done." }, "Done."),
      ]);
      inbox(db, "m30", "Do things");
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("do not repeat it"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("re-offers the screenshot once when its first send fails", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const script = [
        toolTurn("screenshot", {}, "Looking."),
        textTurn("recovered"),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
      ];
      const seen: Array<{ messages: Array<{ images?: string[] }> }> = [];
      let calls = 0;
      const inference: InferenceClient = {
        chat: (async (messages: never) => {
          seen.push({ messages: messages as never });
          calls += 1;
          if (calls === 2) throw new Error("transport boom");
          return (script.shift() ?? textTurn("done")) as never;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m31", "Look at the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      expect(seen.length).toBeGreaterThanOrEqual(3);
      const failed = seen[1].messages[seen[1].messages.length - 1];
      const retried = seen[2].messages[seen[2].messages.length - 1];
      expect(failed.images?.[0]?.startsWith("data:image/png;base64,")).toBe(true);
      expect(retried.images?.[0]?.startsWith("data:image/png;base64,")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("screenshot churn mirror fires past five captures", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const inference = scriptedInference([
        toolTurn("screenshot", {}, "One."),
        toolTurn("screenshot", {}, "Two."),
        toolTurn("screenshot", {}, "Three."),
        toolTurn("screenshot", {}, "Four."),
        toolTurn("screenshot", {}, "Five."),
        toolTurn("screenshot", {}, "Six."),
        toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m32", "Look at the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("captures this mission"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("decision nudges cheap first moves over screenshots", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
      const seen: Array<{ messages: Array<{ content?: string }> }> = [];
      const inference: InferenceClient = {
        chat: (async (messages: never) => {
          seen.push({ messages: messages as never });
          return textTurn("All quiet.") as never;
        }) as never,
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      inbox(db, "m33", "Open the browser");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const first = seen[0].messages[seen[0].messages.length - 1].content || "";
      expect(first).toContain("open with exec, inspect or key");
    } finally {
      db.close();
    }
  });

  it("steers screenshot-after-inspect back to the exact list", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        const tinyPng = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          "base64",
        );
        const localStub = {
          exec: async () => ({ stdout: "Google Chrome | Button | 121,888 | 32x32", stderr: "", exitCode: 0 }),
          screenshot: async () => tinyPng,
        };
        const inference = scriptedInference([
          toolTurn("inspect", {}, "Looking."),
          toolTurn("screenshot", {}, "Checking."),
          toolTurn("finish", { status: "done", summary: "Saw it." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m34", "Open the browser");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("already listed exact centers"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("mirrors inspect/exec oscillation with no plan progress", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        let n = 0;
        const localStub = {
          exec: async () => {
            n += 1;
            return { stdout: "Chrome window " + n, stderr: "", exitCode: 0 };
          },
        };
        const inference = scriptedInference([
          toolTurn("inspect", {}, "Looking."),
          toolTurn("exec", { command: "tasklist" }, "Checking."),
          toolTurn("inspect", {}, "Looking."),
          toolTurn("exec", { command: "tasklist /fi status" }, "Checking."),
          toolTurn("inspect", {}, "Looking."),
          toolTurn("exec", { command: "echo open" }, "Checking."),
          toolTurn("finish", { status: "done", summary: "Open." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m35", "Open Chrome on Gmail");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("only alternate between"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("mirrors already-reached states back toward finish", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "chrome.exe", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "tasklist" }, "Chrome est d\u00e9j\u00e0 ouvert, je le mets au premier plan."),
        toolTurn("finish", { status: "done", summary: "Open." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m36", "Open Chrome on Gmail");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("ALREADY reached"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("reminds OS-first verify after the first capture", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
        screenshot: async () => tinyPng,
      };
      const inference = scriptedInference([
        toolTurn("screenshot", {}, "Looking."),
        toolTurn("screenshot", {}, "Verifying."),
        toolTurn("finish", { status: "done", summary: "Seen." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m37", "Check the screen");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("ask the OS what's on screen"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("steers pre-capture turns past the first decision", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "chrome.exe", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("inspect", {}, "Looking."),
        toolTurn("exec", { command: "tasklist" }, "Checking."),
        toolTurn("finish", { status: "done", summary: "On the tab." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m38", "Go to the Gmail tab");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.length).toBeGreaterThan(1);
      expect(inputs.slice(1).some((i) => i.includes("screenshot only to read unknown content"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("reaches a tab in one chrome_ask call", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        await startFakeChrome(CHROME_PORT, TABS_WITH_GMAIL);
        const localStub = {
          exec: async () => ({ stdout: "RESULT: now on tab: Gmail", stderr: "", exitCode: 0 }),
        };
        const inference = scriptedInference([
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("finish", { status: "done", summary: "On Gmail." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m39", "Go to the Gmail tab");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("now on tab: Inbox - Gmail"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("refuses tasklist re-verification after chrome_ask", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        await startFakeChrome(CHROME_PORT, TABS_WITH_GMAIL);
        const localStub = {
          exec: async (cmd: string) =>
            cmd.includes("tasklist")
              ? { stdout: "chrome.exe", stderr: "", exitCode: 0 }
              : { stdout: "RESULT: now on tab: Gmail", stderr: "", exitCode: 0 },
        };
        const inference = scriptedInference([
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("exec", { command: "tasklist" }, "Verifying."),
          toolTurn("finish", { status: "done", summary: "On Gmail." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m40", "Go to the Gmail tab");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("already verified this — Chrome answered directly"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("allows investigating after chrome_ask reports not-found", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        await startFakeChrome(CHROME_PORT, TABS_NO_GMAIL);
        const localStub = {
          exec: async (cmd: string) =>
            cmd.includes("tasklist")
              ? { stdout: "chrome.exe", stderr: "", exitCode: 0 }
              : { stdout: "RESULT: tab not found for query.", stderr: "", exitCode: 0 },
        };
        const inference = scriptedInference([
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("exec", { command: "tasklist" }, "Investigating."),
          toolTurn("finish", { status: "done", summary: "Not there." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m41", "Go to the Gmail tab");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("already verified this — Chrome answered directly"))).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("mirrors a 3-tool cycle with distinct outputs", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        let n = 0;
        await startFakeChrome(CHROME_PORT, TABS_WITH_GMAIL);
        const localStub = {
          exec: async () => {
            n += 1;
            return { stdout: "fresh output " + n, stderr: "", exitCode: 0 };
          },
        };
        const inference = scriptedInference([
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("inspect", {}, "Looking."),
          toolTurn("exec", { command: "tasklist" }, "Checking."),
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("inspect", {}, "Looking."),
          toolTurn("exec", { command: "echo again" }, "Checking."),
          toolTurn("finish", { status: "done", summary: "On Gmail." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m42", "Go to the Gmail tab");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("repeating the same tool cycle"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("declares the tab missing after two chrome_ask misses", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        await startFakeChrome(CHROME_PORT, TABS_NO_GMAIL);
        const localStub = {
          exec: async () => ({ stdout: "RESULT: tab not found for query.", stderr: "", exitCode: 0 }),
        };
        const inference = scriptedInference([
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
          toolTurn("exec", { command: "tasklist" }, "Checking."),
          toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going again."),
          toolTurn("finish", { status: "done", summary: "Missing." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m43", "Go to the Gmail tab");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: () => {},
        });
        const inputs = db.getRecentTurns(10).map((t) => t.input || "");
        expect(inputs.some((i) => i.includes("the tab does not exist"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("mirrors the done marker back without closing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const events: string[] = [];
      const inference = scriptedInference([
        toolTurn("exec", { command: "wmic logicaldisk" }, "Checking."),
        textTurn("C: 6 Go libres. \u2705"),
        toolTurn("finish", { status: "done", summary: "Stored." }, "Finishing."),
        textTurn("all done"),
      ]);
      inbox(db, "m44", "Check storage");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => {
          events.push(e.type);
        },
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("yet the mission stays open"))).toBe(true);
      expect(events).toContain("mission-completed");
    } finally {
      db.close();
    }
  });

  it("mirrors same-shaped outputs with drifted numbers", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const outs = ["FreeSpace=6470029312 Size=208920006656", "FreeSpace=6467833856 Size=208920006656"];
      const localStub = {
        exec: async () => ({ stdout: outs.shift() ?? "done", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "wmic logicaldisk get FreeSpace,Size" }, "Checking."),
        toolTurn("exec", { command: "wmic logicaldisk list brief" }, "Rechecking."),
        toolTurn("finish", { status: "done", summary: "Stored." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m45", "Check storage");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("only numbers differ"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("stays silent on same-tool repeats", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const thoughts: string[] = [];
      const inference = scriptedInference([
        toolTurn("exec", { command: "a" }, "Checking storage."),
        toolTurn("exec", { command: "b" }, "Rechecking storage."),
        toolTurn("finish", { status: "done", summary: "Stored." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m46", "Check storage");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => {
          if (e.type === "thought") thoughts.push(e.text);
        },
      });
      expect(thoughts).toHaveLength(2);
      expect(thoughts[0]).toContain("Checking storage.");
      expect(thoughts[1]).toContain("Done.");
    } finally {
      db.close();
    }
  });

  it("announces again when the tool changes", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const db = createDatabase(tempDbPath());
      try {
        const localStub = {
          exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
        };
        const thoughts: string[] = [];
        const inference = scriptedInference([
          toolTurn("exec", { command: "tasklist" }, "Checking processes."),
          toolTurn("inspect", {}, "Looking at windows."),
          toolTurn("finish", { status: "done", summary: "Seen." }, "Done."),
          textTurn("all done"),
        ]);
        inbox(db, "m47", "Look around");
        await runAgentLoop({
          identity: testIdentity(),
          config: testConfig(),
          db,
          local: localStub as never,
          inference,
          skills: [],
          onEvent: (e) => {
            if (e.type === "thought") thoughts.push(e.text);
          },
        });
        expect(thoughts.map((t) => t.split("\n")[0])).toEqual(["Checking processes.", "Looking at windows.", "Done."]);
      } finally {
        db.close();
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("skips the thought already streamed as the first decision", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const thoughts: string[] = [];
      const deltas: string[] = [];
      const base = scriptedInference([toolTurn("finish", { status: "done", summary: "On it." }, "Done.")]);
      const streaming = {
        ...base,
        chatStream: (async (_m: unknown, _o: unknown, onDelta: (d: string) => void) => {
          onDelta("Going ");
          onDelta("to Gmail.");
          return toolTurn("exec", { command: "tasklist" }, "Going to Gmail.");
        }) as never,
      };
      inbox(db, "m48", "Go to Gmail");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference: streaming,
        skills: [],
        onEvent: (e) => {
          if (e.type === "thought") thoughts.push(e.text);
          if (e.type === "message-delta") deltas.push(e.delta);
        },
      });
      expect(deltas.join("")).toBe("Going to Gmail.");
      expect(thoughts.some((t) => t.includes("Going to Gmail"))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("mirrors the same question across different formats", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const outs = ["Caption FreeSpace Size\nC: 1 2", "Caption=C:\nFreeSpace=1"];
      const localStub = {
        exec: async () => ({ stdout: outs.shift() ?? "done", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "wmic logicaldisk get FreeSpace,Size" }, "Checking."),
        toolTurn("exec", { command: "wmic logicaldisk list brief" }, "Rechecking."),
        toolTurn("finish", { status: "done", summary: "Stored." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m49", "Check storage");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("same question as above"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("asks Chrome once and hits the tab exactly", async () => {
    const db = createDatabase(tempDbPath());
    try {
      resetFakeChrome();
      await startFakeChrome(CHROME_PORT, TABS_WITH_GMAIL);
      const localStub = {
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
        toolTurn("finish", { status: "done", summary: "On Gmail." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m50", "Go to the Gmail tab");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("now on tab: Inbox - Gmail"))).toBe(true);
      expect(fakeChromeState.activated).toEqual([2]);
    } finally {
      db.close();
    }
  });

  it("steers to finish after Chrome answered, no second chrome_ask", async () => {
    const db = createDatabase(tempDbPath());
    try {
      resetFakeChrome();
      await startFakeChrome(CHROME_PORT, TABS_WITH_GMAIL);
      const localStub = {
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Going."),
        toolTurn("chrome_ask", { action: "activate", query: "gmail" }, "Confirming."),
        toolTurn("finish", { status: "done", summary: "On Gmail." }, "Done."),
        textTurn("all done"),
      ]);
      inbox(db, "m51", "Go to the Gmail tab");
      await runAgentLoop({
        identity: testIdentity(),
        config: testConfig(),
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: () => {},
      });
      const inputs = db.getRecentTurns(10).map((t) => t.input || "");
      expect(inputs.some((i) => i.includes("your next tool is finish"))).toBe(true);
      expect(inputs.some((i) => i.includes("Never call chrome_ask again"))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("isUsefulInspectResult", () => {
  it("accepts only successful listings with elements", () => {
    expect(isUsefulInspectResult("inspect", "Google Chrome | Button | 1,2 | 3x4", true)).toBe(true);
    expect(isUsefulInspectResult("inspect", "ERROR: inspect failed", true)).toBe(false);
    expect(isUsefulInspectResult("inspect", "No named on-screen elements found", true)).toBe(false);
    expect(isUsefulInspectResult("inspect", "Google Chrome | Button | 1,2 | 3x4", false)).toBe(false);
    expect(isUsefulInspectResult("screenshot", "Screenshot saved: x", true)).toBe(false);
  });
});

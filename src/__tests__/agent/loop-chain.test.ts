import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { runAgentLoop } from "../../agent/loop.js";
import type { AgentLoopEvent } from "../../agent/loop-events.js";
import { createDatabase } from "../../state/database.js";
import type { InferenceClient, InferenceResponse } from "../../types.js";

function tempDbPath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "employee-loop-test-")), "test.db");
}

function toolTurn(name: string, args: Record<string, unknown>, thinking: string): InferenceResponse {
  return {
    id: "t",
    model: "fake",
    message: { role: "assistant", content: thinking },
    toolCalls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    finishReason: "tool_calls",
  };
}

function textTurn(text: string): InferenceResponse {
  return {
    id: "t",
    model: "fake",
    message: { role: "assistant", content: text },
    toolCalls: undefined,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    finishReason: "stop",
  };
}

function scriptedInference(script: InferenceResponse[]): InferenceClient {
  return {
    chat: async () => script.shift() ?? textTurn("done"),
    setLowComputeMode: () => {},
    getDefaultModel: () => "fake",
  };
}

describe("runAgentLoop chaining", () => {
  it("chains tools and finishes on a text-only closing turn", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const execCalls: string[] = [];
      const localStub = {
        exec: async (command: string) => {
          execCalls.push(command);
          return { stdout: "exit_code: 0\nstdout: hi", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo one" }, "First action."),
        toolTurn("exec", { command: "echo two" }, "Second action."),
        textTurn("Both echoes ran successfully."),
        textTurn("DONE - both echoes verified in tool output."),
        textTurn("1. Do A\n2. Do B\n3. Do C"), // suggestions call
      ]);
      db.insertInboxMessage({
        id: "m1",
        from: "tester",
        to: "Employee",
        content: "Create two echoes",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(execCalls).toHaveLength(2);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("Both echoes ran");
      expect(events.some((e) => e.type === "suggestions")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("caps post-plan chaining then closes with a summary", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "exit_code: 0\nstdout: hi", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        toolTurn("exec", { command: "echo 2" }, "Two."),
        toolTurn("exec", { command: "echo 3" }, "Three."),
        textTurn("DONE - all three verified."),
        textTurn("Closing summary here."),
        textTurn("1. A\n2. B\n3. C"), // suggestions call
      ]);
      db.insertInboxMessage({
        id: "m3",
        from: "tester",
        to: "Employee",
        content: "Create echoes",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      // 1 plan tool + 2 extra chained tools, then forced honest close.
      expect(execCalls).toBe(3);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("Closing summary");
    } finally {
      db.close();
    }
  });

  it("completes immediately when the agent answers without tools", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "x", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        textTurn("It is blue, obviously."),
        textTurn("1. A\n2. B\n3. C"), // suggestions call
      ]);
      db.insertInboxMessage({
        id: "m4",
        from: "tester",
        to: "Employee",
        content: "the sky is blue",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(execCalls).toBe(0);
      // Agent-first: a tool-less answer is conversational, not a mission.
      expect(events.some((e) => e.type === "mission-start")).toBe(false);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("It is blue");
    } finally {
      db.close();
    }
  });

  it("continues working when the judge rejects the close", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "exit_code: 0\nstdout: hi", stderr: "", exitCode: 0 };
        },
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        textTurn("Claiming done early."),
        textTurn("CONTINUE - no proof quoted."),
        toolTurn("exec", { command: "echo 2" }, "Verifying."),
        textTurn("Now truly done."),
        textTurn("DONE - verified in output."),
        textTurn("1. A\n2. B\n3. C"), // suggestions call
      ]);
      db.insertInboxMessage({
        id: "m5",
        from: "tester",
        to: "Employee",
        content: "Create echoes",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(execCalls).toBe(2);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("Now truly done");
    } finally {
      db.close();
    }
  });

  it("stops after 5 text turns without tool progress", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "exit_code: 0\nstdout: hi", stderr: "", exitCode: 0 };
        },
      };
      const script = [toolTurn("exec", { command: "echo 1" }, "One.")];
      for (let i = 0; i < 5; i++) {
        script.push(textTurn("Still thinking " + i + "."));
        script.push(textTurn("CONTINUE - keep going."));
      }
      script.push(textTurn("1. A\n2. B\n3. C")); // suggestions call
      const inference = scriptedInference(script);
      db.insertInboxMessage({
        id: "m6",
        from: "tester",
        to: "Employee",
        content: "Create echoes",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(execCalls).toBe(1);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("stalled");
    } finally {
      db.close();
    }
  });

  it("never completes when tools keep failing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      let execCalls = 0;
      const localStub = {
        exec: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "boom", exitCode: 1 };
        },
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "fail" }, "Trying."),
        ...Array.from({ length: 49 }, () =>
          toolTurn("exec", { command: "fail" }, "Again."),
        ),
        textTurn("1. A\n2. B\n3. C"), // suggestions call
      ]);
      db.insertInboxMessage({
        id: "m2",
        from: "tester",
        to: "Employee",
        content: "Create the thing",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(execCalls).toBe(50);
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      expect(events.some((e) => e.type === "task-completed")).toBe(false);
      const failMsg = events.find((e) => e.type === "message");
      expect(failMsg?.type === "message" ? failMsg.text : "").toContain("unfinished tasks");
    } finally {
      db.close();
    }
  });

  it("nudges the agent to write after 3 inspection-only execs", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const seenInputs: string[] = [];
      const localStub = {
        exec: async () => ({ stdout: "empty", stderr: "", exitCode: 0 }),
      };
      // "analyze" missions get a 3-task plan, so no close gate fires mid-run.
      const script = [
        toolTurn("exec", { command: "ls -la /tmp/work" }, "Looking."),
        toolTurn("exec", { command: "find /tmp/work -type f" }, "Looking again."),
        toolTurn("exec", { command: "ls /tmp/work && node --version" }, "Looking a third time."),
        textTurn("DONE - verified by tool output."),
        textTurn("DONE - judge agrees."),
        textTurn("1. A\n2. B\n3. C"),
      ];
      const inference: InferenceClient = {
        chat: async (messages) => {
          seenInputs.push(messages.map((m) => String(m.content)).join("\n"));
          return script.shift() ?? textTurn("done");
        },
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      db.insertInboxMessage({
        id: "m7",
        from: "tester",
        to: "Employee",
        content: "analyze and rebuild the work dir",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(seenInputs.some((s) => s.includes("STOP INSPECTING"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("reports NOT verified when turns run out on an unproven plan", async () => {
    const prev = process.env.EMPLOYEE_MAX_TURNS;
    process.env.EMPLOYEE_MAX_TURNS = "3";
    const db = createDatabase(tempDbPath());
    try {
      const localStub = {
        exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }),
      };
      const inference = scriptedInference([
        toolTurn("exec", { command: "echo 1" }, "One."),
        toolTurn("exec", { command: "echo 2" }, "Two."),
        toolTurn("exec", { command: "echo 3" }, "Three."),
        textTurn("CONTINUE - nothing proven yet."),
        textTurn("CONTINUE - still nothing proven."),
        textTurn("1. A\n2. B\n3. C"),
      ]);
      db.insertInboxMessage({
        id: "m8",
        from: "tester",
        to: "Employee",
        content: "Create echoes",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(events.some((e) => e.type === "mission-completed")).toBe(false);
      const msg = events.find((e) => e.type === "message");
      expect(msg?.type === "message" ? msg.text : "").toContain("Mission NOT verified");
      expect(events.some((e) => e.type === "suggestions")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.EMPLOYEE_MAX_TURNS;
      else process.env.EMPLOYEE_MAX_TURNS = prev;
      db.close();
    }
  });

  it("nudges the agent to write after 3 verify-state texts without writing", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const seenInputs: string[] = [];
      const localStub = {
        exec: async () => ({ stdout: "empty", stderr: "", exitCode: 0 }),
      };
      const verifyText = "I'll verify the actual state first, then build what's missing.";
      const script = [
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking."),
        textTurn(verifyText),
        toolTurn("exec", { command: "cd /tmp/work && find . -type f" }, "Looking again."),
        textTurn(verifyText),
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking a third time."),
        textTurn(verifyText),
        textTurn("CONTINUE - keep working."),
        toolTurn("exec", { command: "ls /tmp/work" }, "Final check."),
      ];
      const inference: InferenceClient = {
        chat: async (messages) => {
          seenInputs.push(messages.map((m) => String(m.content)).join("\n"));
          return script.shift() ?? textTurn("done");
        },
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      db.insertInboxMessage({
        id: "m9",
        from: "tester",
        to: "Employee",
        content: "analyze and rebuild the work dir",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(seenInputs.some((s) => s.includes("STOP VERIFYING AND WRITE"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("keeps counting verify texts across empty promises without tools", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const seenInputs: string[] = [];
      const localStub = {
        exec: async () => ({ stdout: "empty", stderr: "", exitCode: 0 }),
      };
      const verifyText = "I'll verify the actual state first, then build what's missing.";
      const script = [
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking."),
        textTurn(verifyText),
        textTurn("I'll create everything now."),
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking again."),
        textTurn(verifyText),
        textTurn(verifyText),
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking a third time."),
        textTurn("DONE - verified by tool output."),
        textTurn("DONE - judge agrees."),
        textTurn("1. A\n2. B\n3. C"),
      ];
      const inference: InferenceClient = {
        chat: async (messages) => {
          seenInputs.push(messages.map((m) => String(m.content)).join("\n"));
          return script.shift() ?? textTurn("done");
        },
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      db.insertInboxMessage({
        id: "m10",
        from: "tester",
        to: "Employee",
        content: "analyze and rebuild the work dir",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(seenInputs.some((s) => s.includes("STOP VERIFYING AND WRITE"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("does not let scaffold busywork reset the inspection streak", async () => {
    const db = createDatabase(tempDbPath());
    try {
      const seenInputs: string[] = [];
      const localStub = {
        exec: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
      };
      const script = [
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking."),
        toolTurn("exec", { command: "mkdir -p /tmp/work/src && ls /tmp/work" }, "Scaffolding."),
        toolTurn("exec", { command: "cd /tmp/work && find . -type f" }, "Looking again."),
        toolTurn("exec", { command: "ls /tmp/work" }, "Looking a third time."),
        textTurn("DONE - verified by tool output."),
        textTurn("DONE - judge agrees."),
        textTurn("1. A\n2. B\n3. C"),
      ];
      const inference: InferenceClient = {
        chat: async (messages) => {
          seenInputs.push(messages.map((m) => String(m.content)).join("\n"));
          return script.shift() ?? textTurn("done");
        },
        setLowComputeMode: () => {},
        getDefaultModel: () => "fake",
      };
      db.insertInboxMessage({
        id: "m11",
        from: "tester",
        to: "Employee",
        content: "analyze and rebuild the work dir",
        signedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const events: AgentLoopEvent[] = [];
      await runAgentLoop({
        identity: { name: "Employee", address: "local", creatorAddress: "local", sandboxId: "test", apiKey: "", createdAt: new Date().toISOString() },
        config: { name: "Employee", genesisPrompt: "x", dbPath: ":memory:" } as never,
        db,
        local: localStub as never,
        inference,
        skills: [],
        onEvent: (e) => events.push(e),
      });
      expect(seenInputs.some((s) => s.includes("STOP INSPECTING"))).toBe(true);
      expect(events.some((e) => e.type === "mission-completed")).toBe(true);
    } finally {
      db.close();
    }
  });
});

import { describe, expect, it } from "vitest";

import { createBuiltinTools, executeTool } from "../../agent/tools.js";

function freshCtx(): Record<string, unknown> & { session?: unknown } {
  return { identity: { sandboxId: "test" }, local: {} } as never;
}

describe("agent-owned mission control tools", () => {
  it("set_plan stores todos and echoes the plan", async () => {
    const tools = createBuiltinTools("test");
    const ctx = freshCtx();
    const res = await executeTool(
      "set_plan",
      { todos: [{ content: "Write engine", status: "in_progress" }, { content: "Run test", status: "pending" }] },
      tools,
      ctx as never,
    );
    expect(res.error || "").toBe("");
    expect(res.result).toContain("Plan updated (2 steps)");
    expect(res.result).toContain("[in_progress] Write engine");
    const session = ctx.session as { todos: Array<{ content: string; status: string }> };
    expect(session.todos).toHaveLength(2);
    expect(session.todos[1]).toEqual({ content: "Run test", status: "pending" });
  });

  it("set_plan never unchecks finished work on rewrite", async () => {
    const tools = createBuiltinTools("test");
    const ctx = freshCtx();
    await executeTool(
      "set_plan",
      { todos: [{ content: "Inventory", status: "completed" }, { content: "Move", status: "pending" }] },
      tools,
      ctx as never,
    );
    const res = await executeTool(
      "set_plan",
      { todos: [{ content: "Inventory", status: "pending" }, { content: "Move", status: "pending" }] },
      tools,
      ctx as never,
    );
    expect(res.error || "").toBe("");
    expect(res.result).toContain("stayed checked");
    const session = ctx.session as { todos: Array<{ content: string; status: string }> };
    expect(session.todos[0]).toEqual({ content: "Inventory", status: "completed" });
  });

  it("set_plan validates and normalizes", async () => {
    const tools = createBuiltinTools("test");
    const empty = await executeTool("set_plan", { todos: [] }, tools, freshCtx() as never);
    expect(empty.error || "").toContain("non-empty");
    const blank = await executeTool(
      "set_plan",
      { todos: [{ content: "  ", status: "pending" }] },
      tools,
      freshCtx() as never,
    );
    expect(blank.error || "").toContain("non-empty content");
    const many = await executeTool(
      "set_plan",
      { todos: Array.from({ length: 21 }, (_, i) => ({ content: `s${i}`, status: "pending" })) },
      tools,
      freshCtx() as never,
    );
    expect(many.error || "").toContain("at most 20");
    const ctx = freshCtx();
    const weird = await executeTool(
      "set_plan",
      { todos: [{ content: "x", status: "whatever" }] },
      tools,
      ctx as never,
    );
    expect(weird.error || "").toBe("");
    expect((ctx.session as { todos: Array<{ status: string }> }).todos[0].status).toBe("pending");
  });

  it("finish stores the declared outcome", async () => {
    const tools = createBuiltinTools("test");
    const ctx = freshCtx();
    const res = await executeTool(
      "finish",
      { status: "done", summary: "All files written and test green." },
      tools,
      ctx as never,
    );
    expect(res.error || "").toBe("");
    expect((ctx.session as { finish: unknown }).finish).toEqual({
      status: "done",
      summary: "All files written and test green.",
    });
    const bad = await executeTool("finish", { status: "maybe", summary: "x" }, tools, freshCtx() as never);
    expect(bad.error || "").toContain('"done" or "stuck"');
    const nosum = await executeTool("finish", { status: "stuck", summary: "  " }, tools, freshCtx() as never);
    expect(nosum.error || "").toContain("non-empty summary");
  });
});

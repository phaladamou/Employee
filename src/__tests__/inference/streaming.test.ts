import { describe, expect, it } from "vitest";

import {
  applyStreamJson,
  createAccumulator,
  extractSsePayloads,
} from "../../inference/streaming.js";

describe("extractSsePayloads", () => {
  it("splits payloads and keeps the partial tail", () => {
    const { payloads, rest } = extractSsePayloads('data: {"a":1}\n\ndata: {"b":2}\n\nda');
    expect(payloads).toEqual(['{"a":1}', '{"b":2}']);
    expect(rest).toBe("da");
  });

  it("skips comments, blanks and [DONE]", () => {
    const { payloads, rest } = extractSsePayloads(': ping\ndata: [DONE]\n\ndata: {"x":1}\n');
    expect(payloads).toEqual(['{"x":1}']);
    expect(rest).toBe("");
  });

  it("handles CRLF line endings", () => {
    const { payloads } = extractSsePayloads('data: {"x":1}\r\n\r\n');
    expect(payloads).toEqual(['{"x":1}']);
  });
});

describe("applyStreamJson", () => {
  it("accumulates content deltas", () => {
    const acc = createAccumulator();
    const d1 = applyStreamJson(acc, { id: "a", model: "m", choices: [{ delta: { content: "Hel" } }] });
    const d2 = applyStreamJson(acc, { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] });
    expect(d1).toBe("Hel");
    expect(d2).toBe("lo");
    expect(acc.content).toBe("Hello");
    expect(acc.finishReason).toBe("stop");
  });

  it("reassembles tool calls across chunks by index", () => {
    const acc = createAccumulator();
    applyStreamJson(acc, {
      choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "exec", arguments: '{"co' } }] } }],
    });
    applyStreamJson(acc, {
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'mmand":"ls"}' } }] } }],
    });
    expect(acc.toolCalls).toHaveLength(1);
    expect(acc.toolCalls[0]).toEqual({ id: "c1", name: "exec", args: '{"command":"ls"}' });
  });

  it("ignores malformed payloads", () => {
    const acc = createAccumulator();
    expect(applyStreamJson(acc, null)).toBe("");
    expect(applyStreamJson(acc, { choices: [] })).toBe("");
    expect(applyStreamJson(acc, { choices: [{ delta: { content: 42 } }] })).toBe("");
    expect(acc.content).toBe("");
  });

  it("surfaces reasoning_content when content is empty (reasoning models)", () => {
    const acc = createAccumulator();
    const d = applyStreamJson(acc, { choices: [{ delta: { reasoning_content: "Je lis le test" } }] });
    expect(d).toBe("Je lis le test");
    expect(acc.content).toBe("Je lis le test");
  });

  it("prefers content but keeps reasoning when both arrive", () => {
    const acc = createAccumulator();
    const d = applyStreamJson(acc, {
      choices: [{ delta: { content: "Voici", reasoning_content: " (réfléchi)" } }],
    });
    expect(d).toBe("Voici (réfléchi)");
    expect(acc.content).toBe("Voici (réfléchi)");
  });
});

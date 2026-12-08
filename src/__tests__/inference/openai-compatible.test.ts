import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpenAICompatibleInference } from "../../inference/openai-compatible.js";
import { createDeepSeekInference } from "../../inference/deepseek.js";
import type { ChatMessage } from "../../types.js";

const MESSAGES: ChatMessage[] = [{ role: "user", content: "hi" }];

function mockFetchOnce(payload: unknown): { url: () => string; init: () => RequestInit } {
  let seenUrl = "";
  let seenInit: RequestInit = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init ?? {};
      return { json: async () => payload } as Response;
    }),
  );
  return { url: () => seenUrl, init: () => seenInit };
}

function openAICompletion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    model: "test-model",
    choices: [
      {
        message: { role: "assistant", content: "hello", ...overrides },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

describe("createOpenAICompatibleInference", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts to baseUrl/chat/completions with bearer auth", async () => {
    const seen = mockFetchOnce(openAICompletion());
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1/",
      defaultModel: "m",
    });

    await client.chat(MESSAGES);

    expect(seen.url()).toBe("https://api.example.com/v1/chat/completions");
    const headers = seen.init().headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer k");
  });

  it("uses the default model unless overridden per call", async () => {
    mockFetchOnce(openAICompletion());
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "default-m",
    });

    await client.chat(MESSAGES);
    const firstBody = JSON.parse(
      (vi.mocked(fetch).mock.calls[0]?.[1] as { body: string }).body,
    ) as { model: string };
    expect(firstBody.model).toBe("default-m");

    await client.chat(MESSAGES, { model: "other-m" });
    const secondBody = JSON.parse(
      (vi.mocked(fetch).mock.calls[1]?.[1] as { body: string }).body,
    ) as { model: string };
    expect(secondBody.model).toBe("other-m");
  });

  it("maps content, tool calls, and usage strictly", async () => {
    mockFetchOnce(
      openAICompletion({
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "exec", arguments: "{}" },
          },
          "garbage-entry",
        ],
      }),
    );
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m",
    });

    const result = await client.chat(MESSAGES);

    expect(result.message).toEqual({ role: "assistant", content: "hello" });
    expect(result.toolCalls).toEqual([
      { id: "c1", type: "function", function: { name: "exec", arguments: "{}" } },
    ]);
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
    expect(result.finishReason).toBe("stop");
  });

  it("degrades to empty content on malformed payloads", async () => {
    mockFetchOnce({ unexpected: true });
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m",
    });

    const result = await client.chat(MESSAGES);

    expect(result.message.content).toBe("");
    expect(result.toolCalls).toBeUndefined();
    expect(result.usage.totalTokens).toBe(0);
  });

  it("exposes the configured default model", () => {
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "my-model",
    });
    expect(client.getDefaultModel()).toBe("my-model");
  });
});

describe("createDeepSeekInference", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("targets DeepSeek with deepseek-chat by default", async () => {
    const seen = mockFetchOnce(openAICompletion());
    const client = createDeepSeekInference("k");

    await client.chat(MESSAGES);

    expect(seen.url()).toBe("https://api.deepseek.com/v1/chat/completions");
    const body = JSON.parse(
      (vi.mocked(fetch).mock.calls[0]?.[1] as { body: string }).body,
    ) as { model: string };
    expect(body.model).toBe("deepseek-chat");
    expect(client.getDefaultModel()).toBe("deepseek-chat");
  });
});

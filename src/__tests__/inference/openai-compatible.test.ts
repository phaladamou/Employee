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

  it("sends attached images as content parts without the sidecar field", async () => {
    const seen = mockFetchOnce(openAICompletion());
    const client = createOpenAICompatibleInference({
      apiKey: "k",
      baseUrl: "https://api.example.com/v1/",
      defaultModel: "m",
    });

    await client.chat([{ role: "user", content: "look", images: ["data:image/png;base64,AAA"] }]);

    const body = JSON.parse(String(seen.init().body));
    expect(body.messages[0].images).toBeUndefined();
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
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

const STREAM_BASE = { apiKey: "k", baseUrl: "https://x.test/v1", defaultModel: "m" };

function hangingFetch(): ReturnType<typeof vi.fn> {
  // Signal-aware hang: mimics real fetch abort semantics.
  return vi.fn(
    (_url: unknown, opts: { signal?: AbortSignal }) =>
      new Promise((_, rej) => {
        opts.signal?.addEventListener("abort", () =>
          rej(new DOMException("The operation timed out.", "TimeoutError")),
        );
      }),
  );
}

describe("chat timeout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails loudly when the provider hangs", async () => {
    const hanging = hangingFetch();
    vi.stubGlobal("fetch", hanging);
    const client = createOpenAICompatibleInference({ ...STREAM_BASE, requestTimeoutMs: 50 });
    await expect(client.chat(MESSAGES)).rejects.toThrow("timed out after 50ms");
    expect(hanging.mock.calls[0][1]).toHaveProperty("signal");
  });
});

describe("chatStream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sseResponse(chunks: string[]): Response {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }

  it("emits content deltas and returns the assembled response", async () => {
    const seen: string[] = [];
    const fetchMock = vi.fn(async () =>
      sseResponse([
        'data: {"id":"s1","model":"m","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = createOpenAICompatibleInference(STREAM_BASE);
    const res = await client.chatStream!([{ role: "user", content: "hi" }], undefined, (d) =>
      seen.push(d),
    );
    expect(seen).toEqual(["Hel", "lo"]);
    expect(res.message.content).toBe("Hello");
    expect(res.finishReason).toBe("stop");
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(body.stream).toBe(true);
  });

  it("fails loudly when the stream stalls", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const client = createOpenAICompatibleInference({ ...STREAM_BASE, requestTimeoutMs: 50 });
    await expect(client.chatStream!([{ role: "user", content: "hi" }], undefined, () => {})).rejects.toThrow(
      "timed out",
    );
  });

  it("surfaces HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const client = createOpenAICompatibleInference(STREAM_BASE);
    await expect(client.chatStream!([{ role: "user", content: "hi" }], undefined, () => {})).rejects.toThrow(
      "HTTP 500",
    );
  });

  it("includes the API error body in stream failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"message":"unknown model"}}', { status: 400 })),
    );
    const client = createOpenAICompatibleInference(STREAM_BASE);
    await expect(client.chatStream!([{ role: "user", content: "hi" }], undefined, () => {})).rejects.toThrow(
      "unknown model",
    );
  });

  it("includes the API error body in plain chat failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })),
    );
    const client = createOpenAICompatibleInference(STREAM_BASE);
    await expect(client.chat([{ role: "user", content: "hi" }])).rejects.toThrow("bad key");
  });
});

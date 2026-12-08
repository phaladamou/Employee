import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpenAICompatibleInference } from "../../inference/openai-compatible.js";

const base = { apiKey: "k", baseUrl: "https://x.test/v1", defaultModel: "m" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chat timeout", () => {
  it("fails loudly when the provider hangs", async () => {
    // Signal-aware hang: mimics real fetch abort semantics.
    const hanging = vi.fn(
      (_url: unknown, opts: { signal?: AbortSignal }) =>
        new Promise((_, rej) => {
          opts.signal?.addEventListener("abort", () =>
            rej(new DOMException("The operation timed out.", "TimeoutError")),
          );
        }),
    );
    vi.stubGlobal("fetch", hanging);
    const client = createOpenAICompatibleInference({ ...base, requestTimeoutMs: 50 });
    await expect(client.chat([{ role: "user", content: "hi" }])).rejects.toThrow(
      "timed out after 50ms",
    );
    expect(hanging.mock.calls[0][1]).toHaveProperty("signal");
  });
});

describe("chatStream", () => {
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
    const client = createOpenAICompatibleInference(base);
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
    const hanging = vi.fn(
      (_url: unknown, opts: { signal?: AbortSignal }) =>
        new Promise((_, rej) => {
          opts.signal?.addEventListener("abort", () =>
            rej(new DOMException("The operation timed out.", "TimeoutError")),
          );
        }),
    );
    vi.stubGlobal("fetch", hanging);
    const client = createOpenAICompatibleInference({ ...base, requestTimeoutMs: 50 });
    await expect(client.chatStream!([{ role: "user", content: "hi" }], undefined, () => {})).rejects.toThrow(
      "timed out",
    );
  });

  it("surfaces HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const client = createOpenAICompatibleInference(base);
    await expect(client.chatStream!([{ role: "user", content: "hi" }], undefined, () => {})).rejects.toThrow(
      "HTTP 500",
    );
  });
});

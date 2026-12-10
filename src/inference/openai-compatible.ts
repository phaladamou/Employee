import type {
  ChatMessage,
  ChatOptions,
  InferenceClient,
  InferenceResponse,
  InferenceToolCall,
} from "../types.js";
import { applyStreamJson, createAccumulator, extractSsePayloads } from "./streaming.js";

export interface OpenAICompatibleConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  /** Per-request timeout in ms (default 90s). Hanging calls fail loudly. */
  readonly requestTimeoutMs?: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

function isAbortError(err: unknown): boolean {
  return (
    (err as { name?: string })?.name === "TimeoutError" ||
    (err as { name?: string })?.name === "AbortError"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asToolCalls(value: unknown): InferenceToolCall[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const calls: InferenceToolCall[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const fn = entry["function"];
    if (
      typeof entry["id"] !== "string" ||
      !isRecord(fn) ||
      typeof fn["name"] !== "string" ||
      typeof fn["arguments"] !== "string"
    ) {
      continue;
    }
    calls.push({
      id: entry["id"],
      type: "function",
      function: { name: fn["name"], arguments: fn["arguments"] },
    });
  }
  return calls.length > 0 ? calls : undefined;
}

/** Wire shape: plain messages pass through; images become content parts. */
function toWireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (!m.images || m.images.length === 0) return m;
    return {
      ...m,
      images: undefined,
      content: [
        { type: "text", text: m.content },
        ...m.images.map((url) => ({ type: "image_url", image_url: { url } })),
      ],
    };
  });
}

/**
 * Chat-completions client for any OpenAI-compatible endpoint
 * (OpenAI, DeepSeek, OpenRouter, Together, Ollama, ...).
 * No `any` anywhere: the wire payload is narrowed before use.
 */
export function createOpenAICompatibleInference(
  config: OpenAICompatibleConfig,
): InferenceClient {
  const { apiKey, baseUrl, defaultModel } = config;
  const endpoint = baseUrl.replace(/\/$/, "") + "/chat/completions";
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return {
    async chat(
      messages: ChatMessage[],
      options?: ChatOptions,
    ): Promise<InferenceResponse> {
      const { model, ...rest } = options ?? {};
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey,
          },
          body: JSON.stringify({
            model: model || defaultModel,
            messages: toWireMessages(messages),
            ...rest,
          }),
          signal: timeoutSignal(timeoutMs),
        });
      } catch (err) {
        if (isAbortError(err)) {
          throw new Error(`Inference request timed out after ${timeoutMs}ms.`);
        }
        throw err;
      }

      if (response.ok === false) {
        const errText =
          typeof response.text === "function" ? await response.text().catch(() => "") : "";
        throw new Error(`Inference request failed: HTTP ${response.status} ${errText.slice(0, 300)}`.trim());
      }

      const data: unknown = await response.json();
      const root: Record<string, unknown> = isRecord(data) ? data : {};
      const choices: unknown = root["choices"];
      const choice: Record<string, unknown> =
        Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : {};
      const message: Record<string, unknown> = isRecord(choice["message"])
        ? choice["message"]
        : {};
      const usage: Record<string, unknown> = isRecord(root["usage"])
        ? root["usage"]
        : {};
      // Reasoning models (e.g. deepseek-reasoner) answer with empty content
      // and put their thinking in reasoning_content: fall back to it so the
      // agent's mind is not lost.
      const content = asString(message["content"], "") || asString(message["reasoning_content"], "");

      return {
        id: asString(root["id"], "inference-" + Date.now().toString()),
        model: asString(root["model"], defaultModel),
        message: { role: "assistant", content },
        toolCalls: asToolCalls(message["tool_calls"]),
        usage: {
          promptTokens: asNumber(usage["prompt_tokens"]),
          completionTokens: asNumber(usage["completion_tokens"]),
          totalTokens:
            asNumber(usage["prompt_tokens"]) +
            asNumber(usage["completion_tokens"]),
        },
        finishReason: asString(choice["finish_reason"], "stop"),
      };
    },

    async chatStream(
      messages: ChatMessage[],
      options: ChatOptions | undefined,
      onContent: (delta: string) => void,
    ): Promise<InferenceResponse> {
      const { model, ...rest } = options ?? {};
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey,
          },
          body: JSON.stringify({
            model: model || defaultModel,
            messages: toWireMessages(messages),
            ...rest,
            stream: true,
          }),
          signal: timeoutSignal(timeoutMs),
        });
      } catch (err) {
        if (isAbortError(err)) {
          throw new Error(`Inference request timed out after ${timeoutMs}ms.`);
        }
        throw err;
      }
      if (response.ok === false) {
        const errText =
          typeof response.text === "function" ? await response.text().catch(() => "") : "";
        throw new Error(`Inference stream failed: HTTP ${response.status} ${errText.slice(0, 300)}`.trim());
      }
      if (!response.body) {
        throw new Error(`Inference stream failed: empty response body (HTTP ${response.status})`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const acc = createAccumulator();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { payloads, rest: tail } = extractSsePayloads(buffer);
          buffer = tail;
          for (const payload of payloads) {
            let json: unknown;
            try {
              json = JSON.parse(payload);
            } catch {
              continue;
            }
            const delta = applyStreamJson(acc, json);
            if (delta !== "") onContent(delta);
          }
        }
      } catch (err) {
        if (isAbortError(err)) {
          throw new Error(`Inference stream stalled: timed out after ${timeoutMs}ms.`);
        }
        throw err;
      }
      const calls: InferenceToolCall[] = acc.toolCalls
        .filter((c) => c.name !== "")
        .map((c, i) => ({
          id: c.id !== "" ? c.id : `stream-call-${i}`,
          type: "function",
          function: { name: c.name, arguments: c.args },
        }));
      return {
        id: acc.id !== "" ? acc.id : "inference-" + Date.now().toString(),
        model: acc.model !== "" ? acc.model : defaultModel,
        message: { role: "assistant", content: acc.content },
        toolCalls: calls.length > 0 ? calls : undefined,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: acc.finishReason !== "" ? acc.finishReason : "stop",
      };
    },

    setLowComputeMode(_enabled: boolean): void {
      // No provider-level low-compute switch; kept for the interface.
    },

    getDefaultModel(): string {
      return defaultModel;
    },
  };
}

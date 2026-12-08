import type {
  ChatMessage,
  ChatOptions,
  InferenceClient,
  InferenceResponse,
  InferenceToolCall,
} from "../types.js";

export interface OpenAICompatibleConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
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

  return {
    async chat(
      messages: ChatMessage[],
      options?: ChatOptions,
    ): Promise<InferenceResponse> {
      const { model, ...rest } = options ?? {};
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify({
          model: model || defaultModel,
          messages,
          ...rest,
        }),
      });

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
      const content = asString(message["content"], "");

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

    setLowComputeMode(_enabled: boolean): void {
      // No provider-level low-compute switch; kept for the interface.
    },

    getDefaultModel(): string {
      return defaultModel;
    },
  };
}

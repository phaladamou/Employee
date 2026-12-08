import type { InferenceClient } from "../types.js";
import { createOpenAICompatibleInference } from "./openai-compatible.js";

export function createDeepSeekInference(
  apiKey: string,
  model: string = "deepseek-chat",
): InferenceClient {
  return createOpenAICompatibleInference({
    apiKey,
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: model,
  });
}

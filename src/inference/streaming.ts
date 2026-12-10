/** Pure helpers for OpenAI-compatible SSE chat streams (no network, fully tested). */

export interface StreamToolCall {
  id: string;
  name: string;
  args: string;
}

export interface StreamAccumulator {
  id: string;
  model: string;
  content: string;
  toolCalls: StreamToolCall[];
  finishReason: string;
}

export function createAccumulator(): StreamAccumulator {
  return { id: "", model: "", content: "", toolCalls: [], finishReason: "" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Split a raw stream buffer into complete SSE `data:` payloads.
 * The trailing partial line is returned as `rest` for the next chunk.
 */
export function extractSsePayloads(buffer: string): { payloads: string[]; rest: string } {
  const payloads: string[] = [];
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") continue;
    payloads.push(payload);
  }
  return { payloads, rest };
}

/**
 * Fold one parsed stream payload into the accumulator.
 * Returns the content delta ("" when the payload carried none).
 */
export function applyStreamJson(acc: StreamAccumulator, json: unknown): string {
  if (!isRecord(json)) return "";
  if (acc.id === "") acc.id = asString(json["id"]);
  if (acc.model === "") acc.model = asString(json["model"]);
  const choices = json["choices"];
  if (!Array.isArray(choices) || !isRecord(choices[0])) return "";
  const choice = choices[0];
  const finish = asString(choice["finish_reason"]);
  if (finish !== "") acc.finishReason = finish;
  const delta = choice["delta"];
  if (!isRecord(delta)) return "";
  let emitted = "";
  const content = delta["content"];
  if (typeof content === "string" && content !== "") {
    acc.content += content;
    emitted = content;
  }
  // Reasoning models (e.g. deepseek-reasoner) stream their thinking in
  // reasoning_content while content stays empty: surface it, else the
  // agent's mind is invisible (no live text, no persisted thinking).
  const reasoning = delta["reasoning_content"];
  if (typeof reasoning === "string" && reasoning !== "") {
    acc.content += reasoning;
    emitted += reasoning;
  }
  const toolCalls = delta["tool_calls"];
  if (Array.isArray(toolCalls)) {
    for (const entry of toolCalls) {
      if (!isRecord(entry)) continue;
      const index = typeof entry["index"] === "number" ? entry["index"] : acc.toolCalls.length;
      let slot = acc.toolCalls[index];
      if (!slot) {
        slot = { id: "", name: "", args: "" };
        acc.toolCalls[index] = slot;
      }
      const id = asString(entry["id"]);
      if (id !== "") slot.id = id;
      const fn = entry["function"];
      if (isRecord(fn)) {
        const name = asString(fn["name"]);
        if (name !== "") slot.name = name;
        const args = asString(fn["arguments"]);
        if (args !== "") slot.args += args;
      }
    }
  }
  return emitted;
}

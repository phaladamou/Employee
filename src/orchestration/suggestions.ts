import type { ChatMessage, InferenceClient } from "../types.js";

export const MAX_SUGGESTIONS = 3;

/** Extract up to MAX_SUGGESTIONS items from a numbered or dashed list. */
export function parseSuggestions(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const cleaned = line
      .replace(/^\s*(?:\d+[.)]\s*|[-*•]\s+)/, "")
      .trim();
    if (cleaned === "") continue;
    out.push(cleaned.slice(0, 200));
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

export function buildSuggestionsPrompt(
  mission: string,
  outcome: "completed" | "unfinished",
  lastResults: string[],
): string {
  const results =
    lastResults.length > 0 ? lastResults.map((r) => `- ${r.slice(0, 300)}`).join("\n") : "(no tool output)";
  return (
    `A mission just ${outcome === "completed" ? "completed" : "ended without completing"}. ` +
    `Mission: ${mission.slice(0, 500)}\nRecent results:\n${results}\n\n` +
    `Reply with exactly ${MAX_SUGGESTIONS} short follow-up actions the operator could ask for next, ` +
    `as a numbered list, one per line, no preamble. Same language as the mission.`
  );
}

/** One cheap LLM call (no tools) producing follow-up suggestions. Never throws. */
export async function generateFollowUps(
  inference: InferenceClient,
  mission: string,
  outcome: "completed" | "unfinished",
  lastResults: string[],
): Promise<string[]> {
  try {
    const messages: ChatMessage[] = [
      { role: "user", content: buildSuggestionsPrompt(mission, outcome, lastResults) },
    ];
    const res = await inference.chat(messages);
    const text =
      (res as { message?: { content?: string }; content?: string }).message?.content ??
      (res as { content?: string }).content ??
      "";
    return parseSuggestions(text);
  } catch {
    return [];
  }
}

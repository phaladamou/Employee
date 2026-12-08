import type { ChatMessage, InferenceClient } from "../types.js";
import { truncateText } from "../agent/truncate.js";

export const MAX_SUGGESTIONS = 3;

/**
 * Tools that answer with an explicit capability error (no backend) or are
 * stub-blocked: suggesting them would lead the operator into a dead end.
 */
export const UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set([
  "expose_port",
  "remove_port",
  "create_sandbox",
  "list_sandboxes",
  "search_domains",
  "manage_dns",
  "register_domain",
  "edit_own_file",
]);

export function availableCapabilities(names: string[]): string[] {
  return names.filter((n) => !UNAVAILABLE_TOOLS.has(n));
}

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
  reply?: string,
  capabilities?: string[],
): string {
  const results =
    lastResults.length > 0 ? lastResults.map((r) => `- ${r.slice(0, 300)}`).join("\n") : "(no tool output)";
  const answer = reply && reply.trim() !== "" ? reply.slice(0, 800) : "(no answer yet)";
  const canDo =
    capabilities && capabilities.length > 0
      ? capabilities.slice(0, 40).join(", ")
      : "(unknown capabilities)";
  return (
    `A turn just ${outcome === "completed" ? "completed" : "ended without completing"}. ` +
    `Operator asked: ${mission.slice(0, 500)}\n` +
    `Agent answered: ${answer}\n` +
    `Recent tool results:\n${results}\n` +
    `Things the agent can actually do: ${canDo}\n\n` +
    `Reply with exactly ${MAX_SUGGESTIONS} short follow-up actions the operator could ask for next ` +
    `to continue this conversation naturally, each one directly tied to what was asked and answered ` +
    `AND feasible with the agent's real abilities above (never suggest the impossible), ` +
    `as a numbered list, one per line, no preamble. Same language as the mission.`
  );
}

/**
 * One cheap LLM call (no tools) summarizing what was accomplished, used as
 * the closing answer when turns run out on a finished plan. Never throws.
 */
export function buildClosingPrompt(mission: string, lastResults: string[]): string {
  const results =
    lastResults.length > 0 ? lastResults.map((r) => `- ${r.slice(0, 300)}`).join("\n") : "(no tool output)";
  return (
    `Mission: ${mission.slice(0, 500)}\nRecent tool results:\n${results}\n\n` +
    `Summarize what was accomplished in 1-2 short sentences, same language as the mission. Plain text, no preamble. ` +
    `If the results show the task could not be done (blocked by a missing key, credential, or backend), say that plainly instead of describing unrelated actions.`
  );
}

export async function generateClosingSummary(
  inference: InferenceClient,
  mission: string,
  lastResults: string[],
): Promise<string> {
  try {
    const messages: ChatMessage[] = [
      { role: "user", content: buildClosingPrompt(mission, lastResults) },
    ];
    const res = await inference.chat(messages);
    const text =
      (res as { message?: { content?: string }; content?: string }).message?.content ??
      (res as { content?: string }).content ??
      "";
    return truncateText(text, 2000);
  } catch {
    return "";
  }
}

/** One cheap LLM call (no tools) producing follow-up suggestions. Never throws. */
export async function generateFollowUps(
  inference: InferenceClient,
  mission: string,
  outcome: "completed" | "unfinished",
  lastResults: string[],
  reply?: string,
  capabilities?: string[],
): Promise<string[]> {
  try {
    const feasible = capabilities ? availableCapabilities(capabilities) : undefined;
    const messages: ChatMessage[] = [
      { role: "user", content: buildSuggestionsPrompt(mission, outcome, lastResults, reply, feasible) },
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

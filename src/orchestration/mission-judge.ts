import type { ChatMessage, InferenceClient } from "../types.js";

export type MissionVerdict = "done" | "continue";

export function parseJudgeVerdict(text: string): MissionVerdict {
  const t = text.trim();
  if (/^done\b/i.test(t)) return "done";
  if (/^continue\b/i.test(t)) return "continue";
  return "continue";
}

export function buildJudgePrompt(mission: string, results: string[], reply: string): string {
  const shown = results.length > 0 ? results.map((r) => "- " + r.slice(0, 500)).join("\n") : "(no tool results)";
  return (
    "Mission goal: " + mission + "\n\n" +
    "Tool results so far:\n" + shown + "\n\n" +
    "Agent's latest reply: " + reply.slice(0, 1500) + "\n\n" +
    "Question: is EVERY deliverable of the mission goal proven by the tool results above? " +
    "Reply with exactly one word first: DONE (all proven) or CONTINUE (something missing), then one sentence explaining. " +
    "If the agent only narrated intent (\"I will create...\") without tool proof, reply CONTINUE."
  );
}

export async function judgeMissionDone(
  inference: InferenceClient,
  mission: string,
  results: string[],
  reply: string,
): Promise<{ verdict: MissionVerdict; reason: string }> {
  const messages: ChatMessage[] = [{ role: "user", content: buildJudgePrompt(mission, results, reply) }];
  const res = await inference.chat(messages);
  const text = res.message?.content || "";
  return { verdict: parseJudgeVerdict(text), reason: text.trim().slice(0, 300) };
}

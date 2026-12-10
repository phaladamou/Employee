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
    "Reply DONE only if you can quote tool output proving EACH deliverable; " +
    "if the agent only narrated intent (\"I will create...\") without tool proof, reply CONTINUE."
  );
}

export function extractArtifactPaths(mission: string): string[] {
  const found = new Set<string>();
  const re = /(^|[\s"'(`])(\/(?:[\w.\-~][\w.\-/~]*))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(mission)) !== null) {
    const p = m[2].replace(/[.,;:!?)]+$/, "");
    if (p.length > 1) found.add(p);
    if (found.size >= 10) break;
  }
  return [...found];
}

export function buildArtifactCheckCommand(paths: string[]): string {
  return paths
    .map((p) => {
      const q = "'" + p.replace(/'/g, "'\\''") + "'";
      return (
        `if [ -e ${q} ]; then ` +
        `if [ -d ${q} ]; then [ -n "$(find ${q} -type f | head -1)" ] && echo "OK ${p}" || echo "EMPTY ${p}"; ` +
        `else echo "OK ${p}"; fi; else echo "MISSING ${p}"; fi;`
      );
    })
    .join(" ");
}

export function parseArtifactCheck(output: string): { missing: string[]; empty: string[] } {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (t.startsWith("MISSING ")) missing.push(t.slice(8));
    else if (t.startsWith("EMPTY ")) empty.push(t.slice(6));
  }
  return { missing, empty };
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

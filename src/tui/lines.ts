import type { AgentLoopEvent } from "../agent/loop-events.js";

export type ChatLineKind =
  | "user"
  | "agent"
  | "thought"
  | "tool"
  | "obs-ok"
  | "obs-fail"
  | "info"
  | "error"
  | "success";

export interface ChatLine {
  id: string;
  kind: ChatLineKind;
  text: string;
}

let lineCounter = 0;

export function makeLine(kind: ChatLineKind, text: string): ChatLine {
  lineCounter += 1;
  return { id: `line-${Date.now().toString(36)}-${lineCounter}`, kind, text };
}

function shortArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** First non-empty lines of a tool output for display (pure, tested). */
export function previewLines(text: string, maxLines: number, maxChars = 140): { lines: string[]; truncated: boolean } {
  const all = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const lines = all.slice(0, maxLines).map((l) => (l.length > maxChars ? l.slice(0, maxChars) + "…" : l));
  return { lines, truncated: all.length > maxLines };
}

/** Map one loop event to zero or more chat lines (pure, tested). */
export function eventToLines(event: AgentLoopEvent): ChatLine[] {
  switch (event.type) {
    case "mission-start":
      if (event.planTasks.length === 0) return [makeLine("info", "Mission started")];
      return [
        makeLine("info", `Mission started (${event.planTasks.length} task${event.planTasks.length === 1 ? "" : "s"})`),
        ...event.planTasks.slice(0, 5).map((t) => makeLine("info", `  • ${t.slice(0, 120)}`)),
      ];
    case "todos":
      // Live plan area, not history: the App renders it in place.
      return [];
    case "verify":
      return [makeLine("info", event.text)];
    case "thought":
      return [makeLine("thought", event.text)];
    case "tool":
      return [makeLine("tool", `${event.name} ${shortArgs(event.args)}`)];
    case "observation": {
      const first = event.output.split("\n").slice(0, 6).join("\n");
      const suffix = event.output.includes("\n") && event.output.split("\n").length > 6 ? "\n…" : "";
      return [
        makeLine(
          event.success ? "obs-ok" : "obs-fail",
          `${event.success ? "✓" : "✗"} ${event.tool} (${event.durationMs}ms)\n${first}${suffix}`,
        ),
      ];
    }
    case "task-completed":
      return [makeLine("success", `Task done: ${event.description.slice(0, 140)}`)];
    case "mission-completed":
      return [makeLine("success", "Mission completed.")];
    case "mission-interrupted":
      return [makeLine("info", "Mission interrupted.")];
    case "message":
      return [makeLine("agent", event.text)];
    case "message-delta":
      // Deltas feed the live bubble; no chat lines.
      return [];
    case "error":
      return [makeLine("error", `Error: ${event.message}`)];
    case "state":
    case "suggestions":
      return [];
  }
}

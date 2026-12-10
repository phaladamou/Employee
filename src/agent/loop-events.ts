/** Events emitted by the agent loop for UI layers (TUI, web, ...). */

export interface TodoItem {
  content: string;
  status: string;
}

export type AgentLoopEvent =
  | { type: "state"; state: string }
  | { type: "mission-start"; mission: string; planTasks: string[] }
  | { type: "thought"; text: string }
  | { type: "tool"; name: string; args: Record<string, unknown> }
  | { type: "observation"; tool: string; success: boolean; output: string; durationMs: number }
  | { type: "task-completed"; description: string }
  | { type: "mission-completed" }
  | { type: "mission-interrupted" }
  | { type: "suggestions"; items: string[] }
  | { type: "todos"; items: TodoItem[] }
  | { type: "verify"; text: string }
  | { type: "message"; text: string }
  | { type: "message-delta"; delta: string }
  | { type: "error"; message: string };

export type AgentLoopEventHandler = (event: AgentLoopEvent) => void;

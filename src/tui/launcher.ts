/** One way to start the TUI, shared by employee-tui (new) and employee resume. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";

import { StructuredLogger } from "../observability/logger.js";
import { checkCapabilities, formatMissingCapabilities } from "../config/capabilities.js";
import type { AgentTurn } from "../types.js";
import { acquireSessionLock } from "../session/store.js";
import { buildTuiContext, cancelMission, submitMission } from "./bridge.js";
import { App, type TuiRunner } from "./App.js";
import { makeLine, type ChatLine } from "./lines.js";

/** Replay past turns as chat lines: user asks, agent replies and deliveries. */
export function turnsToLines(turns: AgentTurn[]): ChatLine[] {
  const out: ChatLine[] = [];
  for (const turn of turns) {
    if (turn.inputSource === "inbox") {
      const input = (turn.input || "")
        .replace(/^\[Message from [^\]]+\]:\s*/, "")
        .trim();
      if (input !== "") out.push(makeLine("user", input.slice(0, 2000)));
      const thinking = (turn.thinking || "").trim();
      if (thinking !== "") out.push(makeLine("agent", thinking.slice(0, 2000)));
    } else if (
      (turn.input || "").includes("Last tool result (finish, ok)") &&
      (turn.thinking || "").trim() !== ""
    ) {
      out.push(makeLine("agent", (turn.thinking || "").trim().slice(0, 2000)));
    }
  }
  return out.slice(-300);
}

export interface StartTuiOptions {
  dbPath: string;
  resumed: boolean;
}

/** Where missions live: ./workspace under a persistent checkout, or the
 *  launch directory for ephemeral installs (npx/global live in node_modules). */
export function workspaceForRoot(root: string): string | null {
  if (root.includes("node_modules")) return null;
  return path.join(root, "workspace");
}

/** Move into the mission workspace (created if needed). One folder: the
 *  program lives around it, missions land inside it, never in the code. */
export function enterWorkspace(
  root: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
): string {
  const target = workspaceForRoot(root) ?? process.cwd();
  fs.mkdirSync(target, { recursive: true });
  process.chdir(target);
  return target;
}

export async function startTui(opts: StartTuiOptions): Promise<void> {
  enterWorkspace();
  // The TUI owns the screen: silence every log line from the engine.
  StructuredLogger.setSink(() => {});
  const agentName = process.env.EMPLOYEE_NAME || "Employee";
  const apiKey = process.env.EMPLOYEE_API_KEY || "";
  const baseUrl = process.env.EMPLOYEE_BASE_URL || "https://api.deepseek.com/v1";
  const model = process.env.EMPLOYEE_MODEL || "deepseek-chat";

  const tui = buildTuiContext({
    dbPath: opts.dbPath,
    agentName,
    mandate: process.env.EMPLOYEE_MANDATE,
    apiKey,
    baseUrl,
    model,
  });
  const initialLines = opts.resumed ? turnsToLines(tui.db.getRecentTurns(1000)) : [];

  const runner: TuiRunner = {
    submitMission: (mission, onEvent) => submitMission(tui, mission, onEvent),
    cancelMission: () => cancelMission(tui),
  };

  for (const line of formatMissingCapabilities(checkCapabilities())) {
    process.stderr.write(`${line}\n`);
  }

  const lock = acquireSessionLock(opts.dbPath);
  const shutdown = () => {
    lock.release();
    try {
      tui.db.close();
    } catch {
      // Best-effort close.
    }
  };
  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });

  const app = render(
    React.createElement(App, {
      runner,
      agentName,
      connectionLabel: `${model} @ ${baseUrl}`,
      debugKeys: process.env.EMPLOYEE_TUI_DEBUG === "1",
      initialLines,
    }),
    // Ctrl+C is ours: stop the running mission, or quit when idle.
    { exitOnCtrlC: false },
  );
  await app.waitUntilExit();
  shutdown();
}

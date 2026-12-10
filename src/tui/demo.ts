/** Scripted color showcase: `employee-tui --demo` paints every UI color
 *  (steps, diamonds, paths, plan, suggestions) with no API key, so the
 *  palette can be judged live in a real terminal. */
import React from "react";
import { render } from "ink";

import { StructuredLogger } from "../observability/logger.js";
import type { AgentLoopEventHandler } from "../agent/loop-events.js";
import { App, type TuiRunner } from "./App.js";

export const DEMO_MISSION = "Montre-moi les couleurs : explore /tmp/demo et liste les fichiers.";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Plays the showcase through the real App event path (pause injectable for tests). */
export async function playDemoScript(
  onEvent: AgentLoopEventHandler,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  await pause(600);
  const deltas = ["Compris", " — ", "j'explore ", "/tmp/demo", " et je liste tout."];
  for (const delta of deltas) {
    onEvent({ type: "message-delta", delta });
    await pause(120);
  }
  onEvent({ type: "message", text: "Compris — j'explore /tmp/demo et je liste tout." });
  await pause(500);
  onEvent({ type: "thought", text: "J'explore /tmp/demo pour voir ce qu'il contient." });
  await pause(400);
  onEvent({ type: "tool", name: "exec", args: { command: "ls -R /tmp/demo" } });
  await pause(700);
  onEvent({ type: "observation", tool: "exec", success: true, output: "notes.txt\nphoto.png", durationMs: 12 });
  await pause(400);
  onEvent({ type: "thought", text: "2 fichiers trouvés, je lis /tmp/demo/notes.txt pour vérifier." });
  await pause(400);
  onEvent({ type: "tool", name: "read_file", args: { path: "/tmp/demo/missing.txt" } });
  await pause(700);
  onEvent({ type: "observation", tool: "read_file", success: false, output: "No such file: /tmp/demo/missing.txt", durationMs: 8 });
  await pause(400);
  onEvent({
    type: "todos",
    items: [
      { content: "Explorer /tmp/demo", status: "completed" },
      { content: "Lister les fichiers", status: "completed" },
      { content: "Lire les notes", status: "in_progress" },
    ],
  });
  await pause(600);
  onEvent({
    type: "message",
    text: "Terminé : 2 fichiers dans /tmp/demo.\n- /tmp/demo/notes.txt : les notes du jour\n- /tmp/demo/photo.png : la capture\nDétail complet dans /tmp/demo/notes.txt.",
  });
  await pause(400);
  onEvent({ type: "mission-completed" });
  onEvent({ type: "verify", text: "Vérification: 1 livrable(s) nommé(s) présent(s)." });
  await pause(300);
  onEvent({ type: "suggestions", items: ["Affiche /tmp/demo/notes.txt pour vérifier", "Relance avec plus de détails"] });
}

export async function startDemo(): Promise<void> {
  StructuredLogger.setSink(() => {});
  const runner: TuiRunner = {
    submitMission: async (_mission, onEvent) => {
      await playDemoScript(onEvent);
    },
    cancelMission: () => {},
  };
  const app = render(
    React.createElement(App, {
      runner,
      agentName: "Employee",
      connectionLabel: "démo locale (aucune clé requise)",
      autoMission: DEMO_MISSION,
    }),
    { exitOnCtrlC: false },
  );
  await app.waitUntilExit();
}

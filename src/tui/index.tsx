#!/usr/bin/env node
import "./load-env.js";

import { createSession } from "../session/store.js";
import { startDemo } from "./demo.js";
import { startTui } from "./launcher.js";

function fail(err: unknown): void {
  process.stderr.write(`TUI failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

/** employee-tui: always a brand-new session with fresh memory. */
if (process.argv.includes("--demo")) {
  startDemo().catch(fail);
} else {
  const { dbPath } = createSession();
  startTui({ dbPath, resumed: false }).catch(fail);
}

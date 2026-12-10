#!/usr/bin/env node
import "./load-env.js";

import { createSession } from "../session/store.js";
import { startTui } from "./launcher.js";

/** employee-tui: always a brand-new session with fresh memory. */
const { dbPath } = createSession();
startTui({ dbPath, resumed: false }).catch((err: unknown) => {
  process.stderr.write(`TUI failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

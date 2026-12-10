#!/usr/bin/env node
import "./load-env.js";
import os from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink";

import { StructuredLogger } from "../observability/logger.js";
import { checkCapabilities, formatMissingCapabilities } from "../config/capabilities.js";
import { buildTuiContext, cancelMission, submitMission } from "./bridge.js";
import { App, type TuiRunner } from "./App.js";

// The TUI owns the screen: silence every log line from the engine.
StructuredLogger.setSink(() => {});

const agentName = process.env.EMPLOYEE_NAME || "Employee";
const apiKey = process.env.EMPLOYEE_API_KEY || "";
const baseUrl = process.env.EMPLOYEE_BASE_URL || "https://api.deepseek.com/v1";
const model = process.env.EMPLOYEE_MODEL || "deepseek-chat";
const dbPath = path.join(os.homedir(), ".employee", "tui.db");

const tui = buildTuiContext({ dbPath, agentName, apiKey, baseUrl, model });

const runner: TuiRunner = {
  submitMission: (mission, onEvent) => submitMission(tui, mission, onEvent),
  cancelMission: () => cancelMission(tui),
};

for (const line of formatMissingCapabilities(checkCapabilities())) {
  process.stderr.write(`${line}\n`);
}

render(
  <App
    runner={runner}
    agentName={agentName}
    connectionLabel={`${model} @ ${baseUrl}`}
    debugKeys={process.env.EMPLOYEE_TUI_DEBUG === "1"}
  />,
  // Ctrl+C is ours: stop the running mission, or quit when idle.
  { exitOnCtrlC: false },
);

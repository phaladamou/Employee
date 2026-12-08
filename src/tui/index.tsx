#!/usr/bin/env node
import "dotenv/config";
import os from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink";

import { StructuredLogger } from "../observability/logger.js";
import { buildTuiContext, submitMission } from "./bridge.js";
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
};

if (!apiKey) {
  process.stderr.write("Warning: EMPLOYEE_API_KEY is not set — missions will fail at inference.\n");
}

render(
  <App
    runner={runner}
    agentName={agentName}
    connectionLabel={`${model} @ ${baseUrl}`}
    debugKeys={process.env.EMPLOYEE_TUI_DEBUG === "1"}
  />,
);

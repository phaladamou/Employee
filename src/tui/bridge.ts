import { ulid } from "ulid";

import type {
  EmployeeConfig,
  EmployeeDatabase,
  EmployeeIdentity,
  InferenceClient,
  Skill,
  localClient,
} from "../types.js";
import type { AgentLoopEventHandler } from "../agent/loop-events.js";
import { runAgentLoop } from "../agent/loop.js";
import { createDatabase } from "../state/database.js";
import { createOpenAICompatibleInference } from "../inference/openai-compatible.js";
import { createlocalClient } from "../local/local-client.js";

export interface TuiContext {
  identity: EmployeeIdentity;
  config: EmployeeConfig;
  db: EmployeeDatabase;
  local: localClient;
  inference: InferenceClient;
  skills: Skill[];
  /** Per-run cancel flag, replaced on every submitMission. */
  cancelFlag?: { cancelled: boolean };
}

export interface TuiContextOptions {
  dbPath: string;
  agentName: string;
  mandate?: string;
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** Build everything the agent loop needs (same wiring as the demo script). */
export function buildTuiContext(opts: TuiContextOptions): TuiContext {
  const db = createDatabase(opts.dbPath);
  const inference = createOpenAICompatibleInference({
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    defaultModel: opts.model,
  });
  // The factory's structural type predates the localClient interface (writeFile
  // shape differs); the runtime shape is what every tool consumes.
  const local = createlocalClient({
    inferenceBaseUrl: opts.baseUrl,
    inferenceApiKey: opts.apiKey,
  }) as unknown as localClient;
  const identity: EmployeeIdentity = {
    name: opts.agentName,
    address: "local",
    creatorAddress: "local",
    sandboxId: "local",
    apiKey: opts.apiKey,
    createdAt: new Date().toISOString(),
    chainType: "local",
    chainIdentity: { address: "local" },
  };
  const config = {
    name: opts.agentName,
    mandate: opts.mandate,
    genesisPrompt: "",
    inferenceModel: opts.model,
    maxTokensPerTurn: 1000,
    dbPath: opts.dbPath,
  } as unknown as EmployeeConfig;
  return { identity, config, db, local, inference, skills: [] };
}

/** Queue a mission from the operator, then run the loop once. */
export async function submitMission(
  tui: TuiContext,
  mission: string,
  onEvent: AgentLoopEventHandler,
): Promise<void> {
  tui.db.insertInboxMessage({
    id: ulid(),
    from: "operator",
    to: tui.identity.name,
    content: mission,
    signedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  });
  const flag = { cancelled: false };
  tui.cancelFlag = flag;
  await runAgentLoop({
    identity: tui.identity,
    config: tui.config,
    db: tui.db,
    local: tui.local,
    inference: tui.inference,
    skills: tui.skills,
    onEvent,
    shouldCancel: () => flag.cancelled,
  });
}

/** Cooperative cancel (Ctrl+C): the loop lands at the next turn boundary. */
export function cancelMission(tui: TuiContext): void {
  if (tui.cancelFlag) tui.cancelFlag.cancelled = true;
}

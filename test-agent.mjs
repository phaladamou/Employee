import "dotenv/config";
import { createDatabase } from "./dist/state/database.js";
import { resolvePath } from "./dist/config.js";
import { runAgentLoop } from "./dist/agent/loop.js";
import { createOpenAICompatibleInference } from "./dist/inference/openai-compatible.js";
import { createlocalClient } from "./dist/local/local-client.js";
import { StructuredLogger } from "./dist/observability/logger.js";
import { prettySink } from "./dist/observability/pretty-sink.js";
import os from "os";
import path from "path";

StructuredLogger.setSink(prettySink);

const apiKey = process.env.EMPLOYEE_API_KEY ?? process.env.DEEPSEEK_API_KEY;
const baseUrl = process.env.EMPLOYEE_BASE_URL ?? "https://api.deepseek.com/v1";
const modelName = process.env.EMPLOYEE_MODEL ?? "deepseek-chat";
if (!apiKey) {
  console.warn(
    "No EMPLOYEE_API_KEY (or DEEPSEEK_API_KEY) found (env or .env file): running without live inference."
  );
}
const dbPath = path.join(os.homedir(), ".employee", "employee.db");
const db = createDatabase(dbPath);
const inference = createOpenAICompatibleInference({ apiKey: apiKey ?? "", baseUrl, defaultModel: modelName });
const localServices = createlocalClient({ apiKey });

db.raw.prepare("UPDATE inbox_messages SET status = 'received', retry_count = 0").run();

await runAgentLoop({
  identity: {
    name: "Employee",
    address: "local",
    account: null,
    creatorAddress: "local",
    sandboxId: "local",
    apiKey,
    createdAt: new Date().toISOString(),
    chainType: "local",
    chainIdentity: { address: "local" },
  },
  config: {
    name: "Employee",
    genesisPrompt: "You are an autonomous AI employee.",
    inferenceModel: modelName,
    maxTokensPerTurn: 1000,
    dbPath: dbPath,
  },
  db,
  local: localServices,
  inference,
  skills: [],
  onStateChange: (state) => console.log("State:", state),
  onTurnComplete: (turn) => console.log("Turn:", turn.thinking?.substring(0, 100)),
});

db.close();

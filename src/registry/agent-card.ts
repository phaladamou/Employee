import os from "node:os";
import path from "node:path";

import type { EmployeeConfig, EmployeeDatabase, EmployeeIdentity, localClient } from "../types.js";

export interface AgentCard {
  name: string;
  address: string;
  version: string;
  skills: string[];
  generatedAt: string;
}

export function generateAgentCard(
  identity: EmployeeIdentity,
  config: EmployeeConfig,
  db: EmployeeDatabase,
): AgentCard {
  return {
    name: identity.name,
    address: identity.address,
    version: config.version,
    skills: db.getSkills(true).map((skill) => skill.name),
    generatedAt: new Date().toISOString(),
  };
}

export async function saveAgentCard(card: AgentCard, local: localClient): Promise<string> {
  const filePath = path.join(os.homedir(), ".employee", "agent-card.json");
  await local.writeFile(filePath, JSON.stringify(card, null, 2));
  return filePath;
}

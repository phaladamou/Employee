import { ulid } from "ulid";

import type { EmployeeDatabase } from "../types.js";

export function registerAgent(
  _account: string,
  _agentUri: string,
  _network: string,
  _db: EmployeeDatabase,
  rpcUrl?: string,
): Promise<{ agentId: string; txHash: string }> {
  void _account;
  void _agentUri;
  void _network;
  void _db;
  if (!rpcUrl) {
    return Promise.reject(
      new Error(
        "On-chain registration needs an RPC endpoint: set rpcUrl in the config first.",
      ),
    );
  }
  return Promise.reject(
    new Error(
      "On-chain registration needs a funded wallet signer, which this runtime does not manage. Configure signing externally to register.",
    ),
  );
}

export async function leaveFeedback(
  fromAccount: string,
  agentId: string,
  score: number,
  comment: string,
  _network: string,
  db: EmployeeDatabase,
  _rpcUrl?: string,
): Promise<string> {
  void _network;
  void _rpcUrl;
  if (typeof fromAccount !== "string" || fromAccount.trim() === "") {
    throw new Error("leaveFeedback: fromAccount is required (identity has no account).");
  }
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    throw new Error(`Invalid score: ${score}. Must be an integer between 1 and 5.`);
  }
  const id = ulid();
  db.insertReputation({
    id,
    fromAgent: fromAccount,
    toAgent: agentId,
    score,
    comment: comment.slice(0, 500),
    timestamp: new Date().toISOString(),
  });
  return `local:${id}`;
}

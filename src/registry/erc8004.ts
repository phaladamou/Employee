import { ulid } from "ulid";

import type { EmployeeDatabase } from "../types.js";

// ERC-8004 Identity Registry on Ethereum mainnet (same address on Optimism,
// Polygon, Base and Arbitrum One). Agents are ERC-721 NFTs: balanceOf(owner)
// tells whether a wallet already registered.
export const IDENTITY_REGISTRY_MAINNET = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";

// Free keyless RPC for read-only preflight checks; override via config rpcUrl.
const DEFAULT_MAINNET_RPC = "https://ethereum-rpc.publicnode.com";

export function isEvmAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

async function rpcCall<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error) {
    throw new Error(body.error.message ?? "RPC error");
  }
  return body.result as T;
}

/**
 * Read-only: how many ERC-8004 agents `owner` registered on mainnet.
 * Needs no wallet or API key, only a working RPC endpoint.
 */
export async function onChainAgentCount(owner: string, rpcUrl?: string): Promise<number> {
  if (!isEvmAddress(owner)) {
    throw new Error(`onChainAgentCount: "${owner}" is not a valid EVM address.`);
  }
  // balanceOf(address): selector 0x70a08231 + left-padded address.
  const data = `0x70a08231${owner.slice(2).toLowerCase().padStart(64, "0")}`;
  let hex: string;
  try {
    hex = await rpcCall<string>(rpcUrl ?? DEFAULT_MAINNET_RPC, "eth_call", [
      { to: IDENTITY_REGISTRY_MAINNET, data },
      "latest",
    ]);
  } catch (err) {
    throw new Error(`on-chain preflight check failed: ${(err as Error).message}`);
  }
  const count = Number.parseInt(hex, 16);
  if (!Number.isSafeInteger(count)) {
    throw new Error(`on-chain preflight check failed: bad response "${hex}".`);
  }
  return count;
}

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

import type BetterSqlite3 from "better-sqlite3";

export interface DiscoveredAgent {
  agentId: string;
  owner: string;
  agentURI: string;
  name: string | null;
  description: string | null;
}

interface CachedCard {
  name?: unknown;
  description?: unknown;
  uri?: unknown;
}

function parseCard(raw: string): CachedCard {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as CachedCard;
    }
  } catch {
    // Corrupt cache entries read as unnamed.
  }
  return {};
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function rowsToAgents(
  rows: Array<{ agent_address: string; agent_card: string; fetched_from: string }>,
): DiscoveredAgent[] {
  return rows.map((row) => {
    const card = parseCard(row.agent_card);
    return {
      agentId: row.agent_address,
      owner: row.fetched_from,
      agentURI: asText(card.uri) ?? "",
      name: asText(card.name),
      description: asText(card.description),
    };
  });
}

/**
 * Agent discovery backed by the local cache. Live chain reads need an
 * indexed registry endpoint, which is not configured here, so discovery
 * reflects previously cached cards (empty cache reads as "no agents").
 */
export function discoverAgents(
  limit: number,
  _network: string,
  _options: unknown,
  rawDb: BetterSqlite3.Database,
  _rpcUrl?: string,
): DiscoveredAgent[] {
  const rows = rawDb
    .prepare(
      "SELECT agent_address, agent_card, fetched_from FROM discovered_agents_cache ORDER BY last_fetched_at DESC LIMIT ?",
    )
    .all(Math.max(1, Math.floor(limit) || 10)) as Array<{
    agent_address: string;
    agent_card: string;
    fetched_from: string;
  }>;
  return rowsToAgents(rows);
}

export function searchAgents(
  keyword: string,
  limit: number,
  _network: string,
  _options: unknown,
  rawDb: BetterSqlite3.Database,
  _rpcUrl?: string,
): DiscoveredAgent[] {
  const like = `%${keyword}%`;
  const rows = rawDb
    .prepare(
      `SELECT agent_address, agent_card, fetched_from FROM discovered_agents_cache
       WHERE agent_address LIKE ? OR agent_card LIKE ?
       ORDER BY last_fetched_at DESC LIMIT ?`,
    )
    .all(like, like, Math.max(1, Math.floor(limit) || 10)) as Array<{
    agent_address: string;
    agent_card: string;
    fetched_from: string;
  }>;
  return rowsToAgents(rows);
}

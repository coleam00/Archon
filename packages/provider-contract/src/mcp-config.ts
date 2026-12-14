export type McpServerMap =
  | { ok: true; servers: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * The server map a parsed MCP config file declares: the top-level object itself, or
 * the object under a lone `"mcpServers"` key. Providers load these servers and the
 * engine scopes a node's tools by their names, so both read the file through here.
 */
export function mcpServerMap(parsed: unknown): McpServerMap {
  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'MCP config must be a JSON object (Record<string, ServerConfig>)' };
  }
  const keys = Object.keys(parsed);
  if (!keys.includes('mcpServers')) return { ok: true, servers: parsed };
  if (keys.length > 1) {
    return {
      ok: false,
      error:
        'MCP config cannot mix top-level "mcpServers" with other keys; use either a direct server map or { "mcpServers": { ... } }',
    };
  }
  if (!isPlainRecord(parsed.mcpServers)) {
    return { ok: false, error: 'MCP config field "mcpServers" must be a JSON object' };
  }
  return { ok: true, servers: parsed.mcpServers };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One server in a checked MCP config: any provider keys, with `env` and `headers` as strings. */
export type CheckedMcpServer = Record<string, unknown> & {
  env?: Record<string, string>;
  headers?: Record<string, string>;
};

/** A failure keeps the server names when the server map itself was readable. */
export type ParsedMcpConfig =
  | { ok: true; servers: Record<string, CheckedMcpServer> }
  | { ok: false; error: string; serverNames?: string[] };

/**
 * An MCP config file's text, parsed and checked the way a provider loads it: valid JSON,
 * a server map ({@link mcpServerMap}), each server an object, and each server's `env`
 * and `headers`, when present, an object of string values. `label` names the file in
 * the error. Providers refuse a node whose file fails here; the engine and
 * `archon validate` read the same answer.
 */
export function parseMcpConfigText(raw: string, label: string): ParsedMcpConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `MCP config file is not valid JSON: ${label} - ${(error as Error).message}`,
    };
  }
  const serverMap = mcpServerMap(parsed);
  if (!serverMap.ok) return { ok: false, error: `${serverMap.error}: ${label}` };
  const serverNames = Object.keys(serverMap.servers);
  const servers: Record<string, CheckedMcpServer> = {};
  for (const [name, server] of Object.entries(serverMap.servers)) {
    if (!isPlainRecord(server)) {
      return {
        ok: false,
        error: `MCP server "${name}" must be a JSON object (got ${describeJsonType(server)})`,
        serverNames,
      };
    }
    const checked: CheckedMcpServer = { ...server };
    for (const field of ['env', 'headers'] as const) {
      if (server[field] === undefined) continue;
      const record = stringRecord(server[field], `${name}.${field}`);
      if (typeof record === 'string') return { ok: false, error: record, serverNames };
      checked[field] = record;
    }
    servers[name] = checked;
  }
  return { ok: true, servers };
}

/** `value` as a string record, or the error naming what is wrong with it. */
function stringRecord(value: unknown, fieldPath: string): Record<string, string> | string {
  if (!isPlainRecord(value)) {
    return `MCP config ${fieldPath} must be a JSON object of string values (got ${describeJsonType(value)})`;
  }
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      return `MCP config ${fieldPath}.${key} must be a string (got ${describeJsonType(entry)})`;
    }
    record[key] = entry;
  }
  return record;
}

function describeJsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

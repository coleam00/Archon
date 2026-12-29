import { readFile } from 'fs/promises';
import { isAbsolute, resolve } from 'path';
import {
  buildProviderSubprocessEnv,
  type CheckedMcpServer,
  parseMcpConfigText,
  type SendQueryOptions,
} from '@archon/provider-contract';
import { ClassifiedProviderError } from '../shared/failure';

type EnvSource = Record<string, string | undefined>;

export interface LoadedMcpConfig {
  servers: Record<string, unknown>;
  serverNames: string[];
  missingVars: string[];
}

/**
 * Expand $VAR_NAME and ${VAR_NAME} references in a server's `env` and `headers` from
 * the supplied environment source.
 */
function expandEnvVarsInRecord(
  record: Record<string, string>,
  missingVars: string[],
  envSource: EnvSource
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    result[key] = val.replace(
      /\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))/g,
      (_, braced: string | undefined, bare: string | undefined) => {
        const varName = braced ?? bare ?? '';
        const envVal = envSource[varName];
        if (envVal === undefined) {
          missingVars.push(varName);
        }
        return envVal ?? '';
      }
    );
  }
  return result;
}

function expandEnvVars(
  config: Record<string, CheckedMcpServer>,
  envSource: EnvSource
): { expanded: Record<string, CheckedMcpServer>; missingVars: string[] } {
  const expanded: Record<string, CheckedMcpServer> = {};
  const missingVars: string[] = [];
  for (const [serverName, serverConfig] of Object.entries(config)) {
    const server: CheckedMcpServer = { ...serverConfig };
    for (const field of ['env', 'headers'] as const) {
      const record = serverConfig[field];
      if (record !== undefined)
        server[field] = expandEnvVarsInRecord(record, missingVars, envSource);
    }
    expanded[serverName] = server;
  }
  return { expanded, missingVars };
}

/**
 * Load MCP server config from a JSON file and expand its environment variables from the
 * node's own environment, which `buildProviderSubprocessEnv` decides for every provider.
 */
export async function loadMcpConfig(
  mcpPath: string,
  cwd: string,
  requestOptions: Pick<SendQueryOptions, 'env' | 'execContext'>
): Promise<LoadedMcpConfig> {
  const fullPath = isAbsolute(mcpPath) ? mcpPath : resolve(cwd, mcpPath);

  let raw: string;
  try {
    raw = await readFile(fullPath, 'utf-8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      throw new ClassifiedProviderError(
        'misconfigured',
        `MCP config file not found: ${mcpPath} (resolved to ${fullPath})`
      );
    }
    const message = `Failed to read MCP config file: ${mcpPath} - ${e.message}`;
    // A path that names nothing readable is setup; EMFILE, EIO and the like can pass.
    if (e.code === 'EACCES' || e.code === 'EISDIR' || e.code === 'ENOTDIR') {
      throw new ClassifiedProviderError('misconfigured', message);
    }
    throw new Error(message);
  }

  const config = parseMcpConfigText(raw, mcpPath);
  if (!config.ok) throw new ClassifiedProviderError('misconfigured', config.error);
  const { expanded, missingVars } = expandEnvVars(
    config.servers,
    buildProviderSubprocessEnv(requestOptions)
  );
  const serverNames = Object.keys(expanded);
  return { servers: expanded, serverNames, missingVars };
}

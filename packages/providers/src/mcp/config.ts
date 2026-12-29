import { readFile } from 'fs/promises';
import { isAbsolute, resolve } from 'path';
import {
  expandMcpConfigEnv,
  parseMcpConfigText,
  resolveMcpEnvSource,
  type McpEnvRequest,
} from '@archon/provider-contract';
import { ClassifiedProviderError } from '../shared/failure';

export interface LoadedMcpConfig {
  servers: Record<string, unknown>;
  serverNames: string[];
  missingVars: string[];
}

/**
 * Load MCP server config from a JSON file and expand environment variables using
 * the shared contract rule ({@link resolveMcpEnvSource} + {@link expandMcpConfigEnv}).
 */
export async function loadMcpConfig(
  mcpPath: string,
  cwd: string,
  requestOptions?: McpEnvRequest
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
  const envSource = resolveMcpEnvSource(requestOptions);
  const { expanded, missingVars } = expandMcpConfigEnv(config.servers, envSource);
  const serverNames = Object.keys(expanded);
  return { servers: expanded, serverNames, missingVars };
}

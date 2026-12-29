// @archon-test-isolated
/**
 * An MCP file's `$VAR` values come from the node's own environment with every bundled
 * provider that supports `mcp:`. Each harness runs the real provider and reads the server
 * definition it hands to its SDK.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import * as claudeSdk from '@anthropic-ai/claude-agent-sdk';
import { trackTempRoots } from '@archon/paths/test-utils';
import { createProvider as createCodexProvider } from './codex';
import { maintainedDescriptors } from './maintained-descriptors';
import { createFakeAppServer } from './test/codex-app-server-fake';
import type { MessageChunk, SendQueryOptions } from './types';

const SERVER = 'declared';
const claudeQueries: (Options | undefined)[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...claudeSdk,
  query: ({ options }: { options?: Options }) => {
    claudeQueries.push(options);
    return Object.assign(
      (async function* () {
        yield { type: 'result', subtype: 'success', session_id: 'session', is_error: false };
      })(),
      {
        initializationResult: async () => ({}),
        mcpServerStatus: async () => [{ name: SERVER, status: 'connected' }],
        close: () => {},
      }
    );
  },
}));
// Loaded after the mock, so the provider binds the fake `query`.
const { createProvider: createClaudeProvider } = await import('./claude');

interface Observed {
  /** The provider's own server map, as its SDK received it. */
  servers: unknown;
  chunks: MessageChunk[];
}
type Harness = (cwd: string, request: SendQueryOptions) => Promise<Observed>;

const harnesses: Record<string, Harness> = {
  claude: async (cwd, request) => {
    claudeQueries.length = 0;
    const chunks = await Array.fromAsync(
      createClaudeProvider().sendQuery('p', cwd, undefined, request)
    );
    return { servers: claudeQueries[0]?.mcpServers, chunks };
  },
  codex: async (cwd, request) => {
    const server = createFakeAppServer(() => ({
      mcpStatusPages: [[{ name: SERVER, pluginId: null, runtimeStatus: 'connected' }]],
    }));
    const chunks = await Array.fromAsync(
      createCodexProvider(server).sendQuery('p', cwd, undefined, request)
    );
    const started = server.processes[0]?.requests.find(r => r.method === 'thread/start');
    const config = started?.params.config as Record<string, unknown> | undefined;
    return { servers: config?.mcp_servers, chunks };
  },
};

function harnessFor(id: string): Harness {
  const harness = harnesses[id];
  if (!harness) throw new Error(`Provider "${id}" supports mcp: and needs a harness here`);
  return harness;
}

const PROJECT_ONLY = 'ARCHON_MCP_TEST_PROJECT_ONLY';
const BOTH = 'ARCHON_MCP_TEST_BOTH';
const HOST_ONLY = 'ARCHON_MCP_TEST_HOST_ONLY';
const NOWHERE = 'ARCHON_MCP_TEST_NOWHERE';
const VARIABLES = [PROJECT_ONLY, BOTH, HOST_ONLY, NOWHERE];
const projectEnv = { [PROJECT_ONLY]: 'project-only-value', [BOTH]: 'project-both-value' };
const hostEnv = { [BOTH]: 'host-both-value', [HOST_ONLY]: 'host-only-value' };

const trackTempRoot = trackTempRoots();
const savedEnv = { ...process.env };
let cwd: string;

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(async () => {
  cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'mcp-env-conformance-')));
  await writeFile(
    join(cwd, 'mcp.json'),
    JSON.stringify({
      [SERVER]: {
        command: 'mcp-server',
        env: Object.fromEntries(VARIABLES.map(name => [name, `$${name}`])),
      },
    })
  );
  for (const [name, value] of Object.entries({ ...hostEnv, CODEX_HOME: cwd })) setEnv(name, value);
});

afterEach(() => {
  for (const name of [...Object.keys(hostEnv), 'CODEX_HOME']) setEnv(name, savedEnv[name]);
});

async function expectExpansion(
  id: string,
  execContext: SendQueryOptions['execContext'],
  expected: Record<string, string>
): Promise<void> {
  const { servers, chunks } = await harnessFor(id)(cwd, {
    env: projectEnv,
    execContext,
    nodeConfig: { mcp: 'mcp.json' },
  });
  expect(servers).toMatchObject({ [SERVER]: { env: expected } });

  const warnings = chunks.filter(
    chunk => chunk.type === 'warning' && chunk.code?.endsWith('mcp_env_vars_missing')
  );
  expect(warnings).toHaveLength(1);
  const text = JSON.stringify(warnings);
  expect(VARIABLES.filter(name => text.includes(name))).toEqual(
    VARIABLES.filter(name => expected[name] === '')
  );
  for (const value of [...Object.values(projectEnv), ...Object.values(hostEnv)]) {
    expect(text).not.toContain(value);
  }
}

describe('MCP file variables', () => {
  for (const [id, { capabilities }] of Object.entries(maintainedDescriptors)) {
    if (!capabilities.mcp) continue;

    test(`${id} on the host: project env, then Archon's environment`, async () => {
      await expectExpansion(id, undefined, { ...hostEnv, ...projectEnv, [NOWHERE]: '' });
    });

    if (!capabilities.containerExec) continue;

    test(`${id} in a container: project env only`, async () => {
      await expectExpansion(
        id,
        { kind: 'container', containerId: 'c' },
        { ...projectEnv, [HOST_ONLY]: '', [NOWHERE]: '' }
      );
    });
  }
});

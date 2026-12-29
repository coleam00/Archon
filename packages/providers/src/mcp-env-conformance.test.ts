/**
 * Every maintained provider that declares `capabilities.mcp` must expand `$VAR` and
 * `${VAR}` references in a node's MCP config using the same contract rule: project
 * variables beat Archon's environment, Archon's environment fills in the rest on host
 * runs (and never crosses a container boundary), undefined and other-project variables
 * become empty strings with a warning, and no secret value is emitted.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { checkMcpConfigEnv, type ProviderMcpEnvCase } from '@archon/provider-contract/conformance';
import { applyNodeConfig } from './claude/node-config';
import { loadNodeMcpServers } from './codex/turn-params';
import { maintainedDescriptors } from './maintained-descriptors';

type ExpandedServer = { env?: Record<string, string>; headers?: Record<string, string> };

const MCP_ENV_CASES: Record<string, ProviderMcpEnvCase> = {
  claude: {
    name: 'claude',
    run: async ({ mcpPath, cwd, env }) => {
      const options: Options = {};
      const applied = await applyNodeConfig(
        options,
        { nodeId: 'mcp-conformance', mcp: mcpPath },
        cwd,
        {
          env: { ...process.env, ...env },
          includeProject: false,
          includeUser: false,
          isContainer: false,
        },
        async () => ({ installed: [], managed: [] }),
        { env }
      );
      return {
        servers: (options.mcpServers as Record<string, ExpandedServer> | undefined) ?? {},
        chunks: applied.warnings.map(warning => ({ type: 'warning', ...warning })),
      };
    },
  },
  codex: {
    name: 'codex',
    run: async ({ mcpPath, cwd, env }) => {
      const { mcpServers, warnings } = await loadNodeMcpServers(mcpPath, cwd, { env });
      const servers: Record<string, ExpandedServer | undefined> = {};
      for (const [name, raw] of Object.entries(mcpServers ?? {})) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
        const entry = raw as {
          env?: Record<string, string>;
          http_headers?: Record<string, string>;
        };
        servers[name] = { env: entry.env, headers: entry.http_headers };
      }
      return {
        servers,
        chunks: warnings.map(warning => ({ type: 'warning', ...warning })),
      };
    },
  },
};

describe('MCP config env conformance across all mcp-capable providers', () => {
  test('every maintained provider declaring mcp: true is covered', () => {
    const mcpProviders = Object.values(maintainedDescriptors)
      .filter(descriptor => descriptor.capabilities.mcp)
      .map(descriptor => descriptor.id)
      .sort();
    expect(Object.keys(MCP_ENV_CASES).sort()).toEqual(mcpProviders);
  });

  for (const [providerId, mcpCase] of Object.entries(MCP_ENV_CASES)) {
    test(`${providerId} conforms to MCP config env expansion rules`, async () => {
      expect(await checkMcpConfigEnv(mcpCase)).toEqual([]);
    });
  }

  test('container runs exclude host process.env for every mcp-capable provider', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'archon-mcp-container-'));
    const hostKey = 'ARCHON_MCP_CONTAINER_HOST_CANARY';
    const projectKey = 'ARCHON_MCP_CONTAINER_PROJECT_VAR';
    const savedHost = process.env[hostKey];
    const savedProject = process.env[projectKey];
    try {
      process.env[hostKey] = 'host-canary-secret';
      delete process.env[projectKey];
      await writeFile(
        join(tempDir, 'mcp.json'),
        JSON.stringify({
          svc: {
            command: 'node',
            args: ['server.js'],
            env: { HOST: `$${hostKey}`, PROJECT: `$${projectKey}` },
          },
        })
      );
      const containerReq = {
        execContext: { kind: 'container' as const, containerId: 'c1' },
        env: { [projectKey]: 'container-project-secret' },
      };

      const claudeOptions: Options = {};
      const claudeApplied = await applyNodeConfig(
        claudeOptions,
        { nodeId: 'mcp-container', mcp: 'mcp.json' },
        tempDir,
        { env: containerReq.env, includeProject: false, includeUser: false, isContainer: true },
        async () => ({ installed: [], managed: [] }),
        containerReq
      );
      const claudeEnv = (claudeOptions.mcpServers as Record<string, ExpandedServer> | undefined)
        ?.svc?.env;
      expect(claudeEnv).toEqual({ HOST: '', PROJECT: 'container-project-secret' });
      expect(claudeApplied.warnings.map(w => w.message).join('\n')).toContain(hostKey);

      const codexResult = await loadNodeMcpServers('mcp.json', tempDir, containerReq);
      const codexEnv = (
        codexResult.mcpServers as Record<string, { env?: Record<string, string> }> | undefined
      )?.svc?.env;
      expect(codexEnv).toEqual({ HOST: '', PROJECT: 'container-project-secret' });
      expect(codexResult.warnings.map(w => w.message).join('\n')).toContain(hostKey);
    } finally {
      if (savedHost === undefined) delete process.env[hostKey];
      else process.env[hostKey] = savedHost;
      if (savedProject === undefined) delete process.env[projectKey];
      else process.env[projectKey] = savedProject;
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

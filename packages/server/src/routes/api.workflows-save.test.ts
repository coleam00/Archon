// Save and list with the real loader, discovery and validator: only the codebase lookup is
// stubbed. api.workflows.test.ts mocks parsing and discovery, so it cannot see what the
// loader admits.
import { describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearConfigCache } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import type { Codebase } from '@archon/core/schemas/codebase';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { registerWorkflowDefinitionRoutes, registerWorkflowListRoute } from './api.workflows';

registerBuiltinProviders();
setPlatformPolicies([]);
let projectRoot = '';
spyOn(codebaseDb, 'listCodebases').mockImplementation(async () => [
  { default_cwd: projectRoot } as Codebase,
]);

function makeApp(): OpenAPIHono {
  const app = new OpenAPIHono();
  registerWorkflowListRoute(app);
  registerWorkflowDefinitionRoutes(app);
  return app;
}

describe('a provider that is not installed', () => {
  // The same warning `archon validate workflows` gives, however the node names the provider.
  test.each([
    ['named on the node', { provider: 'retired' }],
    ['reached through a tier', { model: 'large' }],
  ])('%s: saves with a warning on the node and is listed', async (_, selector) => {
    const root = await mkdtemp(join(tmpdir(), 'archon-wf-save-'));
    const previousHome = process.env.ARCHON_HOME;
    try {
      projectRoot = join(root, 'project');
      process.env.ARCHON_HOME = join(root, 'home');
      clearConfigCache();
      await mkdir(join(projectRoot, '.archon', 'workflows'), { recursive: true });
      await mkdir(process.env.ARCHON_HOME, { recursive: true });
      await writeFile(
        join(projectRoot, '.archon', 'config.yaml'),
        'assistant: claude\ntiers:\n  large: { provider: retired, model: m }\ndefaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
      );
      const app = makeApp();
      const cwd = encodeURIComponent(projectRoot);

      const saved = await app.request(`/api/workflows/draft?cwd=${cwd}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: {
            name: 'draft',
            description: 'Draft',
            nodes: [{ id: 'ask', prompt: 'hi', ...selector }],
          },
        }),
      });
      expect(saved.status).toBe(200);
      const body = (await saved.json()) as { issues: unknown[] };
      expect(body.issues).toEqual([
        {
          level: 'warning',
          nodeId: 'ask',
          field: 'provider',
          message: expect.stringContaining("Unknown provider: 'retired'"),
          hint: expect.stringContaining('Install the provider'),
        },
      ]);

      const listed = await app.request(`/api/workflows?cwd=${cwd}`);
      expect(listed.status).toBe(200);
      const list = (await listed.json()) as { workflows: { workflow: { name: string } }[] };
      expect(list.workflows.map(entry => entry.workflow.name)).toContain('draft');
    } finally {
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      clearConfigCache();
      await removeTempTree(root);
    }
  });
});

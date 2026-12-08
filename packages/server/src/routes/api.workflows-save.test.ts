// Save and list with the real loader and discovery: only the codebase lookup is stubbed.
// api.workflows.test.ts mocks parsing and discovery, so it cannot see what the loader admits.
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
let codebases: Codebase[] = [];
spyOn(codebaseDb, 'listCodebases').mockImplementation(async () => codebases);

const CONFIG =
  'assistant: claude\ntiers:\n  large: { provider: retired, model: m }\ndefaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n';

function makeApp(): OpenAPIHono {
  const app = new OpenAPIHono();
  registerWorkflowListRoute(app);
  registerWorkflowDefinitionRoutes(app);
  return app;
}

// Whether a provider is installed is the validator's warning and the run's refusal, so a
// workflow naming one that is not saves and is listed, however it names it.
describe('a provider that is not installed', () => {
  test.each([
    ['named on the node', { provider: 'retired' }],
    ['reached through a tier', { model: 'large' }],
  ])('%s: the workflow saves and is listed', async (_, selector) => {
    const root = await mkdtemp(join(tmpdir(), 'archon-wf-save-'));
    const previousHome = process.env.ARCHON_HOME;
    const project = join(root, 'project');
    try {
      process.env.ARCHON_HOME = join(root, 'home');
      clearConfigCache();
      await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
      await mkdir(process.env.ARCHON_HOME, { recursive: true });
      await writeFile(join(project, '.archon', 'config.yaml'), CONFIG);
      codebases = [{ default_cwd: project } as Codebase];
      const app = makeApp();
      const cwd = encodeURIComponent(project);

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

      const listed = await app.request(`/api/workflows?cwd=${cwd}`);
      expect(listed.status).toBe(200);
      const list = (await listed.json()) as { workflows: { workflow: { name: string } }[] };
      expect(list.workflows.map(entry => entry.workflow.name)).toContain('draft');
    } finally {
      codebases = [];
      if (previousHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = previousHome;
      clearConfigCache();
      await removeTempTree(root);
    }
  });
});

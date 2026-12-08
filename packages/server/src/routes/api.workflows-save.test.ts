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

/** Runs `act` with a scratch home and project; the project is registered only when asked. */
async function withScratch(
  registerProject: boolean,
  act: (paths: { home: string; project: string }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'archon-wf-save-'));
  const previousHome = process.env.ARCHON_HOME;
  const home = join(root, 'home');
  const project = join(root, 'project');
  try {
    process.env.ARCHON_HOME = home;
    clearConfigCache();
    await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
    await mkdir(home, { recursive: true });
    codebases = registerProject ? [{ default_cwd: project } as Codebase] : [];
    await act({ home, project });
  } finally {
    codebases = [];
    if (previousHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previousHome;
    clearConfigCache();
    await removeTempTree(root);
  }
}

async function save(app: OpenAPIHono, query: string, selector: Record<string, string>) {
  const response = await app.request(`/api/workflows/draft?${query}`, {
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
  expect(response.status).toBe(200);
  return ((await response.json()) as { issues: unknown[] }).issues;
}

// The same warning `archon validate workflows` gives, however the node names the provider.
const UNINSTALLED_WARNING = [
  {
    level: 'warning',
    nodeId: 'ask',
    field: 'provider',
    message: expect.stringContaining("Unknown provider: 'retired'"),
    hint: expect.stringContaining('Install the provider'),
  },
];
const SELECTORS = [
  ['named on the node', { provider: 'retired' }],
  ['reached through a tier', { model: 'large' }],
] as const;

describe('a provider that is not installed', () => {
  test.each(SELECTORS)(
    '%s: a project save warns on the node and the workflow is listed',
    async (_, selector) => {
      await withScratch(true, async ({ project }) => {
        await writeFile(join(project, '.archon', 'config.yaml'), CONFIG);
        const app = makeApp();
        const cwd = encodeURIComponent(project);

        expect(await save(app, `cwd=${cwd}`, selector)).toEqual(UNINSTALLED_WARNING);

        const listed = await app.request(`/api/workflows?cwd=${cwd}`);
        expect(listed.status).toBe(200);
        const list = (await listed.json()) as { workflows: { workflow: { name: string } }[] };
        expect(list.workflows.map(entry => entry.workflow.name)).toContain('draft');
      });
    }
  );

  // A home workflow is checked in the home, whatever `cwd` says, so a save before any
  // project is registered still warns.
  test.each(SELECTORS)(
    '%s: a global save with no registered project warns on the node',
    async (_, selector) => {
      await withScratch(false, async ({ home, project }) => {
        await writeFile(join(home, 'config.yaml'), CONFIG);
        const app = makeApp();

        expect(await save(app, 'source=global', selector)).toEqual(UNINSTALLED_WARNING);
        expect(
          await save(app, `source=global&cwd=${encodeURIComponent(project)}`, selector)
        ).toEqual(UNINSTALLED_WARNING);
      });
    }
  );
});

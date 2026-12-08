/**
 * GET, PUT and DELETE /api/workflows/{name} against REAL discovery: a name must resolve to
 * exactly what `GET /api/workflows` lists for it (the same file, the same load error, or
 * not found). `api.workflows.test.ts` mocks discovery, so these cases live here.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import * as archonPaths from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import * as codebaseDb from '@archon/core/db/codebases';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { validationErrorHook } from './openapi-defaults';
import { registerWorkflowDefinitionRoutes, registerWorkflowListRoute } from './api.workflows';

const trackTempRoot = trackTempRoots();

function makeApp(): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerWorkflowListRoute(app);
  registerWorkflowDefinitionRoutes(app);
  return app;
}

const realBundledWorkflowsPath = archonPaths.getBundledWorkflowsPath();
let home = '';
let previousHome: string | undefined;
let bundledRoot: ReturnType<typeof spyOn>;
let codebases: ReturnType<typeof spyOn>;

beforeAll(() => {
  registerBuiltinProviders();
  // The real config loader runs, against the temp ARCHON_HOME.
  setPlatformPolicies([]);
});

beforeEach(async () => {
  previousHome = process.env.ARCHON_HOME;
  home = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-wf-by-name-home-')));
  process.env.ARCHON_HOME = home;
  // No bundled scope unless a test opts in: a missing root loads nothing, quickly.
  bundledRoot = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
    join(home, 'no-bundled-workflows')
  );
  codebases = spyOn(codebaseDb, 'listCodebases').mockResolvedValue([]);
});

afterEach(() => {
  bundledRoot.mockRestore();
  codebases.mockRestore();
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** A temp project holding `files`, registered as the only codebase. */
async function project(files: Record<string, string>): Promise<string> {
  const dir = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-wf-by-name-')));
  await writeTree(dir, files);
  const now = new Date();
  codebases.mockResolvedValue([
    {
      id: 'codebase-1',
      name: 'project',
      repository_url: null,
      default_cwd: dir,
      default_branch: null,
      ai_assistant_type: null,
      kind: 'folder',
      commands: {},
      created_at: now,
      updated_at: now,
    },
  ]);
  return dir;
}

function put(name: string, query: string, definition: Record<string, unknown>): Request {
  return new Request(`http://localhost/api/workflows/${encodeURIComponent(name)}?${query}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ definition }),
  });
}

function del(name: string, query: string): Request {
  return new Request(`http://localhost/api/workflows/${encodeURIComponent(name)}?${query}`, {
    method: 'DELETE',
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function listedNames(app: OpenAPIHono, cwd: string): Promise<string[]> {
  const body = (await (await app.request(`/api/workflows?cwd=${cwd}`)).json()) as {
    workflows: { workflow: { name: string } }[];
  };
  return body.workflows.map(entry => entry.workflow.name);
}

const DEPLOY = 'name: deploy\ndescription: Deploy v2\nnodes:\n  - id: ship\n    bash: echo ship\n';
const SUB = 'name: sub\ndescription: Grouped\nnodes:\n  - id: a\n    bash: echo a\n';
const NODE = { id: 'a', bash: 'echo a' };
const deployDefinition = (description: string): Record<string, unknown> => ({
  name: 'deploy',
  description,
  nodes: [{ id: 'ship', bash: 'echo ship' }],
});

describe('a workflow whose file name differs from its name, or sits in a group folder', () => {
  const files = {
    '.archon/workflows/deploy-v2.yaml': DEPLOY,
    '.archon/workflows/team/sub.yaml': SUB,
  };

  test('GET returns the file discovery lists for each name', async () => {
    const dir = await project(files);
    const app = makeApp();

    const deploy = await app.request(`/api/workflows/deploy?cwd=${dir}`);
    expect(deploy.status).toBe(200);
    expect(await deploy.json()).toMatchObject({
      filename: 'deploy-v2.yaml',
      source: 'project',
      authored: { name: 'deploy', description: 'Deploy v2' },
      workflow: { name: 'deploy' },
    });

    const sub = await app.request(`/api/workflows/sub?cwd=${dir}`);
    expect(sub.status).toBe(200);
    expect(await sub.json()).toMatchObject({
      filename: 'sub.yaml',
      authored: { name: 'sub', description: 'Grouped' },
    });
  });

  test('PUT updates the discovered file and creates no second file', async () => {
    const dir = await project(files);
    const response = await makeApp().request(
      put('deploy', `cwd=${dir}`, deployDefinition('After'))
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ filename: 'deploy-v2.yaml', source: 'project' });
    const workflows = join(dir, '.archon', 'workflows');
    expect(await readFile(join(workflows, 'deploy-v2.yaml'), 'utf-8')).toContain(
      'description: After'
    );
    expect(await exists(join(workflows, 'deploy.yaml'))).toBe(false);
  });

  test('DELETE removes the discovered file, and the list no longer shows the name', async () => {
    const dir = await project(files);
    const app = makeApp();
    const response = await app.request(del('deploy', `cwd=${dir}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true, name: 'deploy' });
    expect(await exists(join(dir, '.archon', 'workflows', 'deploy-v2.yaml'))).toBe(false);
    expect(await listedNames(app, dir)).toEqual(['sub']);
  });
});

test('PUT of a name discovery does not know creates <name>.yaml in the project workflow folder', async () => {
  const dir = await project({});
  const response = await makeApp().request(
    put('fresh', `cwd=${dir}`, { name: 'fresh', description: 'd', nodes: [NODE] })
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ filename: 'fresh.yaml', source: 'project' });
  expect(await readFile(join(dir, '.archon', 'workflows', 'fresh.yaml'), 'utf-8')).toContain(
    'name: fresh'
  );
});

test('a name that fails the name rule is refused before any file is touched', async () => {
  const dir = await project({});
  const app = makeApp();
  const name = encodeURIComponent('../escape');
  const definition = { name: '../escape', description: 'd', nodes: [] };
  for (const request of [
    new Request(`http://localhost/api/workflows/${name}?cwd=${dir}`),
    put('../escape', `cwd=${dir}`, definition),
    del('../escape', `cwd=${dir}`),
  ]) {
    expect((await app.request(request)).status).toBe(400);
  }
  expect(await exists(join(dir, '.archon', 'escape.yaml'))).toBe(false);
  expect(await exists(join(dir, '.archon', 'workflows'))).toBe(false);
});

test('a packaged workflow is edited in place, and DELETE removes its workflow folder', async () => {
  const packaged = '.archon/workflows/author-pack/release-flow/definition.yaml';
  const dir = await project({
    [packaged]: 'name: release\ndescription: Before\nnodes:\n  - id: a\n    bash: echo a\n',
  });
  const app = makeApp();

  const saved = await app.request(
    put('release', `cwd=${dir}`, { name: 'release', description: 'After', nodes: [NODE] })
  );
  expect(saved.status).toBe(200);
  expect(await readFile(join(dir, packaged), 'utf-8')).toContain('description: After');
  expect(await exists(join(dir, '.archon', 'workflows', 'release.yaml'))).toBe(false);

  expect((await app.request(del('release', `cwd=${dir}`))).status).toBe(200);
  expect(await exists(join(dir, '.archon', 'workflows', 'author-pack', 'release-flow'))).toBe(
    false
  );
});

test('a project that is itself a pack folder: fetch, save and delete act on its workflow', async () => {
  const dir = await project({
    'archon-plugin.json': JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'demo-pack',
      description: 'demo',
      entrypoints: { one: 'one/one.yaml' },
    }),
    'one/one.yaml': 'name: one\ndescription: Before\nnodes:\n  - id: a\n    bash: echo a\n',
  });
  const app = makeApp();

  const fetched = await app.request(`/api/workflows/one?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toMatchObject({ filename: 'one.yaml', source: 'project' });

  const saved = await app.request(
    put('one', `cwd=${dir}`, { name: 'one', description: 'After', nodes: [NODE] })
  );
  expect(saved.status).toBe(200);
  expect(await readFile(join(dir, 'one', 'one.yaml'), 'utf-8')).toContain('description: After');
  expect(await exists(join(dir, '.archon', 'workflows', 'one.yaml'))).toBe(false);

  expect((await app.request(del('one', `cwd=${dir}`))).status).toBe(200);
  expect(await exists(join(dir, 'one'))).toBe(false);
});

describe('a name discovery reports as a load error', () => {
  test('a file refused after its name is read: GET reports the error, PUT and DELETE change nothing', async () => {
    // An include of a missing workflow fails at expansion, under the declared name.
    const broken =
      'name: broken\ndescription: d\nnodes:\n  - id: a\n    include: no-such-workflow\n';
    const dir = await project({ '.archon/workflows/broken-file.yaml': broken });
    const app = makeApp();

    const fetched = await app.request(`/api/workflows/broken?cwd=${dir}`);
    expect(fetched.status).toBe(500);
    expect(((await fetched.json()) as { error: string }).error).toStartWith(
      'Workflow file is invalid: '
    );

    const saved = await app.request(
      put('broken', `cwd=${dir}`, { name: 'broken', description: 'd', nodes: [NODE] })
    );
    expect(saved.status).toBe(500);
    expect((await app.request(del('broken', `cwd=${dir}`))).status).toBe(500);

    const workflows = join(dir, '.archon', 'workflows');
    expect(await readFile(join(workflows, 'broken-file.yaml'), 'utf-8')).toBe(broken);
    expect(await exists(join(workflows, 'broken.yaml'))).toBe(false);
  });

  test('two files declaring one name: GET reports the duplicate, PUT and DELETE change nothing', async () => {
    const dir = await project({
      '.archon/workflows/deploy-a.yaml': DEPLOY,
      '.archon/workflows/deploy-b.yaml': DEPLOY,
    });
    const app = makeApp();

    const fetched = await app.request(`/api/workflows/deploy?cwd=${dir}`);
    expect(fetched.status).toBe(500);
    expect(((await fetched.json()) as { error: string }).error).toContain(
      "Duplicate workflow name 'deploy'"
    );

    expect((await app.request(put('deploy', `cwd=${dir}`, deployDefinition('x')))).status).toBe(
      500
    );
    expect((await app.request(del('deploy', `cwd=${dir}`))).status).toBe(500);

    const workflows = join(dir, '.archon', 'workflows');
    for (const file of ['deploy-a.yaml', 'deploy-b.yaml']) {
      expect(await readFile(join(workflows, file), 'utf-8')).toBe(DEPLOY);
    }
    expect(await exists(join(workflows, 'deploy.yaml'))).toBe(false);
  });
});

test('source=global saves and deletes the home file, even when a project file shadows it', async () => {
  await writeTree(home, { 'workflows/home-flow.yml': DEPLOY.replace('deploy', 'home-flow') });
  await project({ '.archon/workflows/home-flow.yaml': DEPLOY.replace('deploy', 'home-flow') });
  const app = makeApp();

  const saved = await app.request(
    put('home-flow', 'source=global', {
      name: 'home-flow',
      description: 'Home after',
      nodes: [{ id: 'ship', bash: 'echo ship' }],
    })
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ filename: 'home-flow.yml', source: 'global' });
  expect(await readFile(join(home, 'workflows', 'home-flow.yml'), 'utf-8')).toContain(
    'description: Home after'
  );

  expect((await app.request(del('home-flow', 'source=global'))).status).toBe(200);
  expect(await exists(join(home, 'workflows', 'home-flow.yml'))).toBe(false);
});

test('a bundled workflow opens read-only: GET returns it, DELETE refuses, PUT creates a project copy', async () => {
  bundledRoot.mockReturnValue(realBundledWorkflowsPath);
  const dir = await project({});
  const app = makeApp();
  const listed = (await (await app.request(`/api/workflows?cwd=${dir}`)).json()) as {
    workflows: { workflow: { name: string; description: string }; source: string }[];
  };
  const bundled = listed.workflows.find(entry => entry.source === 'bundled');
  if (bundled === undefined) throw new Error('this build ships no bundled workflow');
  const { name, description } = bundled.workflow;

  const fetched = await app.request(`/api/workflows/${encodeURIComponent(name)}?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toMatchObject({ source: 'bundled', authored: { name } });

  expect((await app.request(del(name, `cwd=${dir}`))).status).toBe(400);

  const saved = await app.request(put(name, `cwd=${dir}`, { name, description, nodes: [NODE] }));
  expect(saved.status).toBe(200);
  expect(await exists(join(dir, '.archon', 'workflows', `${name}.yaml`))).toBe(true);
});

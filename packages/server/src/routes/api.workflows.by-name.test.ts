/**
 * GET, PUT and DELETE /api/workflows/{name} against REAL discovery: a name must resolve to
 * exactly what `GET /api/workflows` lists for it (the same file, the same load error, or
 * not found). `api.workflows.test.ts` mocks discovery, so these cases live here.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import * as archonPaths from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import type { Codebase } from '@archon/core';
import * as codebaseDb from '@archon/core/db/codebases';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import * as discovery from '@archon/workflows/workflow-discovery';
import { findWorkflowLoadError } from '@archon/workflows/schemas/workflow';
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
/** The projects table the real checkout resolver reads; `project()` registers one. */
let registered: Codebase[] = [];
const codebaseSpies: ReturnType<typeof spyOn>[] = [];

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
  registered = [];
  const inside = (cwd: string): Codebase | null =>
    registered.find(codebase =>
      archonPaths.isPathInside(codebase.default_cwd, cwd, { includeRoot: true })
    ) ?? null;
  codebaseSpies.push(
    spyOn(codebaseDb, 'listCodebases').mockImplementation(async () => registered),
    spyOn(codebaseDb, 'listCodebaseClaims').mockImplementation(async () => registered),
    spyOn(codebaseDb, 'findCodebaseByDefaultCwd').mockImplementation(
      async (cwd: string) => registered.find(codebase => codebase.default_cwd === cwd) ?? null
    ),
    spyOn(codebaseDb, 'findCodebaseByPathPrefix').mockImplementation(async (cwd: string) =>
      inside(cwd)
    )
  );
});

afterEach(() => {
  bundledRoot.mockRestore();
  for (const spy of codebaseSpies.splice(0)) spy.mockRestore();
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
  // The resolver compares canonical paths, so the project is registered by its real path.
  const dir = await realpath(trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-wf-by-name-'))));
  await writeTree(dir, files);
  const now = new Date();
  registered = [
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
  ];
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

/**
 * A fresh GET and list both show `name` from `filename` in `source`, with `description`,
 * and no load error.
 */
async function expectServed(
  app: OpenAPIHono,
  dir: string,
  name: string,
  filename: string,
  description: string,
  source = 'project'
): Promise<void> {
  const fetched = await app.request(`/api/workflows/${encodeURIComponent(name)}?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toMatchObject({ filename, source, workflow: { description } });
  const listed = (await (await app.request(`/api/workflows?cwd=${dir}`)).json()) as {
    workflows: { workflow: { name: string }; source: string }[];
    errors?: unknown[];
  };
  expect(listed.errors).toBeUndefined();
  expect(listed.workflows.filter(entry => entry.workflow.name === name)).toEqual([
    expect.objectContaining({ source }),
  ]);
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
      authored: {
        name: 'deploy',
        description: 'Deploy v2',
        nodes: [{ id: 'ship', bash: 'echo ship' }],
      },
      workflow: { name: 'deploy' },
    });

    const sub = await app.request(`/api/workflows/sub?cwd=${dir}`);
    expect(sub.status).toBe(200);
    expect(await sub.json()).toMatchObject({
      filename: 'team/sub.yaml',
      authored: { name: 'sub', description: 'Grouped', nodes: [{ id: 'a', bash: 'echo a' }] },
    });
  });

  test('PUT updates the discovered file and creates no second file', async () => {
    const dir = await project(files);
    const app = makeApp();
    const response = await app.request(put('deploy', `cwd=${dir}`, deployDefinition('After')));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      workflow: { name: 'deploy', description: 'After' },
      filename: 'deploy-v2.yaml',
      source: 'project',
    });
    await expectServed(app, dir, 'deploy', 'deploy-v2.yaml', 'After');
    expect(await exists(join(dir, '.archon', 'workflows', 'deploy.yaml'))).toBe(false);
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
  const app = makeApp();
  const response = await app.request(
    put('fresh', `cwd=${dir}`, { name: 'fresh', description: 'd', nodes: [NODE] })
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ filename: 'fresh.yaml', source: 'project' });
  await expectServed(app, dir, 'fresh', 'fresh.yaml', 'd');
});

test('PUT of a namespaced name in a project with no workflow folder creates it in its group folder', async () => {
  const dir = await project({});
  const app = makeApp();
  const definition = { name: 'triage/review', description: 'd', nodes: [NODE] };
  const response = await app.request(put('triage/review', `cwd=${dir}`, definition));
  expect(response.status).toBe(200);
  await expectServed(app, dir, 'triage/review', 'triage/review.yaml', 'd');
  expect((await app.request(del('triage/review', `cwd=${dir}`))).status).toBe(200);
  expect(await listedNames(app, dir)).not.toContain('triage/review');
});

test('GET and PUT serve the file definition: an include as written, and no plan', async () => {
  const outer = 'name: outer\ndescription: Outer\nnodes:\n  - id: base\n    include: base\n';
  const dir = await project({
    '.archon/workflows/base.yaml':
      'name: base\ndescription: Base\nnodes:\n  - id: a\n    bash: echo a\n',
    '.archon/workflows/outer.yaml': outer,
  });
  const app = makeApp();
  const fetched = (await (await app.request(`/api/workflows/outer?cwd=${dir}`)).json()) as {
    workflow: Record<string, unknown>;
  };
  expect(fetched.workflow.plan).toBeUndefined();
  expect(fetched.workflow.nodes).toEqual([
    expect.objectContaining({ id: 'base', include: 'base' }),
  ]);

  const saved = (await (
    await app.request(
      put('outer', `cwd=${dir}`, {
        name: 'outer',
        description: 'Outer',
        nodes: [{ id: 'base', include: 'base' }],
      })
    )
  ).json()) as { workflow: Record<string, unknown> };
  expect(saved.workflow.plan).toBeUndefined();
  expect(saved.workflow.nodes).toEqual([expect.objectContaining({ id: 'base', include: 'base' })]);
});

test('a workflow whose env read the project .env supplies opens and saves, as discovery lists it', async () => {
  const configured = {
    name: 'configured',
    description: 'Reads a configured input',
    inputs: { other: { type: 'string' } },
    nodes: [{ id: 'a', bash: 'echo "$INPUTS_CONFIGURED"' }],
  };
  const dir = await project({
    '.archon/.env': 'INPUTS_CONFIGURED=yes\n',
    '.archon/workflows/configured.yaml': JSON.stringify(configured),
  });
  const app = makeApp();
  expect(await listedNames(app, dir)).toContain('configured');
  expect((await app.request(`/api/workflows/configured?cwd=${dir}`)).status).toBe(200);
  expect((await app.request(put('configured', `cwd=${dir}`, configured))).status).toBe(200);
  await expectServed(app, dir, 'configured', 'configured.yaml', 'Reads a configured input');
});

test('PUT of a new name never replaces a file another workflow occupies', async () => {
  // deploy-v2.yaml is the file of `deploy`, so the name `deploy-v2` is unknown to discovery.
  const dir = await project({ '.archon/workflows/deploy-v2.yaml': DEPLOY });
  const response = await makeApp().request(
    put('deploy-v2', `cwd=${dir}`, { name: 'deploy-v2', description: 'd', nodes: [NODE] })
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "Saving 'deploy-v2' would stop 'deploy' from loading",
  });
  expect(await readFile(join(dir, '.archon', 'workflows', 'deploy-v2.yaml'), 'utf-8')).toBe(DEPLOY);
});

test('a refused update leaves the existing file byte-for-byte unchanged', async () => {
  const dir = await project({ '.archon/workflows/deploy-v2.yaml': DEPLOY });
  const app = makeApp();
  const response = await app.request(
    put('deploy', `cwd=${dir}`, { name: 'other', description: 'd', nodes: [NODE] })
  );
  expect(response.status).toBe(400);
  expect(await readFile(join(dir, '.archon', 'workflows', 'deploy-v2.yaml'), 'utf-8')).toBe(DEPLOY);
  await expectServed(app, dir, 'deploy', 'deploy-v2.yaml', 'Deploy v2');
});

test('a home save the requesting project would not list is refused and writes nothing', async () => {
  // The project file of the same file name declares another workflow, so it would hide the
  // home file: the project's GET of `global-fresh` would find nothing.
  const dir = await project({ '.archon/workflows/global-fresh.yaml': DEPLOY });
  const app = makeApp();
  const listedBefore = await listedNames(app, dir);
  const response = await app.request(
    put('global-fresh', `cwd=${dir}&source=global`, {
      name: 'global-fresh',
      description: 'd',
      nodes: [NODE],
    })
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "Workflow not saved: the project would not list 'global-fresh'",
  });
  expect(await exists(join(home, 'workflows', 'global-fresh.yaml'))).toBe(false);
  expect((await app.request(`/api/workflows/global-fresh?cwd=${dir}`)).status).toBe(404);
  expect(await listedNames(app, dir)).toEqual(listedBefore);
});

test('PUT of a new name whose file already exists, holding no workflow, is a conflict', async () => {
  // Discovery reports this file's parse error under `notes`, not `team/notes`, so the save
  // is judged a create; the write then finds the file and refuses to replace it.
  const occupant = 'not: [a workflow\n';
  const dir = await project({ '.archon/workflows/team/notes.yaml': occupant });
  const definition = { name: 'team/notes', description: 'd', nodes: [NODE] };
  const response = await makeApp().request(put('team/notes', `cwd=${dir}`, definition));
  expect(response.status).toBe(409);
  const file = join(dir, '.archon', 'workflows', 'team', 'notes.yaml');
  expect(await readFile(file, 'utf-8')).toBe(occupant);
});

describe('a save discovery would not load under its name is refused and writes nothing', () => {
  async function expectRefused(
    files: Record<string, string>,
    name: string,
    definition: Record<string, unknown>,
    created: string,
    error: string
  ): Promise<void> {
    const dir = await project(files);
    const app = makeApp();
    const listedBefore = await listedNames(app, dir);
    const response = await app.request(put(name, `cwd=${dir}`, definition));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error });
    expect(await exists(join(dir, '.archon', 'workflows', created))).toBe(false);
    expect(await listedNames(app, dir)).toEqual(listedBefore);
  }

  test('a body declaring another name', async () => {
    await expectRefused(
      {},
      'fresh',
      { name: 'other', description: 'd', nodes: [NODE] },
      'fresh.yaml',
      "Workflow not saved: fresh.yaml would load as 'other', not 'fresh'"
    );
  });

  test('a top-level file a grouped file of the same file name would replace', async () => {
    await expectRefused(
      {
        '.archon/workflows/group/fresh.yaml':
          'name: x\ndescription: X\nnodes:\n  - id: a\n    bash: echo a\n',
      },
      'fresh',
      { name: 'fresh', description: 'd', nodes: [NODE] },
      'fresh.yaml',
      "Workflow not saved: fresh.yaml would not load as 'fresh'"
    );
  });

  test('a namespaced create that would replace a top-level workflow of the same file name', async () => {
    await expectRefused(
      {
        '.archon/workflows/review.yaml':
          'name: review\ndescription: R\nnodes:\n  - id: a\n    bash: echo a\n',
      },
      'triage/review',
      { name: 'triage/review', description: 'd', nodes: [NODE] },
      'triage/review.yaml',
      "Saving 'triage/review' would stop 'review' from loading"
    );
  });

  test("a group folder named after the project's own pack, which would make a second copy of it", async () => {
    await expectRefused(
      {
        'archon-plugin.json': JSON.stringify({
          schemaVersion: 1,
          kind: 'workflow-pack',
          name: 'demo-pack',
          description: 'demo',
          entrypoints: { one: 'one/one.yaml' },
        }),
        'one/one.yaml': 'name: one\ndescription: One\nnodes:\n  - id: a\n    bash: echo a\n',
      },
      'demo-pack/two',
      { name: 'demo-pack/two', description: 'd', nodes: [NODE] },
      'demo-pack/two.yaml',
      "Saving 'demo-pack/two' would stop 'one' from loading"
    );
  });
});

test('DELETE of a name discovery does not know is 404 and removes nothing', async () => {
  const dir = await project({ '.archon/workflows/deploy-v2.yaml': DEPLOY });
  expect((await makeApp().request(del('deploy-v2', `cwd=${dir}`))).status).toBe(404);
  expect(await exists(join(dir, '.archon', 'workflows', 'deploy-v2.yaml'))).toBe(true);
});

test('a name that fails the name rule is refused before discovery or any file is touched', async () => {
  const dir = await project({});
  const app = makeApp();
  const discover = spyOn(discovery, 'discoverWorkflowsWithConfig');
  // The spy sees the routes' discovery: a valid name reaches it.
  await app.request(`/api/workflows/valid-name?cwd=${dir}`);
  expect(discover).toHaveBeenCalledTimes(1);
  discover.mockClear();
  const name = encodeURIComponent('../escape');
  const definition = { name: '../escape', description: 'd', nodes: [] };
  for (const request of [
    new Request(`http://localhost/api/workflows/${name}?cwd=${dir}`),
    put('../escape', `cwd=${dir}`, definition),
    del('../escape', `cwd=${dir}`),
  ]) {
    expect((await app.request(request)).status).toBe(400);
  }
  expect(discover).not.toHaveBeenCalled();
  discover.mockRestore();
  expect(await exists(join(dir, '.archon', 'escape.yaml'))).toBe(false);
  expect(await exists(join(dir, '.archon', 'workflows'))).toBe(false);
});

test('a packaged workflow is edited in place, and DELETE removes its workflow folder', async () => {
  const packaged = '.archon/workflows/author-pack/release-flow/definition.yaml';
  const dir = await project({
    [packaged]: 'name: release\ndescription: Before\nnodes:\n  - id: a\n    bash: echo a\n',
  });
  const app = makeApp();

  const fetched = await app.request(`/api/workflows/release?cwd=${dir}`);
  expect(await fetched.json()).toMatchObject({
    filename: 'author-pack/release-flow/definition.yaml',
  });

  const saved = await app.request(
    put('release', `cwd=${dir}`, { name: 'release', description: 'After', nodes: [NODE] })
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    filename: 'author-pack/release-flow/definition.yaml',
  });
  await expectServed(app, dir, 'release', 'author-pack/release-flow/definition.yaml', 'After');
  expect(await exists(join(dir, '.archon', 'workflows', 'release.yaml'))).toBe(false);

  expect((await app.request(del('release', `cwd=${dir}`))).status).toBe(200);
  expect(await exists(join(dir, '.archon', 'workflows', 'author-pack', 'release-flow'))).toBe(
    false
  );
});

test('editing only the description of a packaged workflow that names a pack schema saves it', async () => {
  const packaged = '.archon/workflows/author-pack/check/check.yaml';
  const authored = {
    name: 'check',
    description: 'Before',
    provider: 'codex',
    nodes: [{ id: 'check', prompt: 'Check.', output_format: 'verdict' }],
  };
  const dir = await project({
    '.archon/workflows/author-pack/.shared/schemas/verdict.yaml': JSON.stringify({
      type: 'object',
      properties: { approved: { type: 'boolean' } },
      required: ['approved'],
      additionalProperties: false,
    }),
    [packaged]: JSON.stringify(authored),
  });
  const app = makeApp();
  // The builder sends back what GET returned, with one field changed.
  const fetched = (await (await app.request(`/api/workflows/check?cwd=${dir}`)).json()) as {
    authored: Record<string, unknown>;
  };
  const saved = await app.request(
    put('check', `cwd=${dir}`, { ...fetched.authored, description: 'After' })
  );
  expect(saved.status).toBe(200);
  await expectServed(app, dir, 'check', 'author-pack/check/check.yaml', 'After');
  expect(await listedNames(app, dir)).toEqual(['check']);
});

// Nodes that read their pack's directory, or run a command of their pack.
const PACK_DIR_READERS: Record<string, Record<string, unknown>> = {
  template: { id: 'read', bash: 'test -f "$PACK_DIR/.shared/policy/triage.md"' },
  braced: { id: 'read', bash: 'cat "${PACK_DIR}/notes.md"' },
  'process.env': { id: 'read', script: 'console.log(process.env.PACK_DIR)', runtime: 'bun' },
};

async function expectRefusedSave(
  app: OpenAPIHono,
  dir: string,
  name: string,
  definition: Record<string, unknown>
): Promise<void> {
  const saved = await app.request(put(name, `cwd=${dir}`, definition));
  expect(saved.status).toBe(400);
  expect(await exists(join(dir, '.archon', 'workflows'))).toBe(false);
  const fetched = await app.request(`/api/workflows/${name}?cwd=${dir}`);
  expect(await fetched.json()).toMatchObject({ source: 'global' });
}

test.each([
  ...Object.entries(PACK_DIR_READERS),
  ['a pack command', { id: 'read', command: 'review' }] as const,
])(
  'copying a home packaged workflow that uses its pack (%s) into a project is refused, and writes nothing',
  async (_form, node) => {
    const authored = { name: 'reader', description: 'Reads its pack', nodes: [node] };
    await writeTree(home, {
      'workflows/home-pack/reader/reader.yaml': JSON.stringify(authored),
      'workflows/home-pack/reader/commands/review.md': 'Review.\n',
    });
    const dir = await project({});
    const app = makeApp();
    expect(await listedNames(app, dir)).toContain('reader');
    await expectRefusedSave(app, dir, 'reader', { ...authored, description: 'Copied' });
  }
);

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
  expect(await fetched.json()).toMatchObject({
    filename: 'demo-pack/one/one.yaml',
    source: 'project',
  });

  const saved = await app.request(
    put('one', `cwd=${dir}`, { name: 'one', description: 'After', nodes: [NODE] })
  );
  expect(saved.status).toBe(200);
  await expectServed(app, dir, 'one', 'demo-pack/one/one.yaml', 'After');
  expect(await exists(join(dir, '.archon', 'workflows', 'one.yaml'))).toBe(false);

  expect((await app.request(del('one', `cwd=${dir}`))).status).toBe(200);
  expect(await exists(join(dir, 'one'))).toBe(false);
});

describe('a name discovery reports as a load error', () => {
  test('each route reports the load error discovery holds for the requested name, and changes nothing', async () => {
    // An include of a missing workflow fails at expansion, under the declared name.
    const broken = (name: string): string =>
      `name: ${name}\ndescription: d\nnodes:\n  - id: a\n    include: missing-${name}\n`;
    const files = {
      '.archon/workflows/first-file.yaml': broken('first'),
      '.archon/workflows/second-file.yaml': broken('second'),
    };
    const dir = await project(files);
    const app = makeApp();
    const { errors } = await discovery.discoverWorkflows(dir, {
      providers: providerRegistry,
      loadDefaults: false,
    });

    for (const name of ['first', 'second']) {
      const expected = findWorkflowLoadError(errors, name)?.error;
      if (expected === undefined) throw new Error(`discovery reports no error for ${name}`);
      expect(expected).toContain(`missing-${name}`);

      const fetched = await app.request(`/api/workflows/${name}?cwd=${dir}`);
      expect(fetched.status).toBe(500);
      expect(await fetched.json()).toEqual({ error: `Workflow file is invalid: ${expected}` });

      const saved = await app.request(
        put(name, `cwd=${dir}`, { name, description: 'd', nodes: [NODE] })
      );
      expect(saved.status).toBe(500);
      expect(((await saved.json()) as { detail?: string }).detail).toBe(expected);

      const deleted = await app.request(del(name, `cwd=${dir}`));
      expect(deleted.status).toBe(500);
      expect(((await deleted.json()) as { detail?: string }).detail).toBe(expected);
    }

    for (const [path, content] of Object.entries(files)) {
      expect(await readFile(join(dir, path), 'utf-8')).toBe(content);
    }
    expect(await exists(join(dir, '.archon', 'workflows', 'first.yaml'))).toBe(false);
  });

  test('a grouped file that reads $PACK_DIR is reported under its declared name', async () => {
    const reader = 'name: deploy\ndescription: d\nnodes:\n  - id: a\n    bash: cat "$PACK_DIR/x"\n';
    const dir = await project({ '.archon/workflows/team/deploy-v2.yaml': reader });
    const app = makeApp();
    const fetched = await app.request(`/api/workflows/deploy?cwd=${dir}`);
    expect(fetched.status).toBe(500);
    expect(((await fetched.json()) as { error: string }).error).toContain('$PACK_DIR');
    expect((await app.request(put('deploy', `cwd=${dir}`, deployDefinition('x')))).status).toBe(
      500
    );
    expect((await app.request(del('deploy', `cwd=${dir}`))).status).toBe(500);
    expect(
      await readFile(join(dir, '.archon', 'workflows', 'team', 'deploy-v2.yaml'), 'utf-8')
    ).toBe(reader);
  });

  test('a flat and a packaged file of one file name: each name reports the collision', async () => {
    const packaged = SUB.replace('Grouped', 'Packaged');
    const dir = await project({
      '.archon/workflows/deploy-v2.yaml': DEPLOY,
      '.archon/workflows/pk/x/deploy-v2.yaml': packaged,
    });
    const app = makeApp();
    for (const name of ['deploy', 'sub']) {
      const fetched = await app.request(`/api/workflows/${name}?cwd=${dir}`);
      expect(fetched.status).toBe(500);
      expect(((await fetched.json()) as { error: string }).error).toContain('filename collision');
    }
    expect((await app.request(del('deploy', `cwd=${dir}`))).status).toBe(500);
    expect((await app.request(put('deploy', `cwd=${dir}`, deployDefinition('x')))).status).toBe(
      500
    );
    const workflows = join(dir, '.archon', 'workflows');
    expect(await readFile(join(workflows, 'deploy-v2.yaml'), 'utf-8')).toBe(DEPLOY);
    expect(await readFile(join(workflows, 'pk', 'x', 'deploy-v2.yaml'), 'utf-8')).toBe(packaged);
    expect(await exists(join(workflows, 'deploy.yaml'))).toBe(false);
  });

  test("a renamed file with a node that fails validation is that name's load error on every route", async () => {
    const broken = 'name: deploy\ndescription: d\nnodes:\n  - id: ship\n';
    const dir = await project({ '.archon/workflows/deploy-v2.yaml': broken });
    const app = makeApp();
    const fetched = await app.request(`/api/workflows/deploy?cwd=${dir}`);
    expect(fetched.status).toBe(500);
    const { error } = (await fetched.json()) as { error: string };
    expect(error).toContain("'ship'");
    expect((await app.request(del('deploy', `cwd=${dir}`))).status).toBe(500);
    expect((await app.request(put('deploy', `cwd=${dir}`, deployDefinition('x')))).status).toBe(
      500
    );
    const workflows = join(dir, '.archon', 'workflows');
    expect(await readFile(join(workflows, 'deploy-v2.yaml'), 'utf-8')).toBe(broken);
    expect(await exists(join(workflows, 'deploy.yaml'))).toBe(false);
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

// The loader refuses `v1..2` but names it, so the project file is not `review`, and the
// home workflow discovery lists under that name is the one GET returns.
test('a project file refused under another declared name does not hide the home workflow', async () => {
  await writeTree(home, {
    'workflows/review.yaml':
      'name: review\ndescription: Home review\nnodes:\n  - id: a\n    bash: echo a\n',
  });
  const dir = await project({
    '.archon/workflows/review.yaml':
      'name: "v1..2"\ndescription: Refused\nnodes:\n  - id: a\n    bash: echo a\n',
  });
  const response = await makeApp().request(`/api/workflows/review?cwd=${dir}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    source: 'global',
    filename: 'review.yaml',
    authored: { description: 'Home review' },
  });
});

test('saving a home workflow into a project overrides it under its file name, leaving one workflow of the name', async () => {
  // The home file's name differs from the workflow's: `<name>.yaml` would not override it,
  // and the project would then hold a second `deploy`.
  await writeTree(home, { 'workflows/deploy-v2.yaml': DEPLOY });
  const dir = await project({});
  const app = makeApp();

  const saved = await app.request(put('deploy', `cwd=${dir}`, deployDefinition('Project copy')));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ filename: 'deploy-v2.yaml', source: 'project' });
  const workflows = join(dir, '.archon', 'workflows');
  expect(await exists(join(workflows, 'deploy.yaml'))).toBe(false);
  expect(await readFile(join(home, 'workflows', 'deploy-v2.yaml'), 'utf-8')).toBe(DEPLOY);

  await expectServed(app, dir, 'deploy', 'deploy-v2.yaml', 'Project copy');
});

test('source=global saves and deletes the home file, even when a project file shadows it', async () => {
  await writeTree(home, { 'workflows/home-flow.yaml': DEPLOY.replace('deploy', 'home-flow') });
  const dir = await project({
    '.archon/workflows/home-flow.yaml': DEPLOY.replace('deploy', 'home-flow'),
  });
  const app = makeApp();

  const saved = await app.request(
    put('home-flow', `cwd=${dir}&source=global`, {
      name: 'home-flow',
      description: 'Home after',
      nodes: [{ id: 'ship', bash: 'echo ship' }],
    })
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ filename: 'home-flow.yaml', source: 'global' });
  // The project file of the same file name overrides the home one in the project's listing,
  // so the project still serves its own, and the home file is read back.
  await expectServed(app, dir, 'home-flow', 'home-flow.yaml', 'Deploy v2');
  expect(await readFile(join(home, 'workflows', 'home-flow.yaml'), 'utf-8')).toContain(
    'description: Home after'
  );

  expect((await app.request(del('home-flow', `cwd=${dir}&source=global`))).status).toBe(200);
  expect(await exists(join(home, 'workflows', 'home-flow.yaml'))).toBe(false);
});

test('a bundled workflow opens read-only: GET returns it, and DELETE is refused', async () => {
  bundledRoot.mockReturnValue(realBundledWorkflowsPath);
  const dir = await project({});
  const app = makeApp();
  const listed = (await (await app.request(`/api/workflows?cwd=${dir}`)).json()) as {
    workflows: { workflow: { name: string }; source: string }[];
  };
  const bundled = listed.workflows.find(entry => entry.source === 'bundled');
  if (bundled === undefined) throw new Error('this build ships no bundled workflow');
  const { name } = bundled.workflow;

  const fetched = await app.request(`/api/workflows/${encodeURIComponent(name)}?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  const body = (await fetched.json()) as { source: string; filename: string; authored: unknown };
  expect(body).toMatchObject({ source: 'bundled', authored: { name } });
  // A bundled workflow is reported under its bare file name, not its pack path.
  expect(body.filename).toMatch(/^[^/]+\.ya?ml$/);

  expect((await app.request(del(name, `cwd=${dir}`))).status).toBe(400);
  expect(await exists(join(dir, '.archon', 'workflows'))).toBe(false);
});

test('a bundled workflow saves into a project as an override unless it uses its pack', async () => {
  const bundle = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-wf-by-name-bundle-')));
  // Discovery loads only the packs the bundle index names, so the fake pack takes that name.
  await writeTree(bundle, {
    // The file name differs from the name, so only an override by file name passes.
    'sdlc/plain/plain-v2.yaml':
      'name: plain\ndescription: Bundled\nnodes:\n  - id: a\n    prompt: Say hi.\n',
    'sdlc/coded/coded.yaml':
      'name: coded\ndescription: Bundled\nnodes:\n  - id: a\n    command: review\n',
    'sdlc/coded/commands/review.md': 'Review.\n',
  });
  bundledRoot.mockReturnValue(bundle);
  const dir = await project({});
  const app = makeApp();
  const workflows = join(dir, '.archon', 'workflows');

  const plain = { name: 'plain', description: 'Project copy', nodes: [{ id: 'a', prompt: 'Hi.' }] };
  const saved = await app.request(put('plain', `cwd=${dir}`, plain));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ filename: 'plain-v2.yaml', source: 'project' });
  await expectServed(app, dir, 'plain', 'plain-v2.yaml', 'Project copy');

  // Its command resolves only inside the pack: a project copy would run another command.
  const coded = { name: 'coded', description: 'Copy', nodes: [{ id: 'a', command: 'review' }] };
  expect((await app.request(put('coded', `cwd=${dir}`, coded))).status).toBe(400);
  expect(await exists(join(workflows, 'coded.yaml'))).toBe(false);
});

test('a live bundled workflow that names a schema only the live bundle holds opens as listed', async () => {
  const bundle = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-wf-by-name-bundle-')));
  // Discovery loads only the packs the bundle index names, so the fake pack takes that name.
  await writeTree(bundle, {
    'sdlc/.shared/schemas/review-probe-verdict.yaml': JSON.stringify({
      type: 'object',
      properties: { approved: { type: 'boolean' } },
      required: ['approved'],
      additionalProperties: false,
    }),
    'sdlc/probe/probe.yaml': JSON.stringify({
      name: 'probe',
      description: 'Probe',
      provider: 'codex',
      nodes: [{ id: 'check', prompt: 'Check.', output_format: 'review-probe-verdict' }],
    }),
  });
  bundledRoot.mockReturnValue(bundle);
  const dir = await project({});
  const app = makeApp();
  expect(await listedNames(app, dir)).toContain('probe');
  const fetched = await app.request(`/api/workflows/probe?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toMatchObject({
    source: 'bundled',
    filename: 'probe.yaml',
    workflow: { name: 'probe', description: 'Probe' },
  });
});

test("in Archon's own source checkout, the shipped packs discovery lists as project read as bundled and cannot be changed", async () => {
  const shipped = '.archon/workflows/core-pack/build/build.yaml';
  const shippedYaml = 'name: shipped\ndescription: Ships\nnodes:\n  - id: a\n    bash: echo a\n';
  const dir = await project({
    [shipped]: shippedYaml,
    // The bundled scope itself is off: the project scope alone lists the pack, as `project`.
    '.archon/config.yaml': 'defaults:\n  loadDefaultWorkflows: false\n',
  });
  bundledRoot.mockReturnValue(join(dir, '.archon', 'workflows'));
  const app = makeApp();
  const listed = (await (await app.request(`/api/workflows?cwd=${dir}`)).json()) as {
    workflows: { workflow: { name: string }; source: string }[];
  };
  expect(listed.workflows).toEqual([
    expect.objectContaining({
      workflow: expect.objectContaining({ name: 'shipped' }),
      source: 'project',
    }),
  ]);

  const fetched = await app.request(`/api/workflows/shipped?cwd=${dir}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toMatchObject({ source: 'bundled', filename: 'build.yaml' });

  const saved = await app.request(
    put('shipped', `cwd=${dir}`, { name: 'shipped', description: 'Changed', nodes: [NODE] })
  );
  expect(saved.status).toBe(400);
  expect((await app.request(del('shipped', `cwd=${dir}`))).status).toBe(400);
  expect(await readFile(join(dir, shipped), 'utf-8')).toBe(shippedYaml);
  expect(await exists(join(dir, '.archon', 'workflows', 'shipped.yaml'))).toBe(false);
});

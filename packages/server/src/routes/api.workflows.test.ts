import { afterAll, afterEach, beforeEach, describe, test, expect, mock, spyOn } from 'bun:test';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { Codebase, ConversationLockManager } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync } from 'fs';
import * as fs from 'fs';
import { mkdir, mkdtemp, readdir, writeFile, symlink as fsSymlink } from 'fs/promises';
import { basename, dirname, join } from 'path';
import * as os from 'os';
import { tmpdir } from 'os';
import * as archonPaths from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { validationErrorHook } from './openapi-defaults';
import { getLog } from './api-route-kit';
import {
  makeTestComposedWorkflow,
  makeTestWorkflow,
  makeTestWorkflowWithSource,
} from '@archon/workflows/test-utils';
import { parseYaml } from '@archon/workflows/loader';
import { workflowListResponseSchema } from './schemas/workflow-list.schemas';
import { workflowLoadErrorSchema } from './schemas/workflow.schemas';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';

/** Test app factory: includes defaultHook to format validation errors as { error: string }. */
function createTestApp(): OpenAPIHono {
  return new OpenAPIHono({ defaultHook: validationErrorHook });
}

const mockCatalog = async (): Promise<unknown> => ({
  workflows: [makeTestWorkflowWithSource({ name: 'deploy', description: 'Deploy app' }, 'bundled')],
  errors: [
    {
      filename: '/tmp/.archon/workflows/bad.md',
      workflowName: 'acme/review-kit:review',
      error: 'invalid',
      errorType: 'read_error',
      cause: Object.assign(new Error('permission denied'), {
        code: 'EACCES',
        path: '/private/host/source',
      }),
    },
  ],
});
const mockDiscoverWorkflows =
  mock<(...args: Parameters<typeof discoverWorkflowsWithConfig>) => Promise<unknown>>(mockCatalog);

// Every file discovery parses loads as a valid workflow named for its `name:`.
const mockParseWorkflow = mock<typeof import('@archon/workflows/loader')['parseWorkflow']>(
  (content: string, _filename: string) => {
    const raw = parseYaml(content);
    const name =
      raw !== null && typeof raw === 'object' && 'name' in raw && typeof raw.name === 'string'
        ? raw.name
        : 'test';
    return {
      workflow: makeTestWorkflow({ name, description: 'Test workflow' }),
      error: null,
      warnings: [],
    };
  }
);

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  ProjectRegistrationError: class ProjectRegistrationError extends Error {},
  inspectProjectBaseBranch: mock(async () => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })),
  cloneRepository: mock(async () => {}),
  registerRepository: mock(async () => ({ success: true })),
  removeWorktree: mock(async () => ({ success: true })),
  ConversationNotFoundError: class extends Error {},
  getArchonWorkspacesPath,
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
}));

const realDiscoverWorkflows = discoverWorkflowsWithConfig;
mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mockDiscoverWorkflows,
}));
mock.module('@archon/workflows/loader', () => ({
  parseWorkflow: mockParseWorkflow,
}));
mock.module('@archon/workflows/command-validation', () => {
  const isValidCommandName = (name: string) =>
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    !!name &&
    !name.startsWith('.');
  return {
    isValidCommandName: mock(isValidCommandName),
    isValidWorkflowName: mock((name: string) => {
      if (!name) return false;
      const segments = name.split('/');
      if (segments.length > 2) return false;
      return segments.every(isValidCommandName);
    }),
    WORKFLOW_NAME_RULE: 'mock workflow name rule',
  };
});

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
}));
mock.module('@archon/core/db/isolation-environments', () => ({ withCheckoutRemoval: mock() }));
mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
}));
mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
}));
mock.module('@archon/core/db/messages', () => ({}));

/** A registered repository project rooted at `dir`, stored canonical as registration stores it. */
function codebaseAt(dir: string): Codebase {
  const now = new Date();
  return {
    id: dir,
    name: dir,
    repository_url: null,
    default_cwd: realpathSync(dir),
    storage_key: null,
    default_branch: null,
    ai_assistant_type: null,
    kind: 'repo',
    commands: {},
    created_at: now,
    updated_at: now,
  };
}

function git(dir: string, ...args: string[]): void {
  const config = ['user.name=t', 'user.email=t@t', 'commit.gpgsign=false'];
  const flags = config.flatMap(value => ['-c', value]);
  execFileSync('git', ['-C', dir, ...flags, ...args], { stdio: 'ignore' });
}

/** A repository without a remote, whose own branch is the base a start reads. */
function gitRepo(dir: string): void {
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
}

/** An empty registered project: the cwd of a request that should find no project workflow. */
const defaultProject = realpathSync(mkdtempSync(join(tmpdir(), 'archon-wf-api-default-')));
gitRepo(defaultProject);
const inDefault = `?cwd=${encodeURIComponent(defaultProject)}`;
afterAll(() => removeTempTree(defaultProject));

// The projects table, as the real checkout resolver reads it.
let registered: Codebase[] = [codebaseAt(defaultProject)];
mock.module('@archon/core/db/codebases', () => ({
  findCodebaseByDefaultCwd: async (cwd: string) =>
    registered.find(codebase => codebase.default_cwd === cwd) ?? null,
  findCodebaseByPathPrefix: async (cwd: string) =>
    registered
      .filter(codebase =>
        archonPaths.isPathInside(codebase.default_cwd, cwd, { includeRoot: true, lexical: true })
      )
      .sort((a, b) => b.default_cwd.length - a.default_cwd.length)[0] ?? null,
  listCodebaseClaims: async () => registered,
}));

/** Registers `dirs` beside the default project while `act` runs. */
async function withRegistered(dirs: string[], act: () => Promise<void>): Promise<void> {
  const previous = registered;
  registered = [...previous, ...dirs.map(codebaseAt)];
  try {
    await act();
  } finally {
    registered = previous;
  }
}

import { registerApiRoutes } from './api';

function makeApp(): OpenAPIHono {
  const app = createTestApp();
  registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
  return app;
}

test('pack discovery is warmed for every project beside one whose stored path is not absolute', async () => {
  const app = createTestApp();
  const api = registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
  const previous = registered;
  registered = [{ ...codebaseAt(defaultProject), default_cwd: 'code/broken' }, ...previous];
  mockDiscoverWorkflows.mockClear();
  try {
    await api.warmPackDiscovery();
  } finally {
    registered = previous;
  }
  expect(mockDiscoverWorkflows.mock.calls.map(call => call[0])).toEqual([defaultProject]);
});

function sendJson(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

/** Registers a repository with `files` uncommitted in it while `act` runs. */
async function withProject(
  files: Record<string, string>,
  act: (dir: string, app: OpenAPIHono) => Promise<void>
): Promise<void> {
  // Canonical, as a registered project root is: the bundled-root check compares spellings.
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'archon-wf-api-')));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    gitRepo(dir);
    await withRegistered([dir], () => act(dir, makeApp()));
  } finally {
    await removeTempTree(dir);
  }
}

describe('GET /api/workflows', () => {
  test('returns a flat workflows array and load errors without their cause', async () => {
    const response = await makeApp().request(`/api/workflows${inDefault}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      workflows: Array<{ workflow: { name: string }; source: string }>;
      errors: unknown[];
    };
    expect(body.workflows[0]?.workflow.name).toBe('deploy');
    expect(body.workflows[0]?.source).toBe('bundled');
    // The cause carries a host path; only the schema's fields reach the client.
    expect(body.errors).toEqual(body.errors.map(error => workflowLoadErrorSchema.parse(error)));
    expect(body.errors).toEqual([
      {
        filename: '/tmp/.archon/workflows/bad.md',
        workflowName: 'acme/review-kit:review',
        error: 'invalid',
        errorType: 'read_error',
      },
    ]);
  });

  test('reports the workflow-level provider/model the AUTHOR declared', async () => {
    // Composition collapses those fields onto the nodes and removes them from the
    // definition (#1764), so the list response layers the declared values back on. Without
    // that, every console workflow card silently loses its provider/model badge.
    mockDiscoverWorkflows.mockImplementationOnce(async () => ({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'deploy', description: 'Deploy app', provider: 'codex', model: 'gpt-5.6-sol' },
          'bundled'
        ),
      ],
      errors: [],
    }));

    const response = await makeApp().request(`/api/workflows${inDefault}`);
    const body = (await response.json()) as {
      workflows: { workflow: { provider?: string; model?: string; nodes: unknown[] } }[];
    };

    expect(body.workflows[0].workflow.provider).toBe('codex');
    expect(body.workflows[0].workflow.model).toBe('gpt-5.6-sol');
    // The declared values are layered over the expanded definition, they do not replace it.
    expect(Array.isArray(body.workflows[0].workflow.nodes)).toBe(true);
  });

  test('lists a workflow that runs only when included, marked as such', async () => {
    mockDiscoverWorkflows.mockImplementationOnce(async () => ({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'review-cycle', inputs: { implementor: { session: true } } },
          'project'
        ),
        makeTestWorkflowWithSource({ name: 'deliver' }, 'project'),
      ],
      errors: [],
    }));

    const response = await makeApp().request(`/api/workflows${inDefault}`);
    const body = (await response.json()) as {
      workflows: { workflow: { name: string }; includeOnly: boolean }[];
    };

    expect(body.workflows.map(entry => [entry.workflow.name, entry.includeOnly])).toEqual([
      ['review-cycle', true],
      ['deliver', false],
    ]);
  });

  test("serves each node's closed kind and leaves ids and edges as they are", async () => {
    const body = makeTestWorkflow({ name: 'body', nodes: [{ id: 'leaf', bash: 'true' }] });
    const deliver = makeTestWorkflow({
      name: 'deliver',
      nodes: [
        { id: 'sh', bash: 'echo []' },
        { id: 'gate', wait: { attention: 'ok?', form: 'approval' }, depends_on: ['sh'] },
        { id: 'child', workflow: 'other', depends_on: ['gate'] },
        {
          id: 'rounds',
          loop: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'b', bash: 'true' }] },
        },
        {
          id: 'fan',
          include: 'body',
          depends_on: ['sh'],
          fan_out: { items: '$sh.output', as: 'x' },
        },
        { id: 'stop', cancel: 'done', depends_on: ['child'] },
      ],
    });
    mockDiscoverWorkflows.mockImplementationOnce(async () => ({
      workflows: [
        { workflow: makeTestComposedWorkflow([body, deliver], 'deliver'), source: 'project' },
      ],
      errors: [],
    }));

    const response = await makeApp().request(`/api/workflows${inDefault}`);
    // The response schema accepts what the route sends, shell steps included at every depth.
    const served: unknown = await response.json();
    const list = workflowListResponseSchema.parse(served);
    const nodes = list.workflows[0]?.workflow.nodes ?? [];

    // A loop's settings go out as `loop_group` only, wherever the response holds a node.
    expect(JSON.stringify(served)).not.toContain('"loop":');
    expect(nodes.map(({ id, kind, depends_on }) => ({ id, kind, depends_on }))).toEqual([
      { id: 'sh', kind: 'bash', depends_on: undefined },
      { id: 'gate', kind: 'wait', depends_on: ['sh'] },
      { id: 'child', kind: 'workflow', depends_on: ['gate'] },
      { id: 'rounds', kind: 'loop_group', depends_on: undefined },
      { id: 'fan', kind: 'compose_fan_out', depends_on: ['sh'] },
      { id: 'stop', kind: 'cancel', depends_on: ['child'] },
    ]);
    // The rest of a node is served as before: a shell step keeps its normalized fields.
    expect(nodes[0]).toMatchObject({ script: 'echo []', runtime: 'sh' });
    // A loop's body nodes carry their closed kind too.
    expect(nodes[3]?.loop_group?.nodes).toEqual([
      expect.objectContaining({ id: 'b', kind: 'bash', script: 'true', runtime: 'sh' }),
    ]);
  });

  test('returns recommended filtered to listed names in declared order, or [] when none are declared', async () => {
    const recommended = async (app: OpenAPIHono, query: string): Promise<string[]> => {
      const response = await app.request(`/api/workflows${query}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { recommended: string[] }).recommended;
    };
    expect(await recommended(makeApp(), inDefault)).toEqual([]);

    // recommendedWorkflows references two listed workflows (in a non-discovery order)
    // plus one stale name that must be filtered out.
    mockDiscoverWorkflows.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource({ name: 'deploy' }, 'bundled'),
        makeTestWorkflowWithSource({ name: 'plan' }, 'project'),
        makeTestWorkflowWithSource({ name: 'fix' }, 'bundled'),
      ],
      errors: [],
    });
    await withProject(
      { '.archon/config.yaml': 'recommendedWorkflows: [fix, stale-name, plan]\n' },
      async (dir, app) => {
        expect(await recommended(app, `?cwd=${encodeURIComponent(dir)}`)).toEqual(['fix', 'plan']);
      }
    );
  });

  // #2213 — discovery records the keys the engine dropped; the console reads
  // this endpoint, so dropping the field here makes the warning unreachable on
  // the surface most authors edit workflows on.
  test('carries parseWarnings through to the response', async () => {
    mockDiscoverWorkflows.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource({ name: 'clean' }, 'project'),
        makeTestWorkflowWithSource({ name: 'gated' }, 'project', [
          "Node 'plan': unknown key 'interactive' will be ignored.",
        ]),
      ],
      errors: [],
    });

    const response = await makeApp().request(`/api/workflows${inDefault}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      workflows: { workflow: { name: string }; parseWarnings?: string[] }[];
    };
    // Absent (not an empty array) on a clean workflow — presence is the signal.
    expect(body.workflows[0].parseWarnings).toBeUndefined();
    expect(body.workflows[1].parseWarnings).toEqual([
      "Node 'plan': unknown key 'interactive' will be ignored.",
    ]);
  });
});

test('the removed validate route is not in the published API', async () => {
  const response = await makeApp().request('/api/openapi.json');
  expect(response.status).toBe(200);
  const doc = (await response.json()) as { paths: Record<string, unknown> };
  expect(doc.paths['/api/workflows/validate']).toBeUndefined();
});

// The builder's by-name routes are removed: a workflow is read, written and deleted as a file.
test('no route reads, saves or deletes a workflow by name, served or published', async () => {
  const app = makeApp();
  for (const init of [
    undefined,
    sendJson('PUT', { definition: { name: 'some-name' } }),
    { method: 'DELETE' },
  ]) {
    expect((await app.request(`/api/workflows/some-name${inDefault}`, init)).status).toBe(404);
  }
  const doc = (await (await app.request('/api/openapi.json')).json()) as {
    paths: Record<string, unknown>;
  };
  expect(doc.paths['/api/workflows']).toBeDefined();
  expect(doc.paths['/api/workflows/{name}']).toBeUndefined();
});

const X_WORKFLOW = 'name: x\ndescription: d\nnodes:\n  - id: a\n    bash: "true"\n';

/** The name and source of each workflow the list shows for `cwd` (already encoded). */
async function listed(app: OpenAPIHono, cwd: string): Promise<{ name: string; source: string }[]> {
  const response = await app.request(`/api/workflows?cwd=${cwd}`);
  expect(response.status).toBe(200);
  const { workflows } = (await response.json()) as {
    workflows: { workflow: { name: string }; source: string }[];
  };
  return workflows.map(({ workflow, source }) => ({ name: workflow.name, source }));
}

async function refusal(response: Response): Promise<[number, string | undefined]> {
  return [response.status, ((await response.json()) as { code?: string }).code];
}

describe('cwd resolution', () => {
  test('a stat failure other than ENOTDIR remains a server error', async () => {
    await withProject({}, async (dir, app) => {
      const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      const stat = spyOn(fs, 'statSync').mockImplementationOnce(() => {
        throw denied;
      });
      const errorLog = spyOn(getLog(), 'error').mockImplementation(() => undefined);
      try {
        const response = await app.request(`/api/workflows?cwd=${encodeURIComponent(dir)}`);
        expect(stat).toHaveBeenCalledWith(dir, { throwIfNoEntry: false });
        expect(response.status).toBe(500);
        expect(errorLog).toHaveBeenCalledTimes(1);
      } finally {
        errorLog.mockRestore();
        stat.mockRestore();
      }
    });
  });

  test('a cwd beneath a regular file is refused without an error log', async () => {
    await withProject({ 'README.md': '# not a directory\n' }, async (dir, app) => {
      const cwd = encodeURIComponent(join(dir, 'README.md', 'sub'));
      const errorLog = spyOn(getLog(), 'error').mockImplementation(() => undefined);
      try {
        expect(await refusal(await app.request(`/api/workflows?cwd=${cwd}`))).toEqual([
          400,
          'INVALID_CWD',
        ]);
        expect(errorLog).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    });
  });

  // These cases act on real files, so the list finds them through real discovery.
  beforeEach(() => mockDiscoverWorkflows.mockImplementation(realDiscoverWorkflows));
  afterEach(() => mockDiscoverWorkflows.mockImplementation(mockCatalog));

  test('every workflow route refuses a missing cwd', async () => {
    const app = makeApp();
    for (const [path, init] of [['/api/workflows', undefined]] as const) {
      expect(await refusal(await app.request(path, init))).toEqual([400, 'CWD_REQUIRED']);
    }
  });

  test('every route that reads a cwd refuses one outside every registered project', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'archon-wf-api-outside-'));
    try {
      await writeFile(join(outside, 'README.md'), '# not a directory\n');
      const app = makeApp();
      // An existing unregistered directory, a file, a path beneath that file, a missing
      // path and a relative spelling.
      for (const cwd of [
        outside,
        join(outside, 'README.md'),
        join(outside, 'README.md', 'sub'),
        join(outside, 'missing'),
        'tmp/project',
      ]) {
        const query = `?cwd=${encodeURIComponent(cwd)}`;
        for (const [path, init] of [[`/api/workflows${query}`, undefined]] as const) {
          expect(await refusal(await app.request(path, init))).toEqual([400, 'INVALID_CWD']);
        }
      }
      expect(await readdir(outside)).toEqual(['README.md']);
    } finally {
      await removeTempTree(outside);
    }
  });

  test.skipIf(process.platform === 'win32')(
    'refuses a symlink inside a project that leads out of it',
    async () => {
      const outside = await mkdtemp(join(tmpdir(), 'archon-wf-api-outside-'));
      try {
        await withProject({}, async (dir, app) => {
          await fsSymlink(outside, join(dir, 'escape'));
          const cwd = encodeURIComponent(join(dir, 'escape'));
          expect(await refusal(await app.request(`/api/workflows?cwd=${cwd}`))).toEqual([
            400,
            'INVALID_CWD',
          ]);
        });
      } finally {
        await removeTempTree(outside);
      }
    }
  );

  test('a cwd inside a repository acts on the project root: list', async () => {
    await withProject(
      { 'sub/.keep': '', '.archon/workflows/x.yaml': X_WORKFLOW },
      async (dir, app) => {
        const sub = encodeURIComponent(join(dir, 'sub'));
        expect(await listed(app, sub)).toContainEqual({ name: 'x', source: 'project' });
      }
    );
  });

  test('a workflow committed only on the branch of the checkout is named apart, not listed', async () => {
    await withProject(
      { '.archon/config.yaml': 'worktree: {baseBranch: base}\n' },
      async (dir, app) => {
        git(dir, 'branch', 'base');
        await mkdir(join(dir, '.archon/workflows'));
        await writeFile(join(dir, '.archon/workflows/x.yaml'), X_WORKFLOW);
        git(dir, 'add', '.archon/workflows');
        git(dir, 'commit', '-q', '-m', 'x');

        const response = await app.request(`/api/workflows?cwd=${encodeURIComponent(dir)}`);
        const list = workflowListResponseSchema.parse(await response.json());
        expect(list.workflows.map(entry => entry.workflow.name)).not.toContain('x');
        expect(list.notStartable).toEqual([
          { name: 'x', reason: 'branch_only', message: expect.any(String) },
        ]);
        expect(list.definitions).toMatchObject({ base: 'base', remote: null, fetchedAt: null });
      }
    );
  });

  test("a linked worktree outside the repository acts on its project's root", async () => {
    const worktree = join(await mkdtemp(join(tmpdir(), 'archon-wf-api-wt-')), 'wt');
    try {
      // The workflow is not committed, so only the project root holds it.
      await withProject({ '.archon/workflows/x.yaml': X_WORKFLOW }, async (dir, app) => {
        git(dir, 'worktree', 'add', '-q', worktree);
        const cwd = encodeURIComponent(worktree);
        expect(await listed(app, cwd)).toContainEqual({ name: 'x', source: 'project' });
      });
    } finally {
      await removeTempTree(dirname(worktree));
    }
  });

  test('a cwd spelled from the home directory resolves as core resolves it', async () => {
    await withProject({}, async (dir, app) => {
      const home = spyOn(os, 'homedir').mockReturnValue(dirname(dir));
      try {
        const cwd = encodeURIComponent(`~/${basename(dir)}`);
        expect((await app.request(`/api/workflows?cwd=${cwd}`)).status).toBe(200);
      } finally {
        home.mockRestore();
      }
    });
  });

  test.skipIf(process.platform !== 'darwin')(
    'accepts both the /var and /private/var spelling of a project',
    async () => {
      // /var is a symlink to /private/var on macOS; the project is stored by its real path.
      const dir = await mkdtemp('/private/var/tmp/archon-wf-api-alias-');
      gitRepo(dir);
      try {
        await withRegistered([dir], async () => {
          const app = makeApp();
          for (const cwd of [dir, dir.slice('/private'.length)]) {
            const response = await app.request(`/api/workflows?cwd=${encodeURIComponent(cwd)}`);
            expect(response.status).toBe(200);
          }
        });
      } finally {
        await removeTempTree(dir);
      }
    }
  );
});

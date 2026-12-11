import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { afterAll, afterEach, beforeEach, describe, test, expect, mock, spyOn } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { Codebase, ConversationLockManager, User } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync } from 'fs';
import { mkdir, mkdtemp, readdir, writeFile, symlink as fsSymlink } from 'fs/promises';
import { basename, dirname, join } from 'path';
import * as os from 'os';
import { tmpdir } from 'os';
import * as archonPaths from '@archon/paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { validationErrorHook } from './openapi-defaults';
import {
  makeTestComposedWorkflow,
  makeTestWorkflow,
  makeTestWorkflowWithSource,
} from '@archon/workflows/test-utils';
import { parseYaml } from '@archon/workflows/loader';
import * as userAiPrefsStore from '@archon/core/db/user-ai-prefs-store';
import * as userDb from '@archon/core/db/users';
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

// Default: returns a valid workflow. Use mockReturnValueOnce in tests that need a parse failure.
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

const mockLoadRepoConfig = mock(
  async (_repoPath: string) => ({}) as { recommendedWorkflows?: string[] }
);

mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  loadRepoConfig: mockLoadRepoConfig,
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
  getArchonWorkspacesPath: () => '/tmp/.archon/workspaces',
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

// Kept before the mock replaces it, for the tests that need what a save actually lists.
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

mock.module('@archon/core/db/conversations', () => ({}));
mock.module('@archon/core/db/isolation-environments', () => ({ withCheckoutRemoval: mock() }));
mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
}));
mock.module('@archon/core/db/workflow-events', () => ({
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
    default_branch: null,
    ai_assistant_type: null,
    kind: 'repo',
    commands: {},
    created_at: now,
    updated_at: now,
  };
}

/** An empty registered project: the cwd of a request that should find no project workflow. */
const defaultProject = realpathSync(mkdtempSync(join(tmpdir(), 'archon-wf-api-default-')));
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
  listCodebases: async () => registered,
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

function sendJson(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

/** Writes `files` (paths relative to a temp root) and registers that root while `act` runs. */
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

  test("serves each node's closed kind and leaves ids and edges as they are", async () => {
    const body = makeTestWorkflow({ name: 'body', nodes: [{ id: 'leaf', bash: 'true' }] });
    const deliver = makeTestWorkflow({
      name: 'deliver',
      nodes: [
        { id: 'sh', bash: 'echo []' },
        { id: 'gate', approval: { message: 'ok?' }, depends_on: ['sh'] },
        { id: 'child', workflow: 'other', depends_on: ['gate'] },
        {
          id: 'rounds',
          loop_group: { until_bash: 'true', max_iterations: 2, nodes: [{ id: 'b', bash: 'true' }] },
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
    const list = workflowListResponseSchema.parse(await response.json());
    const nodes = list.workflows[0]?.workflow.nodes ?? [];

    expect(nodes.map(({ id, kind, depends_on }) => ({ id, kind, depends_on }))).toEqual([
      { id: 'sh', kind: 'bash', depends_on: undefined },
      { id: 'gate', kind: 'approval', depends_on: ['sh'] },
      { id: 'child', kind: 'workflow', depends_on: ['gate'] },
      { id: 'rounds', kind: 'loop_group', depends_on: undefined },
      { id: 'fan', kind: 'compose_fan_out', depends_on: ['sh'] },
      { id: 'stop', kind: 'cancel', depends_on: ['child'] },
    ]);
    // The rest of a node is served as before: a shell step keeps its normalized fields.
    expect(nodes[0]).toMatchObject({ script: 'echo []', runtime: 'sh' });
    // A loop group's body nodes carry their closed kind too.
    expect(nodes[3]?.loop_group?.nodes).toEqual([
      expect.objectContaining({ id: 'b', kind: 'bash', script: 'true', runtime: 'sh' }),
    ]);
  });

  test('returns recommended filtered to discovered names in declared order, or [] when none are declared', async () => {
    const app = makeApp();
    mockLoadRepoConfig.mockResolvedValueOnce({});
    const none = (await (await app.request(`/api/workflows${inDefault}`)).json()) as {
      recommended: string[];
    };
    expect(none.recommended).toEqual([]);

    // recommendedWorkflows references two discovered workflows (in a non-discovery order)
    // plus one stale name that must be filtered out.
    mockDiscoverWorkflows.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource({ name: 'deploy' }, 'bundled'),
        makeTestWorkflowWithSource({ name: 'plan' }, 'project'),
        makeTestWorkflowWithSource({ name: 'fix' }, 'bundled'),
      ],
      errors: [],
    });
    mockLoadRepoConfig.mockResolvedValueOnce({
      recommendedWorkflows: ['fix', 'stale-name', 'plan'],
    });
    const response = await app.request(`/api/workflows${inDefault}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { recommended: string[] }).recommended).toEqual([
      'fix',
      'plan',
    ]);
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

describe('POST /api/workflows/validate', () => {
  test('reports each failing node as its own issue', async () => {
    mockParseWorkflow.mockReturnValueOnce({
      workflow: null,
      error: {
        filename: 'test.yaml',
        error: "DAG node validation failed: Node 'a': bad; Node 'b': worse",
        errorType: 'validation_error',
        problems: [
          { nodeId: 'a', message: "Node 'a': bad" },
          { nodeId: 'b', message: "Node 'b': worse" },
        ],
      },
    });

    const response = await makeApp().request(
      `/api/workflows/validate${inDefault}`,
      sendJson('POST', { definition: { name: 'w', description: 'd', nodes: [] } })
    );
    const body = (await response.json()) as {
      valid: boolean;
      errors: string[];
      issues: { level: string; nodeId?: string; message: string }[];
    };
    expect(body.valid).toBe(false);
    // The pre-existing field keeps its shape for older callers.
    expect(body.errors).toEqual(["DAG node validation failed: Node 'a': bad; Node 'b': worse"]);
    expect(body.issues.map(i => [i.level, i.nodeId, i.message])).toEqual([
      ['error', 'a', "Node 'a': bad"],
      ['error', 'b', "Node 'b': worse"],
    ]);
  });

  test("with a project, reports a node's missing command as an error on that node", async () => {
    await withProject({}, async (dir, app) => {
      mockParseWorkflow.mockReturnValueOnce({
        workflow: makeTestWorkflow({
          name: 'w',
          description: 'd',
          nodes: [{ id: 'run', command: 'no-such-command-xyz' }],
        }),
        error: null,
        warnings: ["Node 'run': unknown key 'x' will be ignored."],
      });

      const response = await app.request(
        `/api/workflows/validate?cwd=${dir}`,
        sendJson('POST', { definition: { name: 'w', description: 'd', nodes: [] } })
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        valid: boolean;
        issues: { level: string; nodeId?: string; field: string }[];
      };
      expect(body.valid).toBe(false);
      expect(body.issues).toContainEqual(
        expect.objectContaining({ level: 'error', nodeId: 'run', field: 'command' })
      );
      expect(body.issues.at(-1)).toEqual(
        expect.objectContaining({ level: 'warning', field: 'parse_warning' })
      );
    });
  });

  test("with a project, resolves model refs with the request user's AI preferences", async () => {
    const findUser = spyOn(userDb, 'findOrCreateUserByPlatformIdentity').mockImplementation(
      async (_platform, id) => ({ id: `user-${id}`, role: 'member' }) as User
    );
    const requirePrefs = spyOn(userAiPrefsStore, 'requireUserAiPrefs');
    registerBuiltinProviders();
    try {
      await withProject({}, async (dir, app) => {
        const validate = async (user?: string) => {
          mockParseWorkflow.mockReturnValueOnce({
            workflow: makeTestWorkflow({
              name: 'w',
              description: 'd',
              nodes: [{ id: 'ask', prompt: 'hi', model: '@reviewer' }],
            }),
            error: null,
            warnings: [],
          });
          const response = await app.request(`/api/workflows/validate?cwd=${dir}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(user ? { 'X-Archon-User': user } : {}),
            },
            body: JSON.stringify({ definition: { name: 'w', description: 'd', nodes: [] } }),
          });
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            valid: boolean;
            issues: { level: string; field: string; message: string; hint?: string }[];
          };
          return {
            valid: body.valid,
            issues: body.issues.filter(issue => issue.field === 'model'),
          };
        };

        requirePrefs.mockImplementation(async userId =>
          userId === 'user-ada'
            ? { aliases: { '@reviewer': { provider: 'claude', model: 'opus' } } }
            : {}
        );
        expect(await validate('ada')).toEqual({ valid: true, issues: [] });
        expect((await validate('bob')).issues).toHaveLength(1);
        const anonymous = await validate();
        expect(anonymous.issues).toHaveLength(1);
        expect(anonymous.issues[0]?.hint).not.toContain('archon doctor');

        requirePrefs.mockImplementation(async () => {
          throw new Error('db down');
        });
        const expectRefused = async () => {
          const { valid, issues } = await validate('ada');
          expect(valid).toBe(false);
          expect(issues).toEqual([
            expect.objectContaining({
              level: 'error',
              hint: expect.stringContaining('archon doctor'),
            }),
          ]);
          expect(JSON.stringify(issues)).not.toContain('db down');
        };
        await expectRefused();

        // A named user whose record cannot be read has unknown preferences, not none.
        requirePrefs.mockImplementation(async () => ({}));
        findUser.mockImplementation(async () => {
          throw new Error('db down');
        });
        await expectRefused();
      });
    } finally {
      clearRegistry();
      requirePrefs.mockRestore();
      findUser.mockRestore();
    }
  });
});

test('a request without a usable definition body is refused with 400', async () => {
  const app = makeApp();
  for (const [path, init] of [
    ['/api/workflows/validate', sendJson('POST', { other: 'data' })],
    ['/api/workflows/validate', sendJson('POST', 'not json at all {{{')],
  ] as const) {
    expect((await app.request(path, init)).status).toBe(400);
  }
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

function gitRepo(dir: string): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init'
  );
}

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
  // These cases act on real files, so the list finds them through real discovery.
  beforeEach(() => mockDiscoverWorkflows.mockImplementation(realDiscoverWorkflows));
  afterEach(() => mockDiscoverWorkflows.mockImplementation(mockCatalog));

  test('every workflow route refuses a missing cwd', async () => {
    const app = makeApp();
    for (const [path, init] of [
      ['/api/workflows', undefined],
      ['/api/workflows/validate', sendJson('POST', { definition: { name: 'w', nodes: [] } })],
    ] as const) {
      expect(await refusal(await app.request(path, init))).toEqual([400, 'CWD_REQUIRED']);
    }
  });

  test('every route that reads a cwd refuses one outside every registered project', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'archon-wf-api-outside-'));
    try {
      await writeFile(join(outside, 'README.md'), '# not a directory\n');
      const app = makeApp();
      // An existing unregistered directory, a regular file in it, a missing path and a
      // relative spelling.
      for (const cwd of [
        outside,
        join(outside, 'README.md'),
        join(outside, 'missing'),
        'tmp/project',
      ]) {
        const query = `?cwd=${encodeURIComponent(cwd)}`;
        for (const [path, init] of [
          [`/api/workflows${query}`, undefined],
          [
            `/api/workflows/validate${query}`,
            sendJson('POST', { definition: { name: 'w', nodes: [] } }),
          ],
        ] as const) {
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

  test('a cwd inside a repository acts on the project root: list and validate', async () => {
    await withProject(
      {
        'sub/.keep': '',
        '.archon/commands/only-at-root.md': '# only at root',
        '.archon/workflows/x.yaml': X_WORKFLOW,
      },
      async (dir, app) => {
        gitRepo(dir);
        const sub = encodeURIComponent(join(dir, 'sub'));
        expect(await listed(app, sub)).toContainEqual({ name: 'x', source: 'project' });

        // A command only the project root holds resolves from the subdirectory.
        mockParseWorkflow.mockReturnValueOnce({
          workflow: makeTestWorkflow({
            name: 'w',
            description: 'd',
            nodes: [{ id: 'run', command: 'only-at-root' }],
          }),
          error: null,
          warnings: [],
        });
        const validated = await app.request(
          `/api/workflows/validate?cwd=${sub}`,
          sendJson('POST', { definition: { name: 'w', description: 'd', nodes: [] } })
        );
        expect(validated.status).toBe(200);
        const { issues } = (await validated.json()) as { issues: { field: string }[] };
        expect(issues.filter(issue => issue.field === 'command')).toEqual([]);
      }
    );
  });

  test("a linked worktree outside the repository acts on its project's root", async () => {
    const worktree = join(await mkdtemp(join(tmpdir(), 'archon-wf-api-wt-')), 'wt');
    try {
      // The workflow is not committed, so only the project root holds it.
      await withProject({ '.archon/workflows/x.yaml': X_WORKFLOW }, async (dir, app) => {
        gitRepo(dir);
        execFileSync('git', ['-C', dir, 'worktree', 'add', '-q', worktree], { stdio: 'ignore' });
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

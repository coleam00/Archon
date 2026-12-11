import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { afterAll, afterEach, beforeEach, describe, test, expect, mock, spyOn } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { Codebase, ConversationLockManager, User } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync } from 'fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
  symlink as fsSymlink,
} from 'fs/promises';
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

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  getConversationCheckoutFor: mock(async () => null),
  selectConversationProject: mock(async (_id: string, project: string) => ({
    project,
    generation: 0,
  })),
}));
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
    ['/api/workflows/my-workflow', sendJson('PUT', { other: 'data' })],
  ] as const) {
    expect((await app.request(path, init)).status).toBe(400);
  }
});

test('a workflow name that could climb out of the workflows folder is refused', async () => {
  const app = makeApp();
  for (const init of [undefined, sendJson('PUT', { definition: { name: 'test' } })]) {
    const response = await app.request(`/api/workflows/..secret${inDefault}`, init);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('Invalid workflow name');
  }
});

describe('GET /api/workflows/:name', () => {
  test('an installed workflow resolves by its exact qualified name; a support name does not', async () => {
    const app = makeApp();
    const catalog = async (): Promise<{
      workflows: ReturnType<typeof makeTestWorkflowWithSource>[];
      support: ReturnType<typeof makeTestWorkflowWithSource>[];
      errors: never[];
    }> => ({
      workflows: [
        makeTestWorkflowWithSource({ name: 'acme/kit:review', description: 'Review' }, 'installed'),
      ],
      support: [
        makeTestWorkflowWithSource({ name: 'acme/kit:helper', description: 'H' }, 'installed'),
      ],
      errors: [],
    });
    mockDiscoverWorkflows.mockImplementationOnce(catalog);
    const found = await app.request(`/api/workflows/acme%2Fkit%3Areview${inDefault}`);
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({
      source: 'installed',
      filename: 'acme/kit:review',
      workflow: { name: 'acme/kit:review' },
    });
    for (const name of ['ACME/Kit:Review', 'acme/kit:helper']) {
      mockDiscoverWorkflows.mockImplementationOnce(catalog);
      const refused = await app.request(`/api/workflows/${encodeURIComponent(name)}${inDefault}`);
      expect(refused.status).toBe(404);
    }
  });
});

test('PUT and DELETE refuse a source other than project or global', async () => {
  const app = makeApp();
  for (const init of [
    sendJson('PUT', {
      definition: { name: 'some-workflow', description: 'x', nodes: [{ id: 'a', command: 'a' }] },
    }),
    { method: 'DELETE' },
  ]) {
    const response = await app.request(
      `/api/workflows/some-workflow${inDefault}&source=bundled`,
      init
    );
    expect(response.status).toBe(400);
  }
});

const PACK_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  kind: 'workflow-pack',
  name: 'demo-pack',
  description: 'demo',
  entrypoints: { one: 'one/one.yaml' },
});

async function withHome(home: string, act: () => Promise<void>): Promise<void> {
  const previous = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = home;
  try {
    await act();
  } finally {
    if (previous === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = previous;
  }
}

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

function save(name = 'x'): RequestInit {
  return sendJson('PUT', {
    definition: { name, description: 'd', nodes: [{ id: 'a', bash: 'true' }] },
  });
}

async function refusal(response: Response): Promise<[number, string | undefined]> {
  return [response.status, ((await response.json()) as { code?: string }).code];
}

describe('cwd resolution', () => {
  // These cases act on real files, so the by-name routes find them through real discovery.
  beforeEach(() => mockDiscoverWorkflows.mockImplementation(realDiscoverWorkflows));
  afterEach(() => mockDiscoverWorkflows.mockImplementation(mockCatalog));

  test('every workflow route refuses a missing cwd, a global save or delete included', async () => {
    const home = await mkdtemp(join(tmpdir(), 'archon-home-'));
    try {
      await withHome(home, async () => {
        const app = makeApp();
        for (const [path, init] of [
          ['/api/workflows', undefined],
          ['/api/workflows/archon-review', undefined],
          ['/api/workflows/validate', sendJson('POST', { definition: { name: 'w', nodes: [] } })],
          ['/api/workflows/x', save()],
          ['/api/workflows/x', { method: 'DELETE' }],
          ['/api/workflows/x?source=global', save()],
          ['/api/workflows/x?source=global', { method: 'DELETE' }],
        ] as const) {
          expect(await refusal(await app.request(path, init))).toEqual([400, 'CWD_REQUIRED']);
        }
        expect(await readdir(home)).toEqual([]);
      });
    } finally {
      await removeTempTree(home);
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
          [`/api/workflows/archon-review${query}`, undefined],
          [
            `/api/workflows/validate${query}`,
            sendJson('POST', { definition: { name: 'w', nodes: [] } }),
          ],
          [`/api/workflows/x${query}`, save()],
          [`/api/workflows/x${query}`, { method: 'DELETE' }],
          [`/api/workflows/x${query}&source=global`, { method: 'DELETE' }],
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
          expect(await refusal(await app.request(`/api/workflows/x?cwd=${cwd}`, save()))).toEqual([
            400,
            'INVALID_CWD',
          ]);
          expect(await readdir(outside)).toEqual([]);
        });
      } finally {
        await removeTempTree(outside);
      }
    }
  );

  /**
   * Links `.archon/workflows/triage` to `target(dir)`, which holds `review.yaml`, then PUTs
   * and DELETEs `triage/review` from a subdirectory and checks both are refused and the
   * file stays as it was.
   */
  async function expectRefusedThroughLink(
    files: Record<string, string>,
    target: (dir: string) => Promise<string>
  ): Promise<void> {
    const content = 'name: triage/review\nnodes: []\n';
    await withProject({ ...files, 'sub/.keep': '' }, async (dir, app) => {
      gitRepo(dir);
      const linked = await target(dir);
      await mkdir(linked, { recursive: true });
      await writeFile(join(linked, 'review.yaml'), content);
      await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
      await fsSymlink(linked, join(dir, '.archon', 'workflows', 'triage'));
      const url = `/api/workflows/triage%2Freview?cwd=${encodeURIComponent(join(dir, 'sub'))}`;
      expect((await app.request(url, save('triage/review'))).status).toBe(400);
      expect((await app.request(url, { method: 'DELETE' })).status).toBe(400);
      expect(await readdir(linked)).toEqual(['review.yaml']);
      expect(await readFile(join(linked, 'review.yaml'), 'utf-8')).toBe(content);
    });
  }

  test.skipIf(process.platform === 'win32')(
    "refuses a save or delete that a link leads into the project's other files",
    // `.archon/commands` is in `.archon/` but not its workflow folder; the manifest is not
    // a workflow pack, so the project gets no pack-root exception for it.
    () =>
      expectRefusedThroughLink(
        { 'archon-plugin.json': JSON.stringify({ kind: 'provider', name: 'not-a-pack' }) },
        async dir => join(dir, '.archon', 'commands')
      )
  );

  test.skipIf(process.platform === 'win32').each([
    ['inside the project', (project: string) => join(project, 'elsewhere.yaml')],
    ['outside the project', (project: string) => join(dirname(project), 'gone.yaml')],
  ] as const)(
    'refuses to save over a workflow link whose target %s does not exist',
    async (_label, target) => {
      // The project and the outside target share one scratch parent, so a failing run that
      // creates the target still leaves nothing behind.
      const parent = realpathSync(await mkdtemp(join(tmpdir(), 'archon-wf-api-dangling-')));
      try {
        const dir = join(parent, 'project');
        await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
        await fsSymlink(target(dir), join(dir, '.archon', 'workflows', 'x.yaml'));
        await withRegistered([dir], async () => {
          const response = await makeApp().request(
            `/api/workflows/x?cwd=${encodeURIComponent(dir)}`,
            save()
          );
          // Discovery cannot read the dangling file, so `x` is its load error: 500.
          expect(response.status).toBe(500);
        });
        await expect(access(target(dir))).rejects.toThrow();
      } finally {
        await removeTempTree(parent);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    "refuses to save through a workflow file that links into the project's other files",
    async () => {
      const command = '# a command, not a workflow\n';
      await withProject({ '.archon/commands/x.md': command }, async (dir, app) => {
        await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
        await fsSymlink(
          join(dir, '.archon', 'commands', 'x.md'),
          join(dir, '.archon', 'workflows', 'x.yaml')
        );
        const response = await app.request(
          `/api/workflows/x?cwd=${encodeURIComponent(dir)}`,
          save()
        );
        expect(response.status).toBe(400);
        expect(await readFile(join(dir, '.archon', 'commands', 'x.md'), 'utf-8')).toBe(command);
      });
    }
  );

  test.skipIf(process.platform === 'win32').each([
    ['a project', {}],
    ['a project that is itself a pack folder', { 'archon-plugin.json': PACK_MANIFEST }],
  ] as const)('refuses a save or delete that a link leads out of %s', async (_label, files) => {
    const outside = await mkdtemp(join(tmpdir(), 'archon-wf-api-outside-'));
    try {
      await expectRefusedThroughLink(files, async () => outside);
    } finally {
      await removeTempTree(outside);
    }
  });

  test('a cwd inside a repository acts on the project root: save, list, get and validate', async () => {
    await withProject(
      { 'sub/.keep': '', '.archon/commands/only-at-root.md': '# only at root' },
      async (dir, app) => {
        gitRepo(dir);
        const sub = encodeURIComponent(join(dir, 'sub'));
        expect((await app.request(`/api/workflows/x?cwd=${sub}`, save())).status).toBe(200);
        await access(join(dir, '.archon', 'workflows', 'x.yaml'));
        await expect(access(join(dir, 'sub', '.archon'))).rejects.toThrow();

        const listed = (await (await app.request(`/api/workflows?cwd=${sub}`)).json()) as {
          workflows: { workflow: { name: string }; source: string }[];
        };
        expect(listed.workflows).toContainEqual(
          expect.objectContaining({
            workflow: expect.objectContaining({ name: 'x' }),
            source: 'project',
          })
        );

        const got = await app.request(`/api/workflows/x?cwd=${sub}`);
        expect(got.status).toBe(200);
        expect(await got.json()).toMatchObject({ source: 'project', filename: 'x.yaml' });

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
      await withProject({}, async (dir, app) => {
        gitRepo(dir);
        execFileSync('git', ['-C', dir, 'worktree', 'add', '-q', worktree], { stdio: 'ignore' });
        const cwd = encodeURIComponent(worktree);
        expect((await app.request(`/api/workflows/x?cwd=${cwd}`, save())).status).toBe(200);
        await access(join(dir, '.archon', 'workflows', 'x.yaml'));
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

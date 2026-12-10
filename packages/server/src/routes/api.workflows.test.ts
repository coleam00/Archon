import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { afterAll, describe, test, expect, mock, spyOn } from 'bun:test';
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
import * as packLayout from '@archon/workflows/pack-layout';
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

const mockDiscoverWorkflows = mock<
  (...args: Parameters<typeof discoverWorkflowsWithConfig>) => Promise<unknown>
>(async () => ({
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
}));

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
mock.module('@archon/workflows/defaults', () => ({
  BUNDLED_WORKFLOWS: {
    'archon-review': 'name: archon-review\ndescription: Archon Review\nnodes: []',
    test: 'name: legacy\ndescription: Filename collision\nnodes: []',
    'definition-file': 'name: test\ndescription: Declared name match\nnodes: []',
  },
  BUNDLED_COMMANDS: {
    'archon-review': '# archon-review command',
  },
  isBinaryBuild: mock(() => false),
}));

// Note: @archon/core/defaults/bundled-defaults is NOT mocked.
// The real implementations are used. isBinaryBuild() returns false in Bun test environment, and
// the filesystem paths used by the routes point to non-existent directories, so access/readFile/unlink
// calls naturally fail with ENOENT without needing to mock fs/promises (which would leak globally).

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
import { getLog } from './api-route-kit';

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

/** Runs `act` with ARCHON_HOME pointed at `home`, restoring the previous value after. */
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

/** Points the app's bundled workflow root at `root` while `act` runs. */
async function withBundledRoot(root: string, act: () => Promise<void>): Promise<void> {
  const spy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(root);
  try {
    await act();
  } finally {
    spy.mockRestore();
  }
}

const PACK_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  kind: 'workflow-pack',
  name: 'demo-pack',
  description: 'demo',
  entrypoints: { one: 'one/one.yaml' },
});
const CROWDED_PACKAGE = {
  '.archon/workflows/author-pack/test/one.yaml': 'name: one\nnodes: []\n',
  '.archon/workflows/author-pack/test/two.yaml': 'name: two\nnodes: []\n',
};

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
          loop_group: { until: 'DONE', max_iterations: 2, nodes: [{ id: 'b', bash: 'true' }] },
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
  test('returns 404 when workflow not found', async () => {
    expect(
      (await makeApp().request(`/api/workflows/nonexistent-workflow${inDefault}`)).status
    ).toBe(404);
  });

  test('an installed workflow resolves through discovery; a support name or project copy does not', async () => {
    const app = makeApp();
    const catalog = async (): Promise<{
      workflows: ReturnType<typeof makeTestWorkflowWithSource>[];
      support: ReturnType<typeof makeTestWorkflowWithSource>[];
      errors: never[];
    }> => ({
      workflows: [
        makeTestWorkflowWithSource({ name: 'acme/kit:review', description: 'Review' }, 'installed'),
        // A project file declaring the same name is dropped by discovery; this one is
        // here to prove the route never answers with a non-installed entry.
        makeTestWorkflowWithSource({ name: 'acme/kit:copied', description: 'Copy' }, 'project'),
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
    // No file exists for these either, so the file lookups that follow also miss.
    for (const name of ['ACME/Kit:Review', 'acme/kit:helper', 'acme/kit:copied']) {
      mockDiscoverWorkflows.mockImplementationOnce(catalog);
      const refused = await app.request(`/api/workflows/${encodeURIComponent(name)}${inDefault}`);
      expect(refused.status).toBe(404);
    }
  });

  // Windows forbids `:` in a file name, so this workflow cannot exist there.
  test.skipIf(process.platform === 'win32')(
    'a project workflow whose name contains a colon still opens from its file',
    async () => {
      await withProject(
        {
          '.archon/workflows/build:prod.yaml':
            'name: build:prod\ndescription: d\nnodes:\n  - id: a\n    bash: echo\n',
        },
        async (dir, app) => {
          const response = await app.request(
            `/api/workflows/${encodeURIComponent('build:prod')}?cwd=${dir}`
          );
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'project',
            filename: 'build:prod.yaml',
          });
        }
      );
    }
  );

  test('returns a bundled workflow with its definition shape and authored form', async () => {
    const response = await makeApp().request(`/api/workflows/archon-review${inDefault}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      source: string;
      filename: string;
      workflow: Record<string, unknown>;
      authored?: unknown;
    };
    expect(body.source).toBe('bundled');
    expect(body.filename).toBe('archon-review.yaml');
    // Guard against silent spec drift if engine's workflowBaseSchema drops or renames fields
    expect(typeof body.workflow.name).toBe('string');
    expect(typeof body.workflow.description).toBe('string');
    expect(Array.isArray(body.workflow.nodes)).toBe(true);
    expect(body.authored).toEqual({
      name: 'archon-review',
      description: 'Archon Review',
      nodes: [],
    });
  });

  test('resolves a bundled workflow by declared name when its filename stem collides', async () => {
    const response = await makeApp().request(`/api/workflows/test${inDefault}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      source: 'bundled',
      filename: 'definition-file.yaml',
      workflow: { name: 'test' },
    });
  });

  test('returns the authored (un-normalized) form of a project workflow alongside it', async () => {
    // The builder edits the authored shape; the normalized `workflow` cannot be
    // saved back (the server's own validate rejects it), so the raw file must reach it.
    await withProject(
      {
        '.archon/workflows/authored.yaml':
          'name: authored\r\ndescription: "Raw\r\n  workflow"\r\nnodes:\r\n  - id: plan\r\n    command: plan\r\n    settingSources: []\r\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/authored?cwd=${dir}`);
        expect(response.status).toBe(200);
        expect(((await response.json()) as { authored?: unknown }).authored).toEqual({
          name: 'authored',
          description: 'Raw workflow',
          nodes: [{ id: 'plan', command: 'plan', settingSources: [] }],
        });
      }
    );
  });

  test('returns project workflow when file uses .yml extension (matches discovery)', async () => {
    await withProject(
      {
        '.archon/workflows/phase-0-spike.yml':
          'name: phase-0-spike\ndescription: Spike\nnodes:\n  - id: plan\n    command: plan\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/phase-0-spike?cwd=${dir}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          source: 'project',
          filename: 'phase-0-spike.yml',
        });
      }
    );
  });

  test('returns a namespaced workflow (one subfolder deep) via percent-encoded slash, whether or not it declares the namespace', async () => {
    for (const declared of ['review', 'triage/review']) {
      await withProject(
        { '.archon/workflows/triage/review.yaml': `name: ${declared}\nnodes: []\n` },
        async (dir, app) => {
          const response = await app.request(`/api/workflows/triage%2Freview?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'project',
            filename: 'triage/review.yaml',
            workflow: { name: declared },
          });
        }
      );
    }
  });

  test('returns home-scoped workflow with source:global when its file uses .yml extension', async () => {
    await withProject(
      {
        'home/workflows/home-yml-only.yml':
          'name: home-yml-only\ndescription: Home-scoped .yml workflow\nnodes:\n  - id: plan\n    command: plan\n',
      },
      async (dir, app) => {
        await withHome(join(dir, 'home'), async () => {
          // An empty project → no project workflow, falls through to home-scope
          const response = await app.request(`/api/workflows/home-yml-only${inDefault}`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'global',
            filename: 'home-yml-only.yml',
          });
        });
      }
    );
  });

  test('returns a source-build bundled pack workflow when its file uses .yml extension', async () => {
    await withProject(
      {
        'workflows/some-pack/flow/default-yml-wf.yml':
          'name: default-yml-wf\ndescription: Default .yml workflow\nnodes:\n  - id: plan\n    command: plan\n',
      },
      async (dir, app) => {
        // Home-scope stays at a nonexistent path so the handler falls through to bundled.
        await withHome(join(dir, 'nonexistent-home'), () =>
          withBundledRoot(join(dir, 'workflows'), async () => {
            const response = await app.request(`/api/workflows/default-yml-wf${inDefault}`);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
              source: 'bundled',
              filename: 'some-pack/flow/default-yml-wf.yml',
            });
          })
        );
      }
    );
  });

  test('returns 500 when home-scoped workflow file is malformed YAML', async () => {
    await withProject({ 'home/workflows/broken.yaml': 'invalid: [yaml' }, async (dir, app) => {
      await withHome(join(dir, 'home'), async () => {
        mockParseWorkflow.mockReturnValueOnce({
          workflow: null,
          error: { filename: 'broken.yaml', error: 'unexpected token', errorType: 'parse_error' },
        });

        const response = await app.request(`/api/workflows/broken${inDefault}`);
        expect(response.status).toBe(500);
        expect(((await response.json()) as { error: string }).error).toContain('invalid');
      });
    });
  });

  test('project-scope shadows home-scope when same filename exists in both', async () => {
    await withProject(
      {
        '.archon/workflows/shared.yaml': 'name: shared\ndescription: project version\nnodes: []\n',
        'home/workflows/shared.yaml': 'name: shared\ndescription: home version\nnodes: []\n',
      },
      async (dir, app) => {
        await withHome(join(dir, 'home'), async () => {
          const response = await app.request(`/api/workflows/shared?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'project',
            authored: { description: 'project version' },
          });
        });
      }
    );
  });

  // The loader refuses `v1..2` but names it, so the project file is not `review` and the
  // home workflow discovery lists under that name is the one GET returns.
  test('a project file refused under another declared name does not hide the home workflow', async () => {
    await withProject(
      {
        '.archon/workflows/review.yaml': 'name: "v1..2"\ndescription: Refused\nnodes: []\n',
        'home/workflows/review.yaml': 'name: review\ndescription: Home review\nnodes: []\n',
      },
      async (dir, app) => {
        await withHome(join(dir, 'home'), async () => {
          mockParseWorkflow.mockReturnValueOnce({
            workflow: null,
            error: {
              filename: 'review.yaml',
              workflowName: 'v1..2',
              error: "Invalid workflow name 'v1..2'",
              errorType: 'validation_error',
            },
          });
          const response = await app.request(`/api/workflows/review?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'global',
            authored: { description: 'Home review' },
          });
        });
      }
    );
  });

  test('returns a project packaged workflow by its declared name', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/release-flow/definition.yaml':
          'name: test\ndescription: Packaged\nnodes:\n  - id: plan\n    command: plan\n',
        '.archon/workflows/test.yaml': 'name: legacy\ndescription: Filename collision\nnodes: []\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          source: 'project',
          filename: 'author-pack/release-flow/definition.yaml',
        });
      }
    );
  });

  test('surfaces malformed YAML in the requested packaged workflow', async () => {
    await withProject(
      { '.archon/workflows/author-pack/test/definition.yaml': 'name: [invalid\nnodes: []\n' },
      async (dir, app) => {
        mockParseWorkflow.mockReturnValueOnce({
          workflow: null,
          error: {
            filename: 'definition.yaml',
            error: 'unexpected token',
            errorType: 'parse_error',
          },
        });
        const response = await app.request(`/api/workflows/test?cwd=${dir}`);
        expect(response.status).toBe(500);
        expect(await response.text()).toContain('unexpected token');
      }
    );
  });

  test('finds a refused packaged workflow by its declared name when folder and file differ', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/some-folder/some-file.yaml': 'name: declared\nnodes: []\n',
      },
      async (dir, app) => {
        // The loader names a refusal it raised after reading the workflow's name.
        mockParseWorkflow.mockReturnValueOnce({
          workflow: null,
          error: {
            filename: 'some-file.yaml',
            workflowName: 'declared',
            error: "Node 'check': named schemas need a packaged workflow",
            errorType: 'validation_error',
          },
        });
        const response = await app.request(`/api/workflows/declared?cwd=${dir}`);
        expect(response.status).toBe(500);
        expect(await response.text()).toContain('named schemas need a packaged workflow');
      }
    );
  });

  test('surfaces the load error of a malformed packaged workflow folder', async () => {
    for (const [files, token] of [
      [CROWDED_PACKAGE, 'found 2'],
      [
        { '.archon/workflows/author-pack/test..v2/test.yaml': 'name: test\nnodes: []\n' },
        'test..v2',
      ],
    ] as const) {
      await withProject(files, async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`);
        expect(response.status).toBe(500);
        expect(((await response.json()) as { error: string }).error).toContain(token);
      });
    }
  });

  test("opens a packaged workflow whose name a malformed folder's YAML stem shares", async () => {
    await withProject(
      {
        '.archon/workflows/team/flow/flow.yaml': 'name: flow\nnodes: []\n',
        '.archon/workflows/team/crowded/flow.yaml': 'name: flow\nnodes: []\n',
        '.archon/workflows/team/crowded/two.yaml': 'name: two\nnodes: []\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/flow?cwd=${dir}`);
        expect(response.status).toBe(200);
        expect(((await response.json()) as { filename: string }).filename).toBe(
          'team/flow/flow.yaml'
        );
      }
    );
  });

  test('a malformed packaged folder does not answer to other workflow names', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/good/good.yaml': 'name: good\nnodes: []\n',
        '.archon/workflows/author-pack/crowded/one.yaml': 'name: one\nnodes: []\n',
        '.archon/workflows/author-pack/crowded/two.yaml': 'name: two\nnodes: []\n',
      },
      async (dir, app) => {
        expect((await app.request(`/api/workflows/good?cwd=${dir}`)).status).toBe(200);
        expect((await app.request(`/api/workflows/absent-flow?cwd=${dir}`)).status).toBe(404);
      }
    );
  });

  test('fails the lookup when a packaged workflow folder cannot be read', async () => {
    // Permission bits cannot make a directory unreadable on Windows or as root, so the
    // folder read failure is injected at the pack-layout seam.
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const readFoldersSpy = spyOn(packLayout, 'readPackWorkflowFolders').mockResolvedValue({
      folders: [
        {
          kind: 'error',
          folder: 'locked',
          error: packLayout.fileSystemError('author-pack/locked', 'Directory read', denied),
          yamlFiles: [],
        },
      ],
    });
    try {
      await withProject({ '.archon/workflows/author-pack/locked/.keep': '' }, async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`);
        expect(response.status).toBe(500);
        expect(((await response.json()) as { error: string }).error).toBe(
          'Failed to read workflow'
        );
      });
    } finally {
      readFoldersSpy.mockRestore();
    }
  });

  test('classifies a package in the app workflow root as bundled', async () => {
    await withProject(
      { '.archon/workflows/author-pack/release-flow/definition.yaml': 'name: test\nnodes: []\n' },
      async (dir, app) => {
        await withBundledRoot(join(dir, '.archon', 'workflows'), async () => {
          const response = await app.request(`/api/workflows/test?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(((await response.json()) as { source: string }).source).toBe('bundled');
        });
      }
    );
  });

  test('a malformed package in the app workflow root does not hide a home workflow of that name', async () => {
    await withProject(
      { ...CROWDED_PACKAGE, 'home/workflows/test.yaml': 'name: test\nnodes: []\n' },
      async (dir, app) => {
        await withHome(join(dir, 'home'), () =>
          withBundledRoot(join(dir, '.archon', 'workflows'), async () => {
            const response = await app.request(`/api/workflows/test?cwd=${dir}`);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
              source: 'global',
              filename: 'test.yaml',
            });
          })
        );
      }
    );
  });

  test('keeps a flat workflow in the app workflow root project-scoped', async () => {
    await withProject(
      { '.archon/workflows/test.yaml': 'name: test\nnodes: []\n' },
      async (dir, app) => {
        await withBundledRoot(join(dir, '.archon', 'workflows'), async () => {
          const response = await app.request(`/api/workflows/test?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            source: 'project',
            filename: 'test.yaml',
          });
        });
      }
    );
  });
});

describe('PUT /api/workflows/:name', () => {
  test('refuses a project save without a cwd and writes nothing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'archon-home-put-'));
    try {
      await withHome(home, async () => {
        const response = await makeApp().request(
          '/api/workflows/my-workflow',
          sendJson('PUT', {
            definition: {
              name: 'my-workflow',
              description: 'test',
              nodes: [{ id: 'n1', command: 'assist' }],
            },
          })
        );
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain('cwd is required');
        expect(await readdir(home)).toEqual([]);
        expect(await readdir(defaultProject)).toEqual([]);
      });
    } finally {
      await removeTempTree(home);
    }
  });

  test('returns 400 when definition fails validation', async () => {
    mockParseWorkflow.mockReturnValueOnce({
      workflow: null,
      error: {
        filename: 'test.yaml',
        error: 'missing required fields',
        errorType: 'validation_error',
      },
    });
    const response = await makeApp().request(
      `/api/workflows/my-workflow${inDefault}`,
      sendJson('PUT', { definition: { name: 'my-workflow', description: 'bad' } })
    );
    expect(response.status).toBe(400);
  });

  test('saves valid workflow and returns parsed workflow with source:project', async () => {
    await withProject({}, async (dir, app) => {
      const response = await app.request(
        `/api/workflows/my-workflow?cwd=${dir}`,
        sendJson('PUT', {
          definition: {
            name: 'my-workflow',
            description: 'Test',
            nodes: [{ id: 'plan', command: 'plan' }],
          },
        })
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        workflow: { name: 'my-workflow' },
        filename: 'my-workflow.yaml',
        source: 'project',
      });
    });
  });

  test('saves valid workflow to ARCHON_HOME workflows when source=global', async () => {
    const home = await mkdtemp(join(tmpdir(), 'archon-home-put-global-'));
    try {
      await withHome(home, async () => {
        const response = await makeApp().request(
          `/api/workflows/global-workflow?source=global&cwd=${encodeURIComponent(defaultProject)}`,
          sendJson('PUT', {
            definition: {
              name: 'global-workflow',
              description: 'Global workflow',
              nodes: [{ id: 'plan', command: 'plan' }],
            },
          })
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          filename: 'global-workflow.yaml',
          source: 'global',
        });
        expect(await readFile(join(home, 'workflows', 'global-workflow.yaml'), 'utf-8')).toContain(
          'name: global-workflow'
        );
      });
    } finally {
      await removeTempTree(home);
    }
  });

  test('updates a packaged workflow in place instead of creating a flat duplicate', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/release-flow/definition.yaml':
          'name: test\ndescription: Before\nnodes: []\n',
        '.archon/workflows/test.yaml': 'name: legacy\ndescription: Filename collision\nnodes: []\n',
      },
      async (dir, app) => {
        const response = await app.request(
          `/api/workflows/test?cwd=${dir}`,
          sendJson('PUT', { definition: { name: 'test', description: 'After', nodes: [] } })
        );
        expect(response.status).toBe(200);
        expect(((await response.json()) as { filename: string }).filename).toBe(
          'author-pack/release-flow/definition.yaml'
        );
        const workflows = join(dir, '.archon', 'workflows');
        expect(
          await readFile(join(workflows, 'author-pack/release-flow/definition.yaml'), 'utf-8')
        ).toContain('description: After');
        expect(await readFile(join(workflows, 'test.yaml'), 'utf-8')).toContain(
          'description: Filename collision'
        );
      }
    );
  });

  test('does not update either package when declared workflow names collide', async () => {
    const firstContent = 'name: test\ndescription: First\nnodes: []\n';
    const secondContent = 'name: test\ndescription: Second\nnodes: []\n';
    await withProject(
      {
        '.archon/workflows/pack-a/flow-a/a.yaml': firstContent,
        '.archon/workflows/pack-b/flow-b/b.yaml': secondContent,
      },
      async (dir, app) => {
        const response = await app.request(
          `/api/workflows/test?cwd=${dir}`,
          sendJson('PUT', { definition: { name: 'test', description: 'After', nodes: [] } })
        );
        expect(response.status).toBe(500);
        const workflows = join(dir, '.archon', 'workflows');
        expect(await readFile(join(workflows, 'pack-a/flow-a/a.yaml'), 'utf-8')).toBe(firstContent);
        expect(await readFile(join(workflows, 'pack-b/flow-b/b.yaml'), 'utf-8')).toBe(
          secondContent
        );
      }
    );
  });

  test('refuses to save when the name matches a malformed packaged workflow folder', async () => {
    await withProject(CROWDED_PACKAGE, async (dir, app) => {
      const response = await app.request(
        `/api/workflows/test?cwd=${dir}`,
        sendJson('PUT', { definition: { name: 'test', nodes: [] } })
      );
      expect(response.status).toBe(500);
      expect(((await response.json()) as { detail?: string }).detail).toContain('found 2');
      const workflows = join(dir, '.archon', 'workflows');
      await expect(access(join(workflows, 'test.yaml'))).rejects.toThrow();
      for (const [path, content] of Object.entries(CROWDED_PACKAGE)) {
        expect(await readFile(join(dir, path), 'utf-8')).toBe(content);
      }
    });
  });

  test('refuses to overwrite a packaged workflow in the app bundled root', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/release-flow/definition.yaml':
          'name: test\ndescription: Before\nnodes: []\n',
      },
      async (dir, app) => {
        const workflows = join(dir, '.archon', 'workflows');
        await withBundledRoot(workflows, async () => {
          const response = await app.request(
            `/api/workflows/test?cwd=${dir}`,
            sendJson('PUT', { definition: { name: 'test', description: 'After', nodes: [] } })
          );
          expect(response.status).toBe(400);
          expect(
            await readFile(join(workflows, 'author-pack/release-flow/definition.yaml'), 'utf-8')
          ).toContain('description: Before');
        });
      }
    );
  });

  describe('keeps the authored YAML text', () => {
    const commentedYaml = [
      '# Top-level comment about the flow',
      'name: my-flow',
      "description: 'Commented flow'",
      '',
      'nodes:',
      '  # the planning step',
      '  - id: plan',
      '    command: plan # inline note',
      '',
      '  # the build step',
      '  - id: build',
      '    depends_on: [plan]',
      '    bash: |',
      '      # not a YAML comment, part of the script',
      '      echo build',
      '',
    ].join('\n');
    const definition = {
      name: 'my-flow',
      description: 'Commented flow',
      nodes: [
        { id: 'plan', command: 'plan' },
        {
          id: 'build',
          depends_on: ['plan'],
          bash: '# not a YAML comment, part of the script\necho build\n',
        },
      ],
    };

    async function putOverCommentedFile(
      body: typeof definition & { tags?: string[] },
      source = commentedYaml
    ): Promise<{ status: number; saved: string }> {
      let result = { status: 0, saved: '' };
      await withProject({ '.archon/workflows/my-flow.yaml': source }, async (dir, app) => {
        const response = await app.request(
          `/api/workflows/my-flow?cwd=${dir}`,
          sendJson('PUT', { definition: body })
        );
        result = {
          status: response.status,
          saved: await readFile(join(dir, '.archon', 'workflows', 'my-flow.yaml'), 'utf-8'),
        };
      });
      return result;
    }

    test('an unchanged definition leaves the file byte-for-byte as it was', async () => {
      const { status, saved } = await putOverCommentedFile(definition);
      expect(status).toBe(200);
      expect(saved).toBe(commentedYaml);
    });

    test('one changed field keeps the comments of everything else', async () => {
      const edited = structuredClone(definition);
      edited.nodes[0].command = 'plan-v2';
      const { status, saved } = await putOverCommentedFile(edited);
      expect(status).toBe(200);
      expect(saved).toBe(
        commentedYaml.replace('command: plan # inline note', 'command: plan-v2 # inline note')
      );
    });

    test('editing a sequence block scalar saves only the changed tag', async () => {
      const source = commentedYaml.replace('nodes:', 'tags:\n  - |- # keep\n    old\nnodes:');
      const { status, saved } = await putOverCommentedFile(
        { ...definition, tags: ['new'] },
        source
      );
      expect(status).toBe(200);
      expect(saved).toBe(source.replace('    old\n', '    new\n'));
    });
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

describe('a namespaced workflow name', () => {
  test('saves and deletes under the same rule GET opens it with', async () => {
    await withProject({}, async (dir, app) => {
      const saved = await app.request(
        `/api/workflows/triage%2Freview?cwd=${dir}`,
        sendJson('PUT', {
          definition: {
            name: 'triage/review',
            description: 'd',
            nodes: [{ id: 'n', bash: 'true' }],
          },
        })
      );
      expect(saved.status).toBe(200);
      const file = join(dir, '.archon', 'workflows', 'triage', 'review.yaml');
      await access(file);

      const deleted = await app.request(`/api/workflows/triage%2Freview?cwd=${dir}`, {
        method: 'DELETE',
      });
      expect(deleted.status).toBe(200);
      await expect(access(file)).rejects.toThrow();
    });
  });
});

describe('DELETE /api/workflows/:name', () => {
  test('returns 400 for bundled default name', async () => {
    const response = await makeApp().request(`/api/workflows/archon-review${inDefault}`, {
      method: 'DELETE',
    });
    expect(response.status).toBe(400);
  });

  test('returns 404 for a missing file', async () => {
    const response = await makeApp().request(
      `/api/workflows/test-nonexistent-workflow-xyz${inDefault}`,
      { method: 'DELETE' }
    );
    expect(response.status).toBe(404);
  });

  test('removes both .yaml and .yml twins so neither stays discoverable', async () => {
    const yaml = '.archon/workflows/twin.yaml';
    const yml = '.archon/workflows/twin.yml';
    await withProject(
      {
        [yaml]: 'name: twin\ndescription: yaml\nnodes:\n  - id: z\n    command: z\n',
        [yml]: 'name: twin\ndescription: yml\nnodes:\n  - id: z\n    command: z\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/twin?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deleted: true, name: 'twin' });
        // Both variants must be gone — a surviving twin would stay active.
        await expect(access(join(dir, yaml))).rejects.toThrow();
        await expect(access(join(dir, yml))).rejects.toThrow();
      }
    );
  });

  test('does not match or delete a pack-root fixtures directory (#3183)', async () => {
    const fixture = '.archon/workflows/author-pack/fixtures/clean.stubs.yaml';
    await withProject(
      { [fixture]: 'name: clean.stubs\ndescription: not a workflow\nnodes: []\n' },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/clean.stubs?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(404);
        await expect(readFile(join(dir, fixture), 'utf-8')).resolves.toContain('clean.stubs');
      }
    );
  });

  test('removes home-scoped .yml workflow when source=global', async () => {
    await withProject(
      { 'home/workflows/home-yml-delete.yml': 'name: x\ndescription: y\nnodes: []\n' },
      async (dir, app) => {
        await withHome(join(dir, 'home'), async () => {
          const response = await app.request(
            `/api/workflows/home-yml-delete?source=global&cwd=${dir}`,
            {
              method: 'DELETE',
            }
          );
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ deleted: true, name: 'home-yml-delete' });
          await expect(
            access(join(dir, 'home', 'workflows', 'home-yml-delete.yml'))
          ).rejects.toThrow();
        });
      }
    );
  });

  test('deletes a packaged workflow by its declared name', async () => {
    await withProject(
      {
        '.archon/workflows/author-pack/release-flow/definition.yaml':
          'name: test\ndescription: Packaged\nnodes: []\n',
      },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(200);
        await expect(
          access(join(dir, '.archon', 'workflows', 'author-pack', 'release-flow'))
        ).rejects.toThrow();
      }
    );
  });

  test('fetches, saves and deletes a workflow of a project that is itself a pack folder', async () => {
    await withProject(
      {
        'archon-plugin.json': PACK_MANIFEST,
        'one/one.yaml': 'name: one\ndescription: Before\nnodes: []\n',
      },
      async (dir, app) => {
        const fetched = await app.request(`/api/workflows/one?cwd=${dir}`);
        expect(fetched.status).toBe(200);
        expect(((await fetched.json()) as { filename: string }).filename).toBe(
          'demo-pack/one/one.yaml'
        );

        const saved = await app.request(
          `/api/workflows/one?cwd=${dir}`,
          sendJson('PUT', { definition: { name: 'one', description: 'After', nodes: [] } })
        );
        expect(saved.status).toBe(200);
        expect(await readFile(join(dir, 'one', 'one.yaml'), 'utf-8')).toContain(
          'description: After'
        );
        await expect(access(join(dir, '.archon', 'workflows', 'one.yaml'))).rejects.toThrow();

        const deleted = await app.request(`/api/workflows/one?cwd=${dir}`, { method: 'DELETE' });
        expect(deleted.status).toBe(200);
        await expect(access(join(dir, 'one'))).rejects.toThrow();
      }
    );
  });

  test('refuses to save a name that a pack folder and its workflow folder both hold', async () => {
    const content = 'name: one\ndescription: Before\nnodes: []\n';
    await withProject(
      {
        'archon-plugin.json': PACK_MANIFEST,
        'one/one.yaml': content,
        '.archon/workflows/one.yaml': content,
      },
      async (dir, app) => {
        const saved = await app.request(
          `/api/workflows/one?cwd=${dir}`,
          sendJson('PUT', { definition: { name: 'one', description: 'After', nodes: [] } })
        );
        expect(saved.status).toBe(500);
        expect(await readFile(join(dir, 'one', 'one.yaml'), 'utf-8')).toBe(content);
        expect(await readFile(join(dir, '.archon', 'workflows', 'one.yaml'), 'utf-8')).toBe(
          content
        );
      }
    );
  });

  test('refuses the workflows of a pack folder that also holds a nested copy of its pack', async () => {
    const content = 'name: one\ndescription: Before\nnodes: []\n';
    const nestedCopy = '.archon/workflows/demo-pack';
    const packFile = 'one/one.yaml';
    const nestedFile = `${nestedCopy}/one/one.yaml`;
    // Two loose files of the copy's folder declare one name, so discovery lists neither.
    const twinFiles = [`${nestedCopy}/twin-a.yaml`, `${nestedCopy}/twin-b.yaml`];
    const twin = 'name: twin\ndescription: Twin\nnodes:\n  - id: run\n    bash: echo twin\n';
    const files: Record<string, string> = {
      'archon-plugin.json': PACK_MANIFEST,
      [packFile]: content,
      [nestedFile]: content,
      'root-only/root-only.yaml': 'name: root-only\nnodes: []\n',
      [`${nestedCopy}/nested-only/nested-only.yaml`]: 'name: nested-only\nnodes: []\n',
    };
    for (const brokenDir of ['root-broken', `${nestedCopy}/nested-broken`]) {
      files[`${brokenDir}/a.yaml`] = 'name: a\nnodes: []\n';
      files[`${brokenDir}/b.yaml`] = 'name: b\nnodes: []\n';
    }
    for (const file of twinFiles) files[file] = twin;
    // Two other packs and a loose file declare `dup`, so discovery lists none of them.
    for (const file of [
      '.archon/workflows/q-pack/dup-q/dup-q.yaml',
      '.archon/workflows/r-pack/dup-r/dup-r.yaml',
      `${nestedCopy}/dup-file.yaml`,
    ]) {
      files[file] = 'name: dup\ndescription: Dup\nnodes:\n  - id: run\n    bash: echo dup\n';
    }
    await withProject(files, async (dir, app) => {
      const errorSpy = spyOn(getLog(), 'error');
      try {
        for (const name of ['one', 'root-only', 'nested-only']) {
          errorSpy.mockClear();
          const fetched = await app.request(`/api/workflows/${name}?cwd=${dir}`);
          expect(fetched.status).toBe(500);
          // The log gets the refusal's own error type; the response names neither it nor the pack.
          expect(errorSpy).toHaveBeenCalledWith(
            {
              err: expect.objectContaining({
                name: 'AmbiguousSourcePackError',
                packName: 'demo-pack',
              }),
              name,
            },
            'workflow.fetch_failed'
          );
          const body = await fetched.text();
          expect(body).not.toContain('AmbiguousSourcePackError');
          expect(body).not.toContain('demo-pack');
        }
      } finally {
        errorSpy.mockRestore();
      }
      for (const name of ['root-broken', 'nested-broken']) {
        const fetched = await app.request(`/api/workflows/${name}?cwd=${dir}`);
        expect(fetched.status).toBe(500);
        expect(((await fetched.json()) as { error: string }).error).toBe(
          `Workflow file is invalid: Packaged workflow 'demo-pack/${name}' must contain exactly one .yaml or .yml file (found 2).`
        );
      }
      const savedBroken = await app.request(
        `/api/workflows/nested-broken?cwd=${dir}`,
        sendJson('PUT', { definition: { name: 'nested-broken', nodes: [] } })
      );
      expect(savedBroken.status).toBe(500);
      expect(((await savedBroken.json()) as { detail?: string }).detail).toBe(
        "Packaged workflow 'demo-pack/nested-broken' must contain exactly one .yaml or .yml file (found 2)."
      );
      await expect(access(join(dir, '.archon/workflows/nested-broken.yaml'))).rejects.toThrow();
      for (const name of ['one', 'twin']) {
        const saved = await app.request(
          `/api/workflows/${name}?cwd=${dir}`,
          sendJson('PUT', { definition: { name, description: 'After', nodes: [] } })
        );
        expect(saved.status).toBe(500);
      }
      await expect(access(join(dir, '.archon/workflows/twin.yaml'))).rejects.toThrow();
      for (const file of twinFiles) expect(await readFile(join(dir, file), 'utf-8')).toBe(twin);
      expect((await app.request(`/api/workflows/dup?cwd=${dir}`)).status).toBe(500);
      const deleted = await app.request(`/api/workflows/one?cwd=${dir}`, { method: 'DELETE' });
      expect(deleted.status).toBe(500);
      expect(await readFile(join(dir, packFile), 'utf-8')).toBe(content);
      expect(await readFile(join(dir, nestedFile), 'utf-8')).toBe(content);

      // With its own manifest the nested copy is a pack, and discovery loads none of its files.
      await writeFile(join(dir, nestedCopy, 'archon-plugin.json'), PACK_MANIFEST);
      await writeFile(join(dir, nestedCopy, 'review.yaml'), 'name: review\nnodes: []\n');
      for (const name of ['demo-pack%2Freview', 'DEMO-PACK%2Freview']) {
        expect((await app.request(`/api/workflows/${name}?cwd=${dir}`)).status).toBe(500);
      }
      expect((await app.request(`/api/workflows/review?cwd=${dir}`)).status).toBe(404);
      const savedInCopy = await app.request(
        `/api/workflows/demo-pack%2Fnew?cwd=${dir}`,
        sendJson('PUT', { definition: { name: 'demo-pack/new', nodes: [] } })
      );
      expect(savedInCopy.status).toBe(500);
      await expect(access(join(dir, nestedCopy, 'new.yaml'))).rejects.toThrow();
    });
  });

  test("a nested copy of the root pack leaves the project's other workflows reachable", async () => {
    const workflow = (name: string): string =>
      `name: ${name}\ndescription: Before\nnodes:\n  - id: run\n    bash: echo ${name}\n`;
    const workflows = '.archon/workflows';
    const nestedCopy = `${workflows}/demo-pack`;
    const flatFile = `${workflows}/other.yaml`;
    // Another pack and the nested copy both declare `x`, in files of different names;
    // discovery lists the other pack's `x`.
    const packagedFile = `${workflows}/q-pack/x/x.yaml`;
    const copyFile = `${nestedCopy}/x-copy/x-copy.yaml`;
    // With no manifest of its own, the nested copy's folder is also a grouping folder, and
    // discovery lists its loose files by the names they declare: `loose` in `loose-file.yaml`,
    // beside another pack's malformed `loose` folder, and `sibling` in `loose-file.yml`.
    const looseFile = `${nestedCopy}/loose-file.yaml`;
    const siblingFile = `${nestedCopy}/loose-file.yml`;
    await withProject(
      {
        'archon-plugin.json': PACK_MANIFEST,
        'one/one.yaml': workflow('one'),
        [`${nestedCopy}/one/one.yaml`]: workflow('one'),
        [flatFile]: workflow('other'),
        // Both copies also declare `shared`, in a file whose name no flat file shares;
        // discovery loads neither copy and lists the flat `shared`.
        'shared-copy/workflow.yaml': workflow('shared'),
        [`${nestedCopy}/shared-copy/workflow.yaml`]: workflow('shared'),
        [`${workflows}/shared.yaml`]: workflow('shared'),
        [packagedFile]: workflow('x'),
        [copyFile]: workflow('x'),
        [looseFile]: workflow('loose'),
        [siblingFile]: workflow('sibling'),
        [`${workflows}/q-pack/loose/a.yaml`]: workflow('a'),
        [`${workflows}/q-pack/loose/b.yaml`]: workflow('b'),
      },
      async (dir, app) => {
        expect((await app.request(`/api/workflows/other?cwd=${dir}`)).status).toBe(200);
        const shared = await app.request(`/api/workflows/shared?cwd=${dir}`);
        expect(shared.status).toBe(200);
        expect(((await shared.json()) as { filename: string }).filename).toBe('shared.yaml');
        const otherPack = await app.request(`/api/workflows/x?cwd=${dir}`);
        expect(otherPack.status).toBe(200);
        expect(((await otherPack.json()) as { filename: string }).filename).toBe('q-pack/x/x.yaml');
        const loose = await app.request(`/api/workflows/loose?cwd=${dir}`);
        expect(loose.status).toBe(200);
        expect(((await loose.json()) as { filename: string }).filename).toBe(
          'demo-pack/loose-file.yaml'
        );
        const looseByPath = await app.request(`/api/workflows/demo-pack%2Floose-file?cwd=${dir}`);
        expect(looseByPath.status).toBe(500);

        // A save changes the file the lookup found and writes no flat file beside it; a delete
        // removes that file, or a packaged workflow's folder.
        for (const [name, file, removed] of [
          ['other', flatFile, flatFile],
          ['x', packagedFile, dirname(packagedFile)],
          ['loose', looseFile, looseFile],
        ]) {
          const saved = await app.request(
            `/api/workflows/${name}?cwd=${dir}`,
            sendJson('PUT', { definition: { name, description: 'After', nodes: [] } })
          );
          expect(saved.status).toBe(200);
          expect(await readFile(join(dir, file), 'utf-8')).toContain('description: After');
          if (file !== flatFile) {
            await expect(access(join(dir, workflows, `${name}.yaml`))).rejects.toThrow();
          }

          const deleted = await app.request(`/api/workflows/${name}?cwd=${dir}`, {
            method: 'DELETE',
          });
          expect(deleted.status).toBe(200);
          await expect(access(join(dir, removed))).rejects.toThrow();
        }
        expect(await readFile(join(dir, copyFile), 'utf-8')).toBe(workflow('x'));
        expect(await readFile(join(dir, siblingFile), 'utf-8')).toBe(workflow('sibling'));
      }
    );
  });

  test("a loose workflow of the nested copy's folder resolves beside a dangling link and a broken file of the same name", async () => {
    // Discovery lists `release` from `definition.yaml` and reports the dangling `gone.yaml` and
    // the broken `release.yaml`, which declares no name.
    const nestedCopy = '.archon/workflows/demo-pack';
    const parse = mockParseWorkflow.getMockImplementation();
    if (!parse) throw new Error('missing parser fixture');
    mockParseWorkflow.mockImplementation((content, filename, ...rest) =>
      filename === 'release.yaml'
        ? {
            workflow: null,
            error: { filename, error: 'unexpected token', errorType: 'parse_error' },
          }
        : parse(content, filename, ...rest)
    );
    try {
      await withProject(
        {
          'archon-plugin.json': PACK_MANIFEST,
          'one/one.yaml': 'name: one\nnodes: []\n',
          [`${nestedCopy}/one/one.yaml`]: 'name: one\nnodes: []\n',
          [`${nestedCopy}/definition.yaml`]: 'name: release\nnodes: []\n',
          [`${nestedCopy}/release.yaml`]: 'name: [release\n',
        },
        async (dir, app) => {
          await fsSymlink(
            join(dir, nestedCopy, 'missing.yaml'),
            join(dir, nestedCopy, 'gone.yaml')
          );
          const response = await app.request(`/api/workflows/release?cwd=${dir}`);
          expect(response.status).toBe(200);
          expect(((await response.json()) as { filename: string }).filename).toBe(
            'demo-pack/definition.yaml'
          );

          // Once no file declares the name, the GET reaches the broken file, which reports its error.
          await writeFile(join(dir, nestedCopy, 'definition.yaml'), 'name: other\nnodes: []\n');
          const broken = await app.request(`/api/workflows/release?cwd=${dir}`);
          expect(broken.status).toBe(500);
          expect(await broken.text()).toContain('unexpected token');
        }
      );
    } finally {
      mockParseWorkflow.mockImplementation(parse);
    }
  });

  test.skipIf(process.platform === 'win32').each([
    ['out of the project', (_project: string, outside: string) => outside],
    ["into the project's other files", (project: string) => join(project, 'elsewhere')],
  ] as const)(
    "refuses a save or delete of a loose workflow that a linked nested copy's folder leads %s",
    async (_label, target) => {
      const outside = await mkdtemp(join(tmpdir(), 'archon-wf-api-outside-'));
      const content = 'name: loose\nnodes: []\n';
      try {
        await withProject(
          { 'archon-plugin.json': PACK_MANIFEST, 'one/one.yaml': 'name: one\nnodes: []\n' },
          async (dir, app) => {
            const linked = target(dir, outside);
            await mkdir(linked, { recursive: true });
            await writeFile(join(linked, 'loose-file.yaml'), content);
            await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
            await fsSymlink(linked, join(dir, '.archon', 'workflows', 'demo-pack'));
            const url = `/api/workflows/loose?cwd=${dir}`;
            expect((await app.request(url)).status).toBe(200);
            expect((await app.request(url, save('loose'))).status).toBe(400);
            expect((await app.request(url, { method: 'DELETE' })).status).toBe(400);
            expect(await readdir(linked)).toEqual(['loose-file.yaml']);
            expect(await readFile(join(linked, 'loose-file.yaml'), 'utf-8')).toBe(content);
          }
        );
      } finally {
        await removeTempTree(outside);
      }
    }
  );

  test("a malformed root manifest leaves the project's other workflows reachable", async () => {
    const flat = '.archon/workflows/other.yaml';
    // A manifest that is not JSON, and one that does not read as a file.
    for (const writeManifest of [
      (file: string) => writeFile(file, '{ not json'),
      (file: string) => mkdir(file),
    ]) {
      await withProject(
        { [flat]: 'name: other\ndescription: Before\nnodes: []\n' },
        async (dir, app) => {
          await writeManifest(join(dir, 'archon-plugin.json'));
          expect((await app.request(`/api/workflows/other?cwd=${dir}`)).status).toBe(200);

          const saved = await app.request(
            `/api/workflows/other?cwd=${dir}`,
            sendJson('PUT', { definition: { name: 'other', description: 'After', nodes: [] } })
          );
          expect(saved.status).toBe(200);
          expect(await readFile(join(dir, flat), 'utf-8')).toContain('description: After');

          const deleted = await app.request(`/api/workflows/other?cwd=${dir}`, {
            method: 'DELETE',
          });
          expect(deleted.status).toBe(200);
          await expect(access(join(dir, flat))).rejects.toThrow();
        }
      );
    }
  });

  test('refuses to delete when the name matches a malformed packaged workflow folder', async () => {
    const flat = '.archon/workflows/test.yaml';
    await withProject(
      { ...CROWDED_PACKAGE, [flat]: 'name: other\nnodes: []\n' },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(500);
        expect(((await response.json()) as { detail?: string }).detail).toContain('found 2');
        for (const path of [flat, ...Object.keys(CROWDED_PACKAGE)]) await access(join(dir, path));
      }
    );
  });

  test('deletes a flat workflow that answers to the name beside a malformed packaged folder', async () => {
    const flat = '.archon/workflows/test.yaml';
    await withProject(
      { ...CROWDED_PACKAGE, [flat]: 'name: test\nnodes: []\n' },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(200);
        await expect(access(join(dir, flat))).rejects.toThrow();
        for (const path of Object.keys(CROWDED_PACKAGE)) await access(join(dir, path));
      }
    );
  });

  test('does not delete either package when declared workflow names collide', async () => {
    const first = '.archon/workflows/pack-a/flow-a/a.yaml';
    const second = '.archon/workflows/pack-b/flow-b/b.yaml';
    await withProject(
      { [first]: 'name: test\nnodes: []\n', [second]: 'name: test\nnodes: []\n' },
      async (dir, app) => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(500);
        await access(join(dir, first));
        await access(join(dir, second));
      }
    );
  });

  test('refuses to delete a packaged workflow in the app bundled root', async () => {
    const packaged = '.archon/workflows/author-pack/release-flow/definition.yaml';
    await withProject({ [packaged]: 'name: test\nnodes: []\n' }, async (dir, app) => {
      await withBundledRoot(join(dir, '.archon', 'workflows'), async () => {
        const response = await app.request(`/api/workflows/test?cwd=${dir}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(400);
        await access(join(dir, packaged));
      });
    });
  });
});

/** A git repository with one commit, whatever the machine's git identity and signing setup. */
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
          expect(response.status).toBe(400);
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

        mockDiscoverWorkflows.mockImplementationOnce(realDiscoverWorkflows);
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

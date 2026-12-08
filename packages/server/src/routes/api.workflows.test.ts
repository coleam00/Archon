import { clearRegistry, providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { describe, test, expect, mock, spyOn } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, User } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { mkdir, mkdtemp, writeFile, symlink as fsSymlink } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { removeTempTree } from '@archon/paths/test-utils';
import { validationErrorHook } from './openapi-defaults';
import { makeTestWorkflow, makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { parseYaml } from '@archon/workflows/loader';
import * as userAiPrefsStore from '@archon/core/db/user-ai-prefs-store';
import * as userDb from '@archon/core/db/users';
import { workflowLoadErrorSchema } from './schemas/workflow.schemas';

/** Test app factory: includes defaultHook to format validation errors as { error: string }. */
function createTestApp(): OpenAPIHono {
  return new OpenAPIHono({ defaultHook: validationErrorHook });
}

const mockDiscoverWorkflows = mock(async (_cwd: string | null) => ({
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
  BUNDLED_COMMANDS: {
    'archon-review': '# archon-review command',
  },
  isBinaryBuild: mock(() => false),
}));

// @archon/core/utils/commands is NOT mocked: the commands tests read real temp folders.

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
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
}));
mock.module('@archon/core/db/messages', () => ({}));

const mockListCodebases = mock(async () => [{ default_cwd: '/tmp/project' }]);
mock.module('@archon/core/db/codebases', () => ({
  listCodebases: mockListCodebases,
}));

import { registerApiRoutes } from './api';

type Codebases = () => Promise<{ default_cwd: string }[]>;
const defaultCodebases: Codebases = async () => [{ default_cwd: '/tmp/project' }];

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

/** Writes `files` (paths relative to a temp root) and registers that root as the only codebase while `act` runs. */
async function withProject(
  files: Record<string, string>,
  act: (dir: string, app: OpenAPIHono) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'archon-wf-api-'));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    mockListCodebases.mockImplementation(async () => [{ default_cwd: dir }]);
    await act(dir, makeApp());
  } finally {
    mockListCodebases.mockImplementation(defaultCodebases);
    await removeTempTree(dir);
  }
}

describe('GET /api/workflows', () => {
  test('returns a flat workflows array and load errors without their cause', async () => {
    const response = await makeApp().request('/api/workflows');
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

    const response = await makeApp().request('/api/workflows');
    const body = (await response.json()) as {
      workflows: { workflow: { provider?: string; model?: string; nodes: unknown[] } }[];
    };

    expect(body.workflows[0].workflow.provider).toBe('codex');
    expect(body.workflows[0].workflow.model).toBe('gpt-5.6-sol');
    // The declared values are layered over the expanded definition, they do not replace it.
    expect(Array.isArray(body.workflows[0].workflow.nodes)).toBe(true);
  });

  test('discovers with a null cwd when no codebase is registered, so bundled and home workflows surface', async () => {
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await makeApp().request('/api/workflows');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { recommended: string[] };
    expect(mockDiscoverWorkflows).toHaveBeenLastCalledWith(
      null,
      expect.any(Function),
      providerRegistry
    );
    // No project context → recommended is always empty
    expect(body.recommended).toEqual([]);
  });

  test('returns recommended filtered to discovered names in declared order, or [] when none are declared', async () => {
    const app = makeApp();
    mockLoadRepoConfig.mockResolvedValueOnce({});
    const none = (await (await app.request('/api/workflows')).json()) as { recommended: string[] };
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
    const response = await app.request('/api/workflows');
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

    const response = await makeApp().request('/api/workflows');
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
  test('returns valid:true for valid definition', async () => {
    const response = await makeApp().request(
      '/api/workflows/validate',
      sendJson('POST', { definition: { name: 'my-workflow', description: 'test', nodes: [] } })
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { valid: boolean }).valid).toBe(true);
  });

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
      '/api/workflows/validate',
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
    const response = await app.request('/api/workflows/..secret', init);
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
    const found = await app.request('/api/workflows/acme%2Fkit%3Areview');
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({
      source: 'installed',
      filename: 'acme/kit:review',
      workflow: { name: 'acme/kit:review' },
    });
    for (const name of ['ACME/Kit:Review', 'acme/kit:helper']) {
      mockDiscoverWorkflows.mockImplementationOnce(catalog);
      const refused = await app.request(`/api/workflows/${encodeURIComponent(name)}`);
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
    expect((await app.request('/api/workflows/some-workflow?source=bundled', init)).status).toBe(
      400
    );
  }
});

describe('cwd validation', () => {
  test('every route that reads a cwd refuses one outside every registered codebase', async () => {
    const app = makeApp();
    // The default mock registers /tmp/project only.
    for (const [path, init] of [
      ['/api/workflows?cwd=/etc', undefined],
      ['/api/workflows/archon-review?cwd=/etc/secrets', undefined],
      [
        '/api/workflows/my-workflow?cwd=/etc/secrets',
        sendJson('PUT', { definition: { name: 'my-workflow', description: 'test', nodes: [] } }),
      ],
      ['/api/workflows/some-workflow?cwd=/etc/secrets', { method: 'DELETE' }],
      ['/api/commands?cwd=/etc/secrets', undefined],
    ] as const) {
      expect((await app.request(path, init)).status).toBe(400);
    }
  });

  test('accepts a registered codebase path and a subdirectory of it', async () => {
    const app = makeApp();
    for (const cwd of ['/tmp/project', join('/tmp/project', 'packages', 'app')]) {
      expect((await app.request(`/api/workflows?cwd=${encodeURIComponent(cwd)}`)).status).toBe(200);
    }
  });

  test('rejects a lookalike sibling, a climb out with .., a relative path, and a case variant', async () => {
    const app = makeApp();
    // Relative and case-variant spellings stay rejected on every platform: the
    // check compares spellings, it does not resolve against the server's cwd or
    // fold case on Windows.
    for (const cwd of [
      '/tmp/project-old',
      join('/tmp/project', '..', 'secrets'),
      'tmp/project',
      '/tmp/PROJECT/sub',
    ]) {
      const response = await app.request(`/api/workflows?cwd=${encodeURIComponent(cwd)}`);
      expect(response.status).toBe(400);
    }
  });
});

describe('GET /api/commands', () => {
  test('orders project commands by name and keeps project precedence on a collision', async () => {
    // Created in reverse-alphabetical order. `archon-review` also exists as a
    // bundled command, so it exercises precedence as well as ordering.
    const files = Object.fromEntries(
      ['zz-order', 'mm-order', 'archon-review', 'aa-order'].map(name => [
        `.archon/commands/${name}.md`,
        `# ${name}`,
      ])
    );
    await withProject(files, async (dir, app) => {
      type Commands = { commands: Array<{ name: string; source: string }> };
      const url = `/api/commands?cwd=${encodeURIComponent(dir)}`;
      const first = (await (await app.request(url)).json()) as Commands;
      const second = (await (await app.request(url)).json()) as Commands;
      expect(second.commands).toEqual(first.commands);

      const projectOnly = first.commands.filter(c => c.name.endsWith('-order')).map(c => c.name);
      expect(projectOnly).toEqual(['aa-order', 'mm-order', 'zz-order']);

      // The project copy wins the name AND keeps the bundled entry's position:
      // precedence changes the source, never the order. Asserting only that the
      // entry exists with source 'project' would stay green if the merge
      // re-sorted the response, which is the regression this pins.
      mockListCodebases.mockImplementationOnce(async () => []);
      const bundledOnly = (await (await app.request('/api/commands')).json()) as Commands;
      const bundledIndex = bundledOnly.commands.findIndex(c => c.name === 'archon-review');
      expect(bundledOnly.commands[bundledIndex]).toEqual({
        name: 'archon-review',
        source: 'bundled',
      });
      expect(first.commands[bundledIndex]).toEqual({ name: 'archon-review', source: 'project' });
    });
  });

  test.skipIf(process.platform === 'win32')(
    'includes symlinked project command with source:project',
    async () => {
      const source = await mkdtemp(join(tmpdir(), 'archon-api-commands-source-'));
      try {
        await writeFile(join(source, 'linked.md'), '# Linked command');
        await withProject({}, async (dir, app) => {
          await mkdir(join(dir, '.archon', 'commands'), { recursive: true });
          await fsSymlink(join(source, 'linked.md'), join(dir, '.archon', 'commands', 'linked.md'));
          const response = await app.request(`/api/commands?cwd=${encodeURIComponent(dir)}`);
          expect(response.status).toBe(200);
          expect(
            ((await response.json()) as { commands: Array<{ name: string; source: string }> })
              .commands
          ).toContainEqual({ name: 'linked', source: 'project' });
        });
      } finally {
        await removeTempTree(source);
      }
    }
  );
});

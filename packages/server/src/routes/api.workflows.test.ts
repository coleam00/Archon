import { providerRegistry } from '@archon/providers';
import { describe, test, expect, mock, spyOn } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, User } from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { access, mkdir, readFile, rm, writeFile, symlink as fsSymlink } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import * as archonPaths from '@archon/paths';
import * as packLayout from '@archon/workflows/pack-layout';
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

// Note: @archon/core/defaults/bundled-defaults and @archon/core/utils/commands are NOT mocked.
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
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
}));
mock.module('@archon/core/db/messages', () => ({}));

const mockListCodebases = mock(async () => [{ default_cwd: '/tmp/project' }]);
mock.module('@archon/core/db/codebases', () => ({
  listCodebases: mockListCodebases,
}));

import { registerApiRoutes } from './api';
import { getLog } from './api-route-kit';

describe('GET /api/workflows', () => {
  test('returns a flat workflows array from discoverWorkflows result', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      workflows: Array<{ workflow: { name: string }; source: string }> & { workflows?: unknown };
      errors: unknown[];
    };

    expect(Array.isArray(body.workflows)).toBe(true);
    expect(body.workflows[0]?.workflow.name).toBe('deploy');
    expect(body.workflows[0]?.source).toBe('bundled');
    expect(body.workflows.workflows).toBeUndefined();
    expect(mockDiscoverWorkflows).toHaveBeenCalledWith(
      '/tmp/project',
      expect.any(Function),
      providerRegistry
    );
    expect(body.errors).toBeDefined();
    expect(Array.isArray(body.errors)).toBe(true);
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
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockDiscoverWorkflows.mockImplementationOnce(async () => ({
      workflows: [
        makeTestWorkflowWithSource(
          { name: 'deploy', description: 'Deploy app', provider: 'codex', model: 'gpt-5.6-sol' },
          'bundled'
        ),
      ],
      errors: [],
    }));

    const response = await app.request('/api/workflows');
    const body = (await response.json()) as {
      workflows: { workflow: { provider?: string; model?: string; nodes: unknown[] } }[];
    };

    expect(body.workflows[0].workflow.provider).toBe('codex');
    expect(body.workflows[0].workflow.model).toBe('gpt-5.6-sol');
    // The EXPANDED node graph is what ships alongside it — the declared values are layered
    // over the definition, they do not replace it.
    expect(Array.isArray(body.workflows[0].workflow.nodes)).toBe(true);
  });

  test('falls back to null cwd when no cwd query and no codebases registered', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // No registered codebases → handler should call discovery with null cwd
    // so bundled + home-scoped workflows still surface.
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows');
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      workflows: Array<{ workflow: { name: string }; source: string }>;
      recommended: string[];
    };

    // Discovery is invoked with null (not skipped), so bundled defaults can surface.
    expect(mockDiscoverWorkflows).toHaveBeenLastCalledWith(
      null,
      expect.any(Function),
      providerRegistry
    );
    // The mocked discovery returns one bundled workflow regardless of cwd, so the
    // response is non-empty — proving the handler no longer short-circuits on no-cwd.
    expect(Array.isArray(body.workflows)).toBe(true);
    expect(body.workflows.length).toBeGreaterThan(0);
    expect(body.workflows[0]?.source).toBe('bundled');
    // No project context → recommended is always empty
    expect(body.recommended).toEqual([]);
  });

  test('returns recommended = [] when project has no recommendedWorkflows key', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockLoadRepoConfig.mockResolvedValueOnce({});

    const response = await app.request('/api/workflows');
    expect(response.status).toBe(200);

    const body = (await response.json()) as { recommended: string[] };
    expect(body.recommended).toEqual([]);
  });

  test('returns recommended filtered to discovered names in declared order', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // Discovery returns three workflows; recommendedWorkflows references two of them
    // (in a non-discovery order) plus one stale name that must be filtered out.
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

    const body = (await response.json()) as { recommended: string[] };
    expect(body.recommended).toEqual(['fix', 'plan']);
  });

  // #2213 — discovery records the keys the engine dropped; the console reads
  // this endpoint, so dropping the field here makes the warning unreachable on
  // the surface most authors edit workflows on.
  test('carries parseWarnings through to the response', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockDiscoverWorkflows.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource({ name: 'clean' }, 'project'),
        makeTestWorkflowWithSource({ name: 'gated' }, 'project', [
          "Node 'plan': unknown key 'interactive' will be ignored.",
        ]),
      ],
      errors: [],
    });

    const response = await app.request('/api/workflows');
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
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'my-workflow', description: 'test', nodes: [] } }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { valid: boolean };
    expect(body.valid).toBe(true);
  });

  test('returns valid:false with errors for invalid definition', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockParseWorkflow.mockReturnValueOnce({
      workflow: null,
      error: { filename: 'test.yaml', error: 'parse error', errorType: 'validation_error' },
    });

    const response = await app.request('/api/workflows/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'my-workflow', description: 'bad' } }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { valid: boolean; errors: string[] };
    expect(body.valid).toBe(false);
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);
  });

  test('reports each failing node as its own issue', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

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

    const response = await app.request('/api/workflows/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'w', description: 'd', nodes: [] } }),
    });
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
    const testDir = join(tmpdir(), `wf-validate-cwd-test-${Date.now()}`);
    await mkdir(testDir, { recursive: true });
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      mockParseWorkflow.mockReturnValueOnce({
        workflow: makeTestWorkflow({
          name: 'w',
          description: 'd',
          nodes: [{ id: 'run', command: 'no-such-command-xyz' }],
        }),
        error: null,
        warnings: ["Node 'run': unknown key 'x' will be ignored."],
      });

      const response = await app.request(`/api/workflows/validate?cwd=${testDir}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'w', description: 'd', nodes: [] } }),
      });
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
    } finally {
      await removeTempTree(testDir);
    }
  });

  test("with a project, resolves model refs with the request user's AI preferences", async () => {
    const testDir = join(tmpdir(), `wf-validate-prefs-test-${Date.now()}`);
    await mkdir(testDir, { recursive: true });
    const findUser = spyOn(userDb, 'findOrCreateUserByPlatformIdentity').mockImplementation(
      async (_platform, id) => ({ id: `user-${id}`, role: 'member' }) as User
    );
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
    const validate = async (user?: string) => {
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      mockParseWorkflow.mockReturnValueOnce({
        workflow: makeTestWorkflow({
          name: 'w',
          description: 'd',
          nodes: [{ id: 'ask', prompt: 'hi', model: '@reviewer' }],
        }),
        error: null,
        warnings: [],
      });
      const response = await app.request(`/api/workflows/validate?cwd=${testDir}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Archon-User': user } : {}) },
        body: JSON.stringify({ definition: { name: 'w', description: 'd', nodes: [] } }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        valid: boolean;
        issues: { level: string; field: string; message: string; hint?: string }[];
      };
      return { valid: body.valid, issues: body.issues.filter(issue => issue.field === 'model') };
    };
    const requirePrefs = spyOn(userAiPrefsStore, 'requireUserAiPrefs');
    try {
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
    } finally {
      requirePrefs.mockRestore();
      findUser.mockRestore();
      await removeTempTree(testDir);
    }
  });

  test('returns 400 for missing definition', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ other: 'data' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('definition');
  });

  test('returns 400 for malformed JSON body', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json at all {{{',
    });
    expect(response.status).toBe(400);
  });
});

describe('GET /api/workflows/:name', () => {
  test('returns 400 for invalid name (path traversal)', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/..secret');
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid workflow name');
  });

  test('returns 404 when workflow not found', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // No cwd → no readFile attempt → checks BUNDLED_WORKFLOWS → not there → 404
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/nonexistent-workflow');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('nonexistent-workflow');
  });

  test('an installed workflow resolves through discovery; a support name or project copy does not', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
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
    const found = await app.request('/api/workflows/acme%2Fkit%3Areview');
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({
      source: 'installed',
      filename: 'acme/kit:review',
      workflow: { name: 'acme/kit:review' },
    });
    // No file exists for these either, so the file lookups that follow also miss.
    for (const name of [
      'ACME/Kit:Review',
      'acme/kit:rev',
      'acme/kit:helper',
      'acme/kit:copied',
      'acme/kit:missing',
    ]) {
      mockDiscoverWorkflows.mockImplementationOnce(catalog);
      const refused = await app.request(`/api/workflows/${encodeURIComponent(name)}`);
      expect(refused.status).toBe(404);
    }
  });

  // Windows forbids `:` in a file name, so this workflow cannot exist there.
  test.skipIf(process.platform === 'win32')(
    'a project workflow whose name contains a colon still opens from its file',
    async () => {
      const testDir = join(tmpdir(), `wf-get-colon-${Date.now()}`);
      const workflowDir = join(testDir, '.archon', 'workflows');
      await mkdir(workflowDir, { recursive: true });
      await writeFile(
        join(workflowDir, 'build:prod.yaml'),
        'name: build:prod\ndescription: d\nnodes:\n  - id: a\n    bash: echo\n'
      );
      try {
        const app = createTestApp();
        registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
        mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
        const response = await app.request(
          `/api/workflows/${encodeURIComponent('build:prod')}?cwd=${testDir}`
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          source: 'project',
          filename: 'build:prod.yaml',
        });
      } finally {
        await removeTempTree(testDir);
      }
    }
  );

  test('returns bundled workflow with source:bundled', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // No cwd → no readFile attempt → checks BUNDLED_WORKFLOWS → archon-review found
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/archon-review');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { source: string; filename: string; workflow: unknown };
    expect(body.source).toBe('bundled');
    expect(body.filename).toBe('archon-review.yaml');
    expect(body.workflow).toBeDefined();
  });

  test('resolves a bundled workflow by declared name when its filename stem collides', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/test');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      source: string;
      filename: string;
      workflow: { name: string };
    };
    expect(body.source).toBe('bundled');
    expect(body.filename).toBe('definition-file.yaml');
    expect(body.workflow.name).toBe('test');
  });

  test('returns project workflow with source:project when file exists on disk', async () => {
    const testDir = join(tmpdir(), `wf-get-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'custom.yaml'),
      'name: custom\ndescription: My custom\nnodes:\n  - id: plan\n    command: plan\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/custom?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: { name: string };
      };
      expect(body.source).toBe('project');
      expect(body.filename).toBe('custom.yaml');
      expect(body.workflow).toBeDefined();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns the authored (un-normalized) form of a project workflow alongside it', async () => {
    // The builder edits the authored shape; the normalized `workflow` cannot be
    // saved back (the server's own validate rejects it), so the raw file must reach it.
    const testDir = join(tmpdir(), `wf-get-authored-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'authored.yaml'),
      'name: authored\r\ndescription: "Raw\r\n  workflow"\r\nnodes:\r\n  - id: plan\r\n    command: plan\r\n    settingSources: []\r\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/authored?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { authored?: unknown };
      expect(body.authored).toEqual({
        name: 'authored',
        description: 'Raw workflow',
        nodes: [{ id: 'plan', command: 'plan', settingSources: [] }],
      });
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('returns the authored form of a bundled workflow', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/archon-review');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { authored?: unknown };
    expect(body.authored).toEqual({
      name: 'archon-review',
      description: 'Archon Review',
      nodes: [],
    });
  });

  test('returns project workflow when file uses .yml extension (matches discovery)', async () => {
    const testDir = join(tmpdir(), `wf-yml-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'phase-0-spike.yml'),
      'name: phase-0-spike\ndescription: Spike\nnodes:\n  - id: plan\n    command: plan\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/phase-0-spike?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: { name: string };
      };
      expect(body.source).toBe('project');
      expect(body.filename).toBe('phase-0-spike.yml');
      expect(body.workflow).toBeDefined();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns a namespaced workflow (one subfolder deep) via percent-encoded slash', async () => {
    const testDir = join(tmpdir(), `wf-get-ns-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows', 'triage');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'review.yaml'),
      'name: review\ndescription: Triage review\nnodes:\n  - id: plan\n    command: plan\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/triage%2Freview?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: { name: string };
      };
      expect(body.source).toBe('project');
      expect(body.filename).toBe('triage/review.yaml');
      expect(body.workflow).toBeDefined();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns a namespaced workflow that declares its full namespace', async () => {
    const testDir = join(tmpdir(), `wf-get-full-ns-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows', 'triage');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'review.yaml'),
      'name: triage/review\ndescription: Triage review\nnodes: []\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/triage%2Freview?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { workflow: { name: string } };
      expect(body.workflow.name).toBe('triage/review');
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns home-scoped workflow when file uses .yml extension', async () => {
    const tmpHome = join(tmpdir(), `wf-home-yml-test-${Date.now()}`);
    const homeWorkflowsDir = join(tmpHome, 'workflows');
    await mkdir(homeWorkflowsDir, { recursive: true });
    await writeFile(
      join(homeWorkflowsDir, 'home-yml-only.yml'),
      'name: home-yml-only\ndescription: Home-scoped .yml workflow\nnodes:\n  - id: plan\n    command: plan\n'
    );

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      // No registered codebase → skips project-scope, falls through to home-scope
      mockListCodebases.mockImplementationOnce(async () => []);
      const response = await app.request('/api/workflows/home-yml-only');
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: unknown;
      };
      expect(body.source).toBe('global');
      expect(body.filename).toBe('home-yml-only.yml');
      expect(body.workflow).toBeDefined();
    } finally {
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test('returns a source-build bundled pack workflow when its file uses .yml extension', async () => {
    const testDir = join(tmpdir(), `wf-defaults-yml-test-${Date.now()}`);
    const bundledRoot = join(testDir, 'workflows');
    const flowDir = join(testDir, 'workflows', 'some-pack', 'flow');
    await mkdir(flowDir, { recursive: true });
    await writeFile(
      join(flowDir, 'default-yml-wf.yml'),
      'name: default-yml-wf\ndescription: Default .yml workflow\nnodes:\n  - id: plan\n    command: plan\n'
    );

    // Point the bundled lookup at the temp dir; keep home-scope at a
    // nonexistent path so the handler falls through to the bundled source.
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      bundledRoot
    );
    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(testDir, 'nonexistent-home');
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => []);
      const response = await app.request('/api/workflows/default-yml-wf');
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: unknown;
      };
      expect(body.source).toBe('bundled');
      expect(body.filename).toBe('some-pack/flow/default-yml-wf.yml');
      expect(body.workflow).toBeDefined();
    } finally {
      defaultsPathSpy.mockRestore();
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns home-scoped workflow with source:global when project/bundled miss', async () => {
    const tmpHome = join(tmpdir(), `wf-home-test-${Date.now()}`);
    const homeWorkflowsDir = join(tmpHome, 'workflows');
    await mkdir(homeWorkflowsDir, { recursive: true });
    await writeFile(
      join(homeWorkflowsDir, 'home-only.yaml'),
      'name: home-only\ndescription: Home-scoped workflow\nnodes:\n  - id: plan\n    command: plan\n'
    );

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      // No registered codebase → skips project-scope, falls through to home-scope
      mockListCodebases.mockImplementationOnce(async () => []);
      const response = await app.request('/api/workflows/home-only');
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        source: string;
        filename: string;
        workflow: unknown;
      };
      expect(body.source).toBe('global');
      expect(body.filename).toBe('home-only.yaml');
      expect(body.workflow).toBeDefined();
    } finally {
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test('returns 500 when home-scoped workflow file is malformed YAML', async () => {
    const tmpHome = join(tmpdir(), `wf-home-invalid-test-${Date.now()}`);
    const homeWorkflowsDir = join(tmpHome, 'workflows');
    await mkdir(homeWorkflowsDir, { recursive: true });
    await writeFile(join(homeWorkflowsDir, 'broken.yaml'), 'invalid: [yaml');

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      // No registered codebase → project scope skipped → home scope attempted.
      mockListCodebases.mockImplementationOnce(async () => []);
      // Force parseWorkflow to surface a parse error for the home file.
      mockParseWorkflow.mockReturnValueOnce({
        workflow: null,
        error: { filename: 'broken.yaml', error: 'unexpected token', errorType: 'parse_error' },
      });

      const response = await app.request('/api/workflows/broken');
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('Home workflow file is invalid');
    } finally {
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test('project-scope shadows home-scope when same filename exists in both', async () => {
    const testDir = join(tmpdir(), `wf-shadow-test-${Date.now()}`);
    const projectDir = join(testDir, '.archon', 'workflows');
    const tmpHome = join(testDir, 'home');
    const homeWorkflowsDir = join(tmpHome, 'workflows');
    await mkdir(projectDir, { recursive: true });
    await mkdir(homeWorkflowsDir, { recursive: true });
    await writeFile(
      join(projectDir, 'shared.yaml'),
      'name: shared\ndescription: project version\nnodes:\n  - id: plan\n    command: plan\n'
    );
    await writeFile(
      join(homeWorkflowsDir, 'shared.yaml'),
      'name: shared\ndescription: home version\nnodes:\n  - id: plan\n    command: plan\n'
    );

    // Spy on readFile to prove home-scope is not even attempted when project
    // hit succeeds. `parseWorkflow` is globally mocked, so asserting on
    // `body.source` alone can't catch a regression that opens both files.
    const fsPromises = await import('fs/promises');
    const readFileSpy = spyOn(fsPromises, 'readFile');

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/shared?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { source: string };
      // Project must shadow home — home lookup should not even be attempted.
      expect(body.source).toBe('project');

      const homePath = join(homeWorkflowsDir, 'shared.yaml');
      const homeWasRead = readFileSpy.mock.calls.some(args => String(args[0]) === homePath);
      expect(homeWasRead).toBe(false);
    } finally {
      readFileSpy.mockRestore();
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('returns WorkflowDefinition shape with expected top-level fields', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/archon-review');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      workflow: Record<string, unknown>;
    };
    const wf = body.workflow;
    // Guard against silent spec drift if engine's workflowBaseSchema drops or renames fields
    expect(typeof wf['name']).toBe('string');
    expect(typeof wf['description']).toBe('string');
    expect(Array.isArray(wf['nodes'])).toBe(true);
  });

  test('returns a project packaged workflow by its declared name', async () => {
    const testDir = join(tmpdir(), `wf-get-packaged-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'release-flow');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      join(packageDir, 'definition.yaml'),
      'name: test\ndescription: Packaged\nnodes:\n  - id: plan\n    command: plan\n'
    );
    await writeFile(
      join(testDir, '.archon', 'workflows', 'test.yaml'),
      'name: legacy\ndescription: Filename collision\nnodes: []\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { source: string; filename: string };
      expect(body.source).toBe('project');
      expect(body.filename).toBe('author-pack/release-flow/definition.yaml');
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('surfaces malformed YAML in the requested packaged workflow', async () => {
    const testDir = join(tmpdir(), `wf-get-malformed-packaged-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'test');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'definition.yaml'), 'name: [invalid\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      mockParseWorkflow.mockReturnValueOnce({
        workflow: null,
        error: {
          filename: 'definition.yaml',
          error: 'unexpected token',
          errorType: 'parse_error',
        },
      });

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('Workflow file is invalid');
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('finds a refused packaged workflow by its declared name when folder and file differ', async () => {
    const testDir = join(tmpdir(), `wf-get-named-schema-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'some-folder');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'some-file.yaml'), 'name: declared\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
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

      const response = await app.request(`/api/workflows/declared?cwd=${testDir}`);
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('named schemas need a packaged workflow');
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('surfaces the load error of a packaged workflow folder holding two YAML files', async () => {
    const testDir = join(tmpdir(), `wf-get-crowded-packaged-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'test');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'one.yaml'), 'name: one\nnodes: []\n');
    await writeFile(join(packageDir, 'two.yaml'), 'name: two\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe(
        "Workflow file is invalid: Packaged workflow 'author-pack/test' must contain exactly one .yaml or .yml file (found 2)."
      );
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('surfaces the load error of an invalid packaged workflow folder found by its YAML stem', async () => {
    const testDir = join(tmpdir(), `wf-get-invalid-folder-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'test..v2');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'test.yaml'), 'name: test\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe(
        "Workflow file is invalid: Invalid packaged workflow directory 'author-pack/test..v2'."
      );
    } finally {
      await removeTempTree(testDir);
    }
  });

  test("opens a packaged workflow whose name a malformed folder's YAML stem shares", async () => {
    const testDir = join(tmpdir(), `wf-get-stem-shared-${Date.now()}`);
    const packRoot = join(testDir, '.archon', 'workflows', 'team');
    await mkdir(join(packRoot, 'flow'), { recursive: true });
    await mkdir(join(packRoot, 'crowded'), { recursive: true });
    await writeFile(join(packRoot, 'flow', 'flow.yaml'), 'name: flow\nnodes: []\n');
    await writeFile(join(packRoot, 'crowded', 'flow.yaml'), 'name: flow\nnodes: []\n');
    await writeFile(join(packRoot, 'crowded', 'two.yaml'), 'name: two\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/flow?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { filename: string };
      expect(body.filename).toBe('team/flow/flow.yaml');
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('a malformed packaged folder does not answer to other workflow names', async () => {
    const testDir = join(tmpdir(), `wf-get-beside-malformed-${Date.now()}`);
    const packRoot = join(testDir, '.archon', 'workflows', 'author-pack');
    await mkdir(join(packRoot, 'good'), { recursive: true });
    await mkdir(join(packRoot, 'crowded'), { recursive: true });
    await writeFile(join(packRoot, 'good', 'good.yaml'), 'name: good\nnodes: []\n');
    await writeFile(join(packRoot, 'crowded', 'one.yaml'), 'name: one\nnodes: []\n');
    await writeFile(join(packRoot, 'crowded', 'two.yaml'), 'name: two\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      expect((await app.request(`/api/workflows/good?cwd=${testDir}`)).status).toBe(200);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      expect((await app.request(`/api/workflows/absent-flow?cwd=${testDir}`)).status).toBe(404);
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('fails the lookup when a packaged workflow folder cannot be read', async () => {
    const testDir = join(tmpdir(), `wf-get-unreadable-folder-${Date.now()}`);
    const packDir = join(testDir, '.archon', 'workflows', 'author-pack');
    await mkdir(join(packDir, 'locked'), { recursive: true });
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
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe('Failed to read workflow');
      expect(readFoldersSpy).toHaveBeenCalled();
    } finally {
      readFoldersSpy.mockRestore();
      await removeTempTree(testDir);
    }
  });

  test('classifies a package in the app workflow root as bundled', async () => {
    const testDir = join(tmpdir(), `wf-get-source-bundle-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'release-flow');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'definition.yaml'), 'name: test\nnodes: []\n');
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      workflowsRoot
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { source: string };
      expect(body.source).toBe('bundled');
    } finally {
      defaultsPathSpy.mockRestore();
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('a malformed package in the app workflow root does not hide a home workflow of that name', async () => {
    const testDir = join(tmpdir(), `wf-get-source-bundle-malformed-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'test');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'one.yaml'), 'name: one\nnodes: []\n');
    await writeFile(join(packageDir, 'two.yaml'), 'name: two\nnodes: []\n');
    const tmpHome = join(testDir, 'home');
    await mkdir(join(tmpHome, 'workflows'), { recursive: true });
    await writeFile(join(tmpHome, 'workflows', 'test.yaml'), 'name: test\nnodes: []\n');
    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = tmpHome;
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      workflowsRoot
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { source: string; filename: string };
      expect(body.source).toBe('global');
      expect(body.filename).toBe('test.yaml');
    } finally {
      defaultsPathSpy.mockRestore();
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await removeTempTree(testDir);
    }
  });

  test('keeps a flat workflow in the app workflow root project-scoped', async () => {
    const testDir = join(tmpdir(), `wf-get-source-project-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    await mkdir(workflowsRoot, { recursive: true });
    await writeFile(join(workflowsRoot, 'test.yaml'), 'name: test\nnodes: []\n');
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      workflowsRoot
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { source: string; filename: string };
      expect(body.source).toBe('project');
      expect(body.filename).toBe('test.yaml');
    } finally {
      defaultsPathSpy.mockRestore();
      await rm(testDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/workflows/:name - cwd validation', () => {
  test('returns 400 when cwd is not a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // default mock returns /tmp/project; /etc/secrets is not registered
    const response = await app.request('/api/workflows/archon-review?cwd=/etc/secrets');
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid cwd');
  });
});

describe('PUT /api/workflows/:name', () => {
  test('returns 400 for invalid name', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/..secret', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'test' } }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid workflow name');
  });

  test('returns 400 for missing definition', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/my-workflow', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ other: 'data' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('definition');
  });

  test('falls back to getArchonHome() when no cwd and no codebases registered', async () => {
    const testArchonHome = join(tmpdir(), `archon-home-test-${Date.now()}`);
    process.env.ARCHON_HOME = testArchonHome;

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => []);
      mockParseWorkflow.mockReturnValueOnce({
        workflow: makeTestWorkflow({ name: 'my-workflow', description: 'test' }),
        error: null,
        warnings: [],
      });

      const response = await app.request('/api/workflows/my-workflow', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: {
            name: 'my-workflow',
            description: 'test',
            nodes: [{ id: 'n1', command: 'assist' }],
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { workflow: object; source: string };
      expect(body.source).toBe('project');
    } finally {
      delete process.env.ARCHON_HOME;
      await rm(testArchonHome, { recursive: true, force: true });
    }
  });

  test('returns 400 when definition fails validation', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockParseWorkflow.mockReturnValueOnce({
      workflow: null,
      error: {
        filename: 'test.yaml',
        error: 'missing required fields',
        errorType: 'validation_error',
      },
    });

    const response = await app.request('/api/workflows/my-workflow', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'my-workflow', description: 'bad' } }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; detail: string };
    expect(body.error).toContain('invalid');
    expect(body.detail).toBeDefined();
  });

  test('saves valid workflow and returns parsed workflow with source:project', async () => {
    const testDir = join(tmpdir(), `wf-put-test-${Date.now()}`);

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/my-workflow?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: {
            name: 'my-workflow',
            description: 'Test',
            nodes: [{ id: 'plan', command: 'plan' }],
          },
        }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        workflow: { name: string };
        filename: string;
        source: string;
      };
      expect(body.workflow).toBeDefined();
      expect(body.filename).toBe('my-workflow.yaml');
      expect(body.source).toBe('project');
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('saves valid workflow to ARCHON_HOME workflows when source=global', async () => {
    const testArchonHome = join(tmpdir(), `archon-home-put-global-${Date.now()}`);
    process.env.ARCHON_HOME = testArchonHome;

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      const response = await app.request('/api/workflows/global-workflow?source=global', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: {
            name: 'global-workflow',
            description: 'Global workflow',
            nodes: [{ id: 'plan', command: 'plan' }],
          },
        }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        workflow: { name: string };
        filename: string;
        source: string;
      };
      expect(body.workflow).toBeDefined();
      expect(body.filename).toBe('global-workflow.yaml');
      expect(body.source).toBe('global');

      const saved = await readFile(
        join(testArchonHome, 'workflows', 'global-workflow.yaml'),
        'utf-8'
      );
      expect(saved).toContain('name: global-workflow');
    } finally {
      delete process.env.ARCHON_HOME;
      await rm(testArchonHome, { recursive: true, force: true });
    }
  });

  test('returns 400 when source is not project or global', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/some-workflow?source=bundled', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        definition: {
          name: 'some-workflow',
          description: 'x',
          nodes: [{ id: 'a', command: 'a' }],
        },
      }),
    });
    expect(response.status).toBe(400);
  });

  test('updates a packaged workflow in place instead of creating a flat duplicate', async () => {
    const testDir = join(tmpdir(), `wf-put-packaged-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'release-flow');
    const packagedPath = join(packageDir, 'definition.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(packagedPath, 'name: test\ndescription: Before\nnodes: []\n');
    const collidingFlatPath = join(testDir, '.archon', 'workflows', 'test.yaml');
    await writeFile(
      collidingFlatPath,
      'name: legacy\ndescription: Filename collision\nnodes: []\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: { name: 'test', description: 'After', nodes: [] },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { filename: string };
      expect(body.filename).toBe('author-pack/release-flow/definition.yaml');
      expect(await readFile(packagedPath, 'utf-8')).toContain('description: After');
      expect(await readFile(collidingFlatPath, 'utf-8')).toContain(
        'description: Filename collision'
      );
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('does not update either package when declared workflow names collide', async () => {
    const testDir = join(tmpdir(), `wf-put-packaged-collision-${Date.now()}`);
    const first = join(testDir, '.archon', 'workflows', 'pack-a', 'flow-a', 'a.yaml');
    const second = join(testDir, '.archon', 'workflows', 'pack-b', 'flow-b', 'b.yaml');
    await mkdir(dirname(first), { recursive: true });
    await mkdir(dirname(second), { recursive: true });
    const firstContent = 'name: test\ndescription: First\nnodes: []\n';
    const secondContent = 'name: test\ndescription: Second\nnodes: []\n';
    await writeFile(first, firstContent);
    await writeFile(second, secondContent);

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'test', description: 'After', nodes: [] } }),
      });

      expect(response.status).toBe(500);
      expect(await readFile(first, 'utf-8')).toBe(firstContent);
      expect(await readFile(second, 'utf-8')).toBe(secondContent);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('refuses to save when the name matches a malformed packaged workflow folder', async () => {
    const testDir = join(tmpdir(), `wf-put-crowded-packaged-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'test');
    const firstContent = 'name: one\nnodes: []\n';
    const secondContent = 'name: two\nnodes: []\n';
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'one.yaml'), firstContent);
    await writeFile(join(packageDir, 'two.yaml'), secondContent);

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'test', nodes: [] } }),
      });
      expect(response.status).toBe(500);
      const body = (await response.json()) as { detail?: string };
      expect(body.detail).toBe(
        "Packaged workflow 'author-pack/test' must contain exactly one .yaml or .yml file (found 2)."
      );
      await expect(access(join(workflowsRoot, 'test.yaml'))).rejects.toThrow();
      expect(await readFile(join(packageDir, 'one.yaml'), 'utf-8')).toBe(firstContent);
      expect(await readFile(join(packageDir, 'two.yaml'), 'utf-8')).toBe(secondContent);
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('refuses to overwrite a packaged workflow in the app bundled root', async () => {
    const testDir = join(tmpdir(), `wf-put-source-bundle-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'release-flow');
    const packagedPath = join(packageDir, 'definition.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(packagedPath, 'name: test\ndescription: Before\nnodes: []\n');
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      workflowsRoot
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'test', description: 'After', nodes: [] } }),
      });

      expect(response.status).toBe(400);
      expect(await readFile(packagedPath, 'utf-8')).toContain('description: Before');
    } finally {
      defaultsPathSpy.mockRestore();
      await rm(testDir, { recursive: true, force: true });
    }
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
      const testDir = join(tmpdir(), `wf-put-comments-${Date.now()}-${Math.random()}`);
      const filePath = join(testDir, '.archon', 'workflows', 'my-flow.yaml');
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, source);
      try {
        const app = createTestApp();
        registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
        mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
        const response = await app.request(`/api/workflows/my-flow?cwd=${testDir}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ definition: body }),
        });
        return { status: response.status, saved: await readFile(filePath, 'utf-8') };
      } finally {
        await removeTempTree(testDir);
      }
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

describe('a namespaced workflow name', () => {
  test('saves and deletes under the same rule GET opens it with', async () => {
    const testDir = join(tmpdir(), `wf-ns-put-del-test-${Date.now()}`);
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementation(async () => [{ default_cwd: testDir }]);

      const saved = await app.request(`/api/workflows/triage%2Freview?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          definition: {
            name: 'triage/review',
            description: 'd',
            nodes: [{ id: 'n', bash: 'true' }],
          },
        }),
      });
      expect(saved.status).toBe(200);
      const file = join(testDir, '.archon', 'workflows', 'triage', 'review.yaml');
      await access(file);

      const deleted = await app.request(`/api/workflows/triage%2Freview?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(deleted.status).toBe(200);
      await expect(access(file)).rejects.toThrow();
    } finally {
      mockListCodebases.mockImplementation(async () => [{ default_cwd: '/tmp/project' }]);
      await removeTempTree(testDir);
    }
  });
});

describe('DELETE /api/workflows/:name', () => {
  test('returns 400 for bundled default name', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // archon-review is in the real BUNDLED_WORKFLOWS
    const response = await app.request('/api/workflows/archon-review', { method: 'DELETE' });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('archon-review');
  });

  test('returns 404 when workflow file not found', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // Uses real unlink on a path that definitely does not exist → natural ENOENT → 404
    const response = await app.request('/api/workflows/test-nonexistent-workflow-xyz', {
      method: 'DELETE',
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('test-nonexistent-workflow-xyz');
  });

  test('falls back to getArchonHome() when no cwd and no codebases, returns 404 for missing file', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    mockListCodebases.mockImplementationOnce(async () => []);

    const response = await app.request('/api/workflows/nonexistent-no-cwd-test', {
      method: 'DELETE',
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('nonexistent-no-cwd-test');
  });

  test('removes existing workflow file and returns deleted:true', async () => {
    const testDir = join(tmpdir(), `wf-del-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'to-delete.yaml'),
      'name: x\ndescription: y\nnodes:\n  - id: z\n    command: z\n'
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/to-delete?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { deleted: boolean; name: string };
      expect(body.deleted).toBe(true);
      expect(body.name).toBe('to-delete');
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('removes workflow stored only as .yml and returns deleted:true', async () => {
    const testDir = join(tmpdir(), `wf-del-yml-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    const ymlPath = join(workflowDir, 'to-delete-yml.yml');
    await writeFile(ymlPath, 'name: x\ndescription: y\nnodes:\n  - id: z\n    command: z\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/to-delete-yml?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { deleted: boolean; name: string };
      expect(body.deleted).toBe(true);
      expect(body.name).toBe('to-delete-yml');
      await expect(access(ymlPath)).rejects.toThrow();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('removes both .yaml and .yml twins so neither stays discoverable', async () => {
    const testDir = join(tmpdir(), `wf-del-twin-test-${Date.now()}`);
    const workflowDir = join(testDir, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    const yamlPath = join(workflowDir, 'twin.yaml');
    const ymlPath = join(workflowDir, 'twin.yml');
    await writeFile(yamlPath, 'name: twin\ndescription: yaml\nnodes:\n  - id: z\n    command: z\n');
    await writeFile(ymlPath, 'name: twin\ndescription: yml\nnodes:\n  - id: z\n    command: z\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/twin?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { deleted: boolean; name: string };
      expect(body.deleted).toBe(true);
      expect(body.name).toBe('twin');
      // Both variants must be gone — a surviving twin would stay active.
      await expect(access(yamlPath)).rejects.toThrow();
      await expect(access(ymlPath)).rejects.toThrow();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('does not match or delete a pack-root fixtures directory (#3183)', async () => {
    const testDir = join(tmpdir(), `wf-del-fixtures-${Date.now()}`);
    const packDir = join(testDir, '.archon', 'workflows', 'author-pack');
    const fixturesDir = join(packDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    const fixturePath = join(fixturesDir, 'clean.stubs.yaml');
    await writeFile(fixturePath, 'name: clean.stubs\ndescription: not a workflow\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/clean.stubs?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(response.status).toBe(404);
      await expect(readFile(fixturePath, 'utf-8')).resolves.toContain('clean.stubs');
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('removes home-scoped .yml workflow when source=global', async () => {
    const testArchonHome = join(tmpdir(), `archon-home-del-yml-${Date.now()}`);
    const workflowDir = join(testArchonHome, 'workflows');
    await mkdir(workflowDir, { recursive: true });
    const ymlPath = join(workflowDir, 'home-yml-delete.yml');
    await writeFile(ymlPath, 'name: x\ndescription: y\nnodes:\n  - id: z\n    command: z\n');

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = testArchonHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      const response = await app.request('/api/workflows/home-yml-delete?source=global', {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { deleted: boolean; name: string };
      expect(body.deleted).toBe(true);
      expect(body.name).toBe('home-yml-delete');
      await expect(access(ymlPath)).rejects.toThrow();
    } finally {
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(testArchonHome, { recursive: true, force: true });
    }
  });

  test('removes home-scoped workflow file when source=global', async () => {
    const testArchonHome = join(tmpdir(), `archon-home-del-global-${Date.now()}`);
    const workflowDir = join(testArchonHome, 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, 'home-to-delete.yaml'),
      'name: home-to-delete\ndescription: y\nnodes:\n  - id: z\n    command: z\n'
    );

    const prevArchonHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = testArchonHome;
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      const response = await app.request('/api/workflows/home-to-delete?source=global', {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { deleted: boolean; name: string };
      expect(body.deleted).toBe(true);
      expect(body.name).toBe('home-to-delete');

      // Confirm the file is gone from the home-scoped location.
      const fsPromises = await import('fs/promises');
      await expect(fsPromises.access(join(workflowDir, 'home-to-delete.yaml'))).rejects.toThrow();
    } finally {
      if (prevArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = prevArchonHome;
      }
      await rm(testArchonHome, { recursive: true, force: true });
    }
  });

  test('returns 400 when source is not project or global', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/some-workflow?source=bundled', {
      method: 'DELETE',
    });
    expect(response.status).toBe(400);
  });

  test('deletes a packaged workflow by its declared name', async () => {
    const testDir = join(tmpdir(), `wf-delete-packaged-${Date.now()}`);
    const packageDir = join(testDir, '.archon', 'workflows', 'author-pack', 'release-flow');
    const packagedPath = join(packageDir, 'definition.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(packagedPath, 'name: test\ndescription: Packaged\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);

      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      await expect(access(packageDir)).rejects.toThrow();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('fetches, saves and deletes a workflow of a project that is itself a pack folder', async () => {
    const testDir = join(tmpdir(), `wf-pack-folder-${Date.now()}`);
    await mkdir(join(testDir, 'one'), { recursive: true });
    await writeFile(
      join(testDir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'demo-pack',
        description: 'demo',
        entrypoints: { one: 'one/one.yaml' },
      })
    );
    const packFile = join(testDir, 'one', 'one.yaml');
    await writeFile(packFile, 'name: one\ndescription: Before\nnodes: []\n');
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementation(async () => [{ default_cwd: testDir }]);

      const fetched = await app.request(`/api/workflows/one?cwd=${testDir}`);
      expect(fetched.status).toBe(200);
      expect(((await fetched.json()) as { filename: string }).filename).toBe(
        'demo-pack/one/one.yaml'
      );

      const saved = await app.request(`/api/workflows/one?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'one', description: 'After', nodes: [] } }),
      });
      expect(saved.status).toBe(200);
      expect(await readFile(packFile, 'utf-8')).toContain('description: After');
      await expect(access(join(testDir, '.archon', 'workflows', 'one.yaml'))).rejects.toThrow();

      const deleted = await app.request(`/api/workflows/one?cwd=${testDir}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      await expect(access(join(testDir, 'one'))).rejects.toThrow();
    } finally {
      mockListCodebases.mockImplementation(async () => [{ default_cwd: '/tmp/project' }]);
      await removeTempTree(testDir);
    }
  });

  test('refuses to save a name that a pack folder and its workflow folder both hold', async () => {
    const testDir = join(tmpdir(), `wf-pack-folder-twin-${Date.now()}`);
    await mkdir(join(testDir, 'one'), { recursive: true });
    await mkdir(join(testDir, '.archon', 'workflows'), { recursive: true });
    await writeFile(
      join(testDir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'demo-pack',
        description: 'demo',
        entrypoints: { one: 'one/one.yaml' },
      })
    );
    const packFile = join(testDir, 'one', 'one.yaml');
    const flatFile = join(testDir, '.archon', 'workflows', 'one.yaml');
    const content = 'name: one\ndescription: Before\nnodes: []\n';
    await writeFile(packFile, content);
    await writeFile(flatFile, content);
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const saved = await app.request(`/api/workflows/one?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'one', description: 'After', nodes: [] } }),
      });
      expect(saved.status).toBe(500);
      expect(await readFile(packFile, 'utf-8')).toBe(content);
      expect(await readFile(flatFile, 'utf-8')).toBe(content);
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('refuses the workflows of a pack folder that also holds a nested copy of its pack', async () => {
    const testDir = join(tmpdir(), `wf-pack-folder-nested-${Date.now()}`);
    const nestedCopy = join(testDir, '.archon', 'workflows', 'demo-pack');
    const nestedDir = join(nestedCopy, 'one');
    await mkdir(join(testDir, 'one'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    const manifest = JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'demo-pack',
      description: 'demo',
      entrypoints: { one: 'one/one.yaml' },
    });
    await writeFile(join(testDir, 'archon-plugin.json'), manifest);
    const content = 'name: one\ndescription: Before\nnodes: []\n';
    const packFile = join(testDir, 'one', 'one.yaml');
    const nestedFile = join(nestedDir, 'one.yaml');
    await writeFile(packFile, content);
    await writeFile(nestedFile, content);
    const rootOnlyDir = join(testDir, 'root-only');
    const nestedOnlyDir = join(testDir, '.archon', 'workflows', 'demo-pack', 'nested-only');
    await mkdir(rootOnlyDir);
    await mkdir(nestedOnlyDir);
    await writeFile(join(rootOnlyDir, 'root-only.yaml'), 'name: root-only\nnodes: []\n');
    await writeFile(join(nestedOnlyDir, 'nested-only.yaml'), 'name: nested-only\nnodes: []\n');
    for (const brokenDir of [
      join(testDir, 'root-broken'),
      join(testDir, '.archon', 'workflows', 'demo-pack', 'nested-broken'),
    ]) {
      await mkdir(brokenDir);
      await writeFile(join(brokenDir, 'a.yaml'), 'name: a\nnodes: []\n');
      await writeFile(join(brokenDir, 'b.yaml'), 'name: b\nnodes: []\n');
    }
    // Two loose files of the copy's folder declare one name, so discovery lists neither.
    const twinFiles = ['twin-a.yaml', 'twin-b.yaml'].map(file => join(nestedCopy, file));
    const twin = 'name: twin\ndescription: Twin\nnodes:\n  - id: run\n    bash: echo twin\n';
    for (const file of twinFiles) await writeFile(file, twin);
    const errorSpy = spyOn(getLog(), 'error');
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementation(async () => [{ default_cwd: testDir }]);

      for (const name of ['one', 'root-only', 'nested-only']) {
        errorSpy.mockClear();
        const fetched = await app.request(`/api/workflows/${name}?cwd=${testDir}`);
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
      for (const name of ['root-broken', 'nested-broken']) {
        const fetched = await app.request(`/api/workflows/${name}?cwd=${testDir}`);
        expect(fetched.status).toBe(500);
        expect(((await fetched.json()) as { error: string }).error).toBe(
          `Workflow file is invalid: Packaged workflow 'demo-pack/${name}' must contain exactly one .yaml or .yml file (found 2).`
        );
      }
      const savedBroken = await app.request(`/api/workflows/nested-broken?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'nested-broken', nodes: [] } }),
      });
      expect(savedBroken.status).toBe(500);
      const brokenBody = (await savedBroken.json()) as { detail?: string };
      expect(brokenBody.detail).toBe(
        "Packaged workflow 'demo-pack/nested-broken' must contain exactly one .yaml or .yml file (found 2)."
      );
      await expect(
        access(join(testDir, '.archon', 'workflows', 'nested-broken.yaml'))
      ).rejects.toThrow();
      for (const name of ['one', 'twin']) {
        const saved = await app.request(`/api/workflows/${name}?cwd=${testDir}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ definition: { name, description: 'After', nodes: [] } }),
        });
        expect(saved.status).toBe(500);
      }
      await expect(access(join(testDir, '.archon', 'workflows', 'twin.yaml'))).rejects.toThrow();
      for (const file of twinFiles) {
        expect(await readFile(file, 'utf-8')).toBe(twin);
      }
      const deleted = await app.request(`/api/workflows/one?cwd=${testDir}`, { method: 'DELETE' });
      expect(deleted.status).toBe(500);
      expect(await readFile(packFile, 'utf-8')).toBe(content);
      expect(await readFile(nestedFile, 'utf-8')).toBe(content);

      // With its own manifest the nested copy is a pack, and discovery loads none of its files.
      await writeFile(join(nestedCopy, 'archon-plugin.json'), manifest);
      await writeFile(join(nestedCopy, 'review.yaml'), 'name: review\nnodes: []\n');
      for (const name of ['demo-pack%2Freview', 'DEMO-PACK%2Freview']) {
        const fetched = await app.request(`/api/workflows/${name}?cwd=${testDir}`);
        expect(fetched.status).toBe(500);
      }
      const byDeclaredName = await app.request(`/api/workflows/review?cwd=${testDir}`);
      expect(byDeclaredName.status).toBe(404);
      const savedInCopy = await app.request(`/api/workflows/demo-pack%2Fnew?cwd=${testDir}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ definition: { name: 'demo-pack/new', nodes: [] } }),
      });
      expect(savedInCopy.status).toBe(500);
      await expect(access(join(nestedCopy, 'new.yaml'))).rejects.toThrow();
    } finally {
      errorSpy.mockRestore();
      mockListCodebases.mockImplementation(async () => [{ default_cwd: '/tmp/project' }]);
      await removeTempTree(testDir);
    }
  });

  test("a nested copy of the root pack leaves the project's other workflows reachable", async () => {
    const testDir = join(tmpdir(), `wf-pack-folder-nested-other-${Date.now()}`);
    const workflowsDir = join(testDir, '.archon', 'workflows');
    const nestedCopy = join(workflowsDir, 'demo-pack');
    const nestedDir = join(nestedCopy, 'one');
    const flatFile = join(workflowsDir, 'other.yaml');
    const workflow = (name: string): string =>
      `name: ${name}\ndescription: Before\nnodes:\n  - id: run\n    bash: echo ${name}\n`;
    await mkdir(join(testDir, 'one'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    await writeFile(
      join(testDir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'demo-pack',
        description: 'demo',
        entrypoints: { one: 'one/one.yaml' },
      })
    );
    await writeFile(join(testDir, 'one', 'one.yaml'), workflow('one'));
    await writeFile(join(nestedDir, 'one.yaml'), workflow('one'));
    await writeFile(flatFile, workflow('other'));
    // Both copies also declare `shared`, in a file whose name no flat file shares; discovery
    // loads neither copy and lists the flat `shared`.
    for (const dir of [join(testDir, 'shared-copy'), join(nestedCopy, 'shared-copy')]) {
      await mkdir(dir);
      await writeFile(join(dir, 'workflow.yaml'), workflow('shared'));
    }
    await writeFile(join(workflowsDir, 'shared.yaml'), workflow('shared'));
    // Another pack and the nested copy both declare `x`, in files of different names;
    // discovery lists the other pack's `x`.
    const packagedFile = join(workflowsDir, 'q-pack', 'x', 'x.yaml');
    const copyFile = join(nestedCopy, 'x-copy', 'x-copy.yaml');
    for (const file of [packagedFile, copyFile]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, workflow('x'));
    }
    // With no manifest of its own, the nested copy's folder is also a grouping folder, and
    // discovery lists its loose files by the names they declare.
    const looseFile = join(nestedCopy, 'loose-file.yaml');
    await writeFile(looseFile, workflow('loose'));
    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementation(async () => [{ default_cwd: testDir }]);

      const fetched = await app.request(`/api/workflows/other?cwd=${testDir}`);
      expect(fetched.status).toBe(200);
      const shared = await app.request(`/api/workflows/shared?cwd=${testDir}`);
      expect(shared.status).toBe(200);
      expect(((await shared.json()) as { filename: string }).filename).toBe('shared.yaml');
      const otherPack = await app.request(`/api/workflows/x?cwd=${testDir}`);
      expect(otherPack.status).toBe(200);
      expect(((await otherPack.json()) as { filename: string }).filename).toBe('q-pack/x/x.yaml');
      const loose = await app.request(`/api/workflows/loose?cwd=${testDir}`);
      expect(loose.status).toBe(200);
      expect(((await loose.json()) as { filename: string }).filename).toBe(
        'demo-pack/loose-file.yaml'
      );
      const looseByPath = await app.request(`/api/workflows/demo-pack%2Floose-file?cwd=${testDir}`);
      expect(looseByPath.status).toBe(500);

      // A save changes the file the lookup found and writes no flat file beside it; a delete
      // removes that file, or a packaged workflow's folder.
      for (const [name, file, removed] of [
        ['other', flatFile, flatFile],
        ['x', packagedFile, dirname(packagedFile)],
        ['loose', looseFile, looseFile],
      ]) {
        const saved = await app.request(`/api/workflows/${name}?cwd=${testDir}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ definition: { name, description: 'After', nodes: [] } }),
        });
        expect(saved.status).toBe(200);
        expect(await readFile(file, 'utf-8')).toContain('description: After');
        if (file !== flatFile) {
          await expect(access(join(workflowsDir, `${name}.yaml`))).rejects.toThrow();
        }

        const deleted = await app.request(`/api/workflows/${name}?cwd=${testDir}`, {
          method: 'DELETE',
        });
        expect(deleted.status).toBe(200);
        await expect(access(removed)).rejects.toThrow();
      }
      expect(await readFile(copyFile, 'utf-8')).toBe(workflow('x'));
    } finally {
      mockListCodebases.mockImplementation(async () => [{ default_cwd: '/tmp/project' }]);
      await removeTempTree(testDir);
    }
  });

  test("a malformed root manifest leaves the project's other workflows reachable", async () => {
    // A manifest that is not JSON, and one that does not read as a file.
    for (const [index, writeManifest] of [
      (file: string) => writeFile(file, '{ not json'),
      (file: string) => mkdir(file),
    ].entries()) {
      const testDir = join(tmpdir(), `wf-pack-folder-malformed-${Date.now()}-${index}`);
      const flatFile = join(testDir, '.archon', 'workflows', 'other.yaml');
      await mkdir(join(testDir, '.archon', 'workflows'), { recursive: true });
      await writeManifest(join(testDir, 'archon-plugin.json'));
      await writeFile(flatFile, 'name: other\ndescription: Before\nnodes: []\n');
      try {
        const app = createTestApp();
        registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
        mockListCodebases.mockImplementation(async () => [{ default_cwd: testDir }]);

        const fetched = await app.request(`/api/workflows/other?cwd=${testDir}`);
        expect(fetched.status).toBe(200);

        const saved = await app.request(`/api/workflows/other?cwd=${testDir}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ definition: { name: 'other', description: 'After', nodes: [] } }),
        });
        expect(saved.status).toBe(200);
        expect(await readFile(flatFile, 'utf-8')).toContain('description: After');

        const deleted = await app.request(`/api/workflows/other?cwd=${testDir}`, {
          method: 'DELETE',
        });
        expect(deleted.status).toBe(200);
        await expect(access(flatFile)).rejects.toThrow();
      } finally {
        mockListCodebases.mockImplementation(async () => [{ default_cwd: '/tmp/project' }]);
        await removeTempTree(testDir);
      }
    }
  });

  test('refuses to delete when the name matches a malformed packaged workflow folder', async () => {
    const testDir = join(tmpdir(), `wf-delete-crowded-packaged-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'test');
    const flatPath = join(workflowsRoot, 'test.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'one.yaml'), 'name: one\nnodes: []\n');
    await writeFile(join(packageDir, 'two.yaml'), 'name: two\nnodes: []\n');
    await writeFile(flatPath, 'name: other\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(500);
      const body = (await response.json()) as { detail?: string };
      expect(body.detail).toBe(
        "Packaged workflow 'author-pack/test' must contain exactly one .yaml or .yml file (found 2)."
      );
      await access(flatPath);
      await access(join(packageDir, 'one.yaml'));
      await access(join(packageDir, 'two.yaml'));
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('deletes a flat workflow that answers to the name beside a malformed packaged folder', async () => {
    const testDir = join(tmpdir(), `wf-delete-flat-beside-malformed-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'test');
    const flatPath = join(workflowsRoot, 'test.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'one.yaml'), 'name: one\nnodes: []\n');
    await writeFile(join(packageDir, 'two.yaml'), 'name: two\nnodes: []\n');
    await writeFile(flatPath, 'name: test\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(200);
      await expect(access(flatPath)).rejects.toThrow();
      await access(join(packageDir, 'one.yaml'));
      await access(join(packageDir, 'two.yaml'));
    } finally {
      await removeTempTree(testDir);
    }
  });

  test('does not delete either package when declared workflow names collide', async () => {
    const testDir = join(tmpdir(), `wf-delete-packaged-collision-${Date.now()}`);
    const first = join(testDir, '.archon', 'workflows', 'pack-a', 'flow-a', 'a.yaml');
    const second = join(testDir, '.archon', 'workflows', 'pack-b', 'flow-b', 'b.yaml');
    await mkdir(dirname(first), { recursive: true });
    await mkdir(dirname(second), { recursive: true });
    await writeFile(first, 'name: test\nnodes: []\n');
    await writeFile(second, 'name: test\nnodes: []\n');

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(500);
      await access(first);
      await access(second);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test('refuses to delete a packaged workflow in the app bundled root', async () => {
    const testDir = join(tmpdir(), `wf-delete-source-bundle-${Date.now()}`);
    const workflowsRoot = join(testDir, '.archon', 'workflows');
    const packageDir = join(workflowsRoot, 'author-pack', 'release-flow');
    const packagedPath = join(packageDir, 'definition.yaml');
    await mkdir(packageDir, { recursive: true });
    await writeFile(packagedPath, 'name: test\nnodes: []\n');
    const defaultsPathSpy = spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(
      workflowsRoot
    );

    try {
      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);
      mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: testDir }]);
      const response = await app.request(`/api/workflows/test?cwd=${testDir}`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(400);
      await access(packagedPath);
    } finally {
      defaultsPathSpy.mockRestore();
      await rm(testDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/workflows - cwd validation', () => {
  test('returns 400 when cwd is not a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // default mock returns /tmp/project; /etc is not registered
    const response = await app.request('/api/workflows?cwd=/etc');
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid cwd');
  });

  test('accepts cwd matching a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    // default mock returns /tmp/project
    const response = await app.request('/api/workflows?cwd=/tmp/project');
    expect(response.status).toBe(200);
  });

  test('accepts a subdirectory of a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const cwd = encodeURIComponent(join('/tmp/project', 'packages', 'app'));
    const response = await app.request(`/api/workflows?cwd=${cwd}`);
    expect(response.status).toBe(200);
  });

  test('rejects a lookalike sibling, a climb out with .., a relative path, and a case variant', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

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

describe('PUT /api/workflows/:name - cwd validation', () => {
  test('returns 400 when cwd is not a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/my-workflow?cwd=/etc/secrets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: { name: 'my-workflow', description: 'test', nodes: [] } }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid cwd');
  });
});

describe('DELETE /api/workflows/:name - cwd validation', () => {
  test('returns 400 when cwd is not a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/workflows/some-workflow?cwd=/etc/secrets', {
      method: 'DELETE',
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid cwd');
  });
});

describe('GET /api/commands - cwd validation', () => {
  test('returns 400 when cwd is not a registered codebase path', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/commands?cwd=/etc/secrets');
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid cwd');
  });
});

describe('GET /api/commands', () => {
  test('includes bundled commands with source:bundled', async () => {
    const app = createTestApp();
    registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

    const response = await app.request('/api/commands');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { commands: Array<{ name: string; source: string }> };
    // archon-review is in the real BUNDLED_COMMANDS
    const archonAssist = body.commands.find(c => c.name === 'archon-review');
    expect(archonAssist).toBeDefined();
    expect(archonAssist?.source).toBe('bundled');
  });

  test('orders project commands by name and keeps project precedence on a collision', async () => {
    const projectDir = join(
      tmpdir(),
      `archon-api-commands-order-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );

    try {
      const commandsDir = join(projectDir, '.archon', 'commands');
      await mkdir(commandsDir, { recursive: true });
      // Created in reverse-alphabetical order. `archon-review` also exists as a
      // bundled command, so it exercises precedence as well as ordering.
      for (const name of ['zz-order', 'mm-order', 'archon-review', 'aa-order']) {
        await writeFile(join(commandsDir, `${name}.md`), `# ${name}`);
      }
      mockListCodebases.mockImplementation(async () => [{ default_cwd: projectDir }]);

      const app = createTestApp();
      registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

      const url = `/api/commands?cwd=${encodeURIComponent(projectDir)}`;
      const first = (await (await app.request(url)).json()) as {
        commands: Array<{ name: string; source: string }>;
      };
      const second = (await (await app.request(url)).json()) as {
        commands: Array<{ name: string; source: string }>;
      };

      expect(second.commands).toEqual(first.commands);

      const projectOnly = first.commands.filter(c => c.name.endsWith('-order')).map(c => c.name);
      expect(projectOnly).toEqual(['aa-order', 'mm-order', 'zz-order']);

      // The project copy wins the name AND keeps the bundled entry's position:
      // precedence changes the source, never the order. Asserting only that the
      // entry exists with source 'project' would stay green if the merge
      // re-sorted the response, which is the regression this pins.
      mockListCodebases.mockImplementation(async () => []);
      const bundledOnly = (await (await app.request('/api/commands')).json()) as {
        commands: Array<{ name: string; source: string }>;
      };
      const bundledIndex = bundledOnly.commands.findIndex(c => c.name === 'archon-review');
      expect(bundledOnly.commands[bundledIndex]).toEqual({
        name: 'archon-review',
        source: 'bundled',
      });
      expect(first.commands[bundledIndex]).toEqual({ name: 'archon-review', source: 'project' });
    } finally {
      mockListCodebases.mockReset();
      await removeTempTree(projectDir);
    }
  });

  test.skipIf(process.platform === 'win32')(
    'includes symlinked project command with source:project',
    async () => {
      const projectDir = join(
        tmpdir(),
        `archon-api-commands-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      const sourceDir = join(
        tmpdir(),
        `archon-api-commands-source-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );

      try {
        await mkdir(join(projectDir, '.archon', 'commands'), { recursive: true });
        await mkdir(sourceDir, { recursive: true });
        await writeFile(join(sourceDir, 'linked.md'), '# Linked command');
        await fsSymlink(
          join(sourceDir, 'linked.md'),
          join(projectDir, '.archon', 'commands', 'linked.md')
        );
        mockListCodebases.mockImplementationOnce(async () => [{ default_cwd: projectDir }]);

        const app = createTestApp();
        registerApiRoutes(app, {} as WebAdapter, {} as ConversationLockManager);

        const response = await app.request(`/api/commands?cwd=${encodeURIComponent(projectDir)}`);

        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          commands: Array<{ name: string; source: string }>;
        };
        expect(body.commands).toContainEqual({ name: 'linked', source: 'project' });
      } finally {
        await rm(projectDir, { recursive: true, force: true });
        await rm(sourceDir, { recursive: true, force: true });
      }
    }
  );
});

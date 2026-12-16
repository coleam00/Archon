import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import {
  mockFolderBackendPrepare,
  mockFolderBackendDestroy,
  mockCreateWorkflowRun,
  mockResolveFolderBackend,
  mockDiscoverWorkflowsWithConfig,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';

import { beforeEach, afterEach, describe, it, expect, spyOn, mock } from 'bun:test';

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { workflowRunCommand } from './workflow-run-owned';

// Imported harness hooks do not reset mocks between files in a grouped Bun process.
async function readSharedLaunchSettings() {
  const core = await import('@archon/core');
  const codebases = await import('@archon/core/db/codebases');
  return {
    codebase: await codebases.findCodebaseByDefaultCwd('/test/path'),
    discovery: await mockDiscoverWorkflowsWithConfig(
      '/test/path',
      core.loadConfig,
      createTestWorkflowHost().deps.providers
    ),
    config: await core.loadConfig('/test/path'),
  };
}

let sharedLaunchSettings: Awaited<ReturnType<typeof readSharedLaunchSettings>>;
beforeEach(async () => {
  sharedLaunchSettings = await readSharedLaunchSettings();
});
afterEach(async () => {
  expect(await readSharedLaunchSettings()).toEqual(sharedLaunchSettings);
});

describe('workflow run credential launch refusal', () => {
  it.each(
    [false, true].flatMap(detach => [
      { detach, adopt: false },
      { detach, adopt: true },
    ])
  )('blocks before isolation and spawning (%j)', async ({ detach, adopt }) => {
    const host = createTestWorkflowHost();
    const selectedFor: [string | undefined, string][] = [];
    host.deps.selectRunCredential = async (codebaseId, vendor) => {
      selectedFor.push([codebaseId, vendor]);
      return {
        state: 'stored',
        name: 'work',
        scope: 'install',
        kind: 'api_key',
        getStatus: async () =>
          adopt && vendor === 'anthropic'
            ? { state: 'usable', source: 'archon' }
            : {
                state: 'unusable',
                source: 'archon',
                evidence: 'stored credential unreadable',
              },
      };
    };
    const isolation = await import('@archon/isolation');
    const codebases = await import('@archon/core/db/codebases');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const discover = async (path: string | null) => ({
      workflows: [
        makeTestWorkflowWithSource({
          name: 'credential-run',
          provider: adopt && path === '/adopted/snapshot' ? 'codex' : 'claude',
        }),
      ],
      errors: [],
    });
    mockDiscoverWorkflowsWithConfig.mockImplementationOnce(discover);
    if (adopt) mockDiscoverWorkflowsWithConfig.mockImplementationOnce(discover);
    const adoptedRunId = '11111111-1111-1111-1111-111111111111';
    if (adopt) {
      const workflowDb = await import('@archon/core/db/workflows');
      (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(
        makeContinuationRun({ id: adoptedRunId })
      );
      const { resolveWorkflowAdoption } = await import('@archon/core/operations/workflow-adoption');
      (resolveWorkflowAdoption as ReturnType<typeof mock>).mockResolvedValueOnce({
        adoptedRun: { id: adoptedRunId, status: 'completed', working_path: '/old' },
        lane: { kind: 'checkout-branch', taskBranch: { kind: 'existing', branch: 'feature/dead' } },
      });
    }
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockClear();
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb',
      name: 'test/repo',
      default_cwd: '/test/path',
      kind: 'repo',
    });
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    (isolation.getIsolationProvider as ReturnType<typeof mock>).mockClear();
    mockResolveFolderBackend.mockClear();
    const spawn = spyOn(Bun, 'spawn');
    try {
      await expect(
        workflowRunCommand(host, '/test/path', 'credential-run', 'go', {
          detach,
          ...(adopt ? { adoptRunId: adoptedRunId } : {}),
        })
      ).rejects.toThrow(
        `Credential preflight failed for provider '${adopt ? 'codex' : 'claude'}' (vendor '${adopt ? 'openai' : 'anthropic'}'): credential cannot be used: stored credential unreadable`
      );
      // The project's codebase, not the CLI user, chooses the credential.
      expect(selectedFor).toContainEqual(['cb', adopt ? 'openai' : 'anthropic']);
      expect(codebases.findCodebaseByDefaultCwd).toHaveBeenCalledTimes(1);
      expect(isolation.getIsolationProvider).not.toHaveBeenCalled();
      expect(mockResolveFolderBackend).not.toHaveBeenCalled();
      expect(executeWorkflow).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });

  it.each([false, true])(
    "a refused selection stops the launch with the selection's message before its run row and worktree (detach: %p)",
    async detach => {
      const isolation = await import('@archon/isolation');
      const codebases = await import('@archon/core/db/codebases');
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
        workflows: [makeTestWorkflowWithSource({ name: 'refused-run', provider: 'claude' })],
        errors: [],
      });
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'cb',
        name: 'test/repo',
        default_cwd: '/test/path',
        kind: 'repo',
      });
      const message =
        "The project's default anthropic credential 'gone' no longer exists. Store it again.";
      const host = createTestWorkflowHost();
      host.deps.selectRunCredential = async () => ({ state: 'refused', message });
      (isolation.getIsolationProvider as ReturnType<typeof mock>).mockClear();
      mockCreateWorkflowRun.mockClear();
      const spawn = spyOn(Bun, 'spawn');
      try {
        await expect(
          workflowRunCommand(host, '/test/path', 'refused-run', 'go', { detach })
        ).rejects.toThrow(message);
        expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
        expect(isolation.getIsolationProvider).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        spawn.mockRestore();
      }
    }
  );

  it.each([false, true])(
    'a database-store worktree run with no native login is refused before its run row and worktree (detach: %p)',
    async detach => {
      const isolation = await import('@archon/isolation');
      const codebases = await import('@archon/core/db/codebases');
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
        workflows: [makeTestWorkflowWithSource({ name: 'native-run', provider: 'claude' })],
        errors: [],
      });
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockClear();
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'cb',
        name: 'test/repo',
        default_cwd: '/test/path',
        kind: 'repo',
      });
      const host = createTestWorkflowHost();
      const original = host.deps.getAgentProvider;
      const check = mock(
        async (_request: Parameters<ReturnType<typeof original>['checkCredential']>[0]) => ({
          state: 'not_connected' as const,
          source: 'native' as const,
        })
      );
      host.deps.getAgentProvider = id => ({ ...original(id), checkCredential: check });
      (isolation.getIsolationProvider as ReturnType<typeof mock>).mockClear();
      mockCreateWorkflowRun.mockClear();
      const spawn = spyOn(Bun, 'spawn');
      try {
        await expect(
          workflowRunCommand(host, '/test/path', 'native-run', 'go', { detach })
        ).rejects.toThrow('no usable login');
        expect(check.mock.calls[0]?.[0]).toMatchObject({ cwd: '/test/path' });
        expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
        expect(codebases.findCodebaseByDefaultCwd).toHaveBeenCalledTimes(1);
        expect(isolation.getIsolationProvider).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        spawn.mockRestore();
      }
    }
  );
});

for (const selection of ['flag', 'workflow', 'config'] as const) {
  it(`container credential check (${selection} selection) uses the runner and destroys a refused fresh container`, async () => {
    const codebases = await import('@archon/core/db/codebases');
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockClear();
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'folder-cb',
      name: 'folder',
      default_cwd: '/test/path',
      kind: 'folder',
      default_branch: null,
    });
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [
        makeTestWorkflowWithSource({
          name: 'container-auth',
          provider: 'claude',
          nodes: [{ id: 'ai', prompt: 'hello' }],
          ...(selection === 'workflow' ? { container: { enabled: true } } : {}),
        }),
      ],
      errors: [],
    });
    mockFolderBackendPrepare.mockImplementationOnce(async () => ({
      cwd: '/runner',
      execContext: { kind: 'container', containerId: 'runner-id' },
      envId: 'container-env-auth',
      overlayMode: 'fuse',
    }));
    const host = createTestWorkflowHost();
    if (selection === 'config') {
      const loadConfig = host.deps.loadConfig;
      host.deps.loadConfig = async cwd => ({
        ...(await loadConfig(cwd)),
        container: { enabled: true },
      });
    }
    const original = host.deps.getAgentProvider;
    const check = mock(
      async (_request: Parameters<ReturnType<typeof original>['checkCredential']>[0]) => ({
        state: 'not_connected' as const,
        source: 'native' as const,
      })
    );
    host.deps.getAgentProvider = id => ({ ...original(id), checkCredential: check });
    mockFolderBackendDestroy.mockClear();
    await expect(
      workflowRunCommand(
        host,
        '/test/path',
        'container-auth',
        'go',
        selection === 'flag' ? { container: true } : { noWorktree: true }
      )
    ).rejects.toThrow('no usable login');
    expect(codebases.findCodebaseByDefaultCwd).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toMatchObject({
      cwd: '/runner',
      execContext: { kind: 'container', containerId: 'runner-id' },
    });
    expect(mockFolderBackendDestroy).toHaveBeenCalledWith('container-env-auth');
  });
}

const trackTempRoot = trackTempRoots();

/**
 * A stand-in for the host CLI the run reaches the forge through: it records the
 * `forge check` request it was handed and answers that no plugin claims the host.
 */
function stubForgeCli(): { command: string; requestFile: string } {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-cli-')));
  const requestFile = join(dir, 'received.json');
  const script = join(dir, 'archon.ts');
  writeFileSync(
    script,
    `const args = process.argv.slice(2);
const dataFile = args[args.indexOf('--data-file') + 1];
await Bun.write(${JSON.stringify(requestFile)}, await Bun.file(dataFile).text());
console.log(JSON.stringify({
  operationId: 'op',
  ok: false,
  error: { kind: 'no_plugin_for_host', message: 'no forge plugin claims git.example' },
  remedy: 'Install a forge plugin that claims this host.',
}));
process.exitCode = 1;
`
  );
  return {
    command: JSON.stringify([process.execPath, '--no-env-file', script]),
    requestFile,
  };
}

describe('workflow run forge refusal', () => {
  let savedCliCommand: string | undefined;
  beforeEach(() => {
    savedCliCommand = process.env.ARCHON_CLI_COMMAND;
  });
  afterEach(() => {
    if (savedCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
    else process.env.ARCHON_CLI_COMMAND = savedCliCommand;
  });

  it.each([false, true])(
    'a pack whose forge no plugin serves is refused before its run row, worktree and nodes (detach: %p)',
    async detach => {
      const isolation = await import('@archon/isolation');
      const codebases = await import('@archon/core/db/codebases');
      const { executeWorkflow } = await import('@archon/workflows/executor');
      const entry = makeTestWorkflowWithSource({ name: 'forge-run', provider: 'claude' });
      // Only discovery sets a pack, so the fixture attaches the declaration it would read.
      entry.workflow.pack = {
        key: 'factory',
        workflow: entry.workflow.name,
        source: 'project',
        forge: { operations: ['pr.view'] },
      };
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({ workflows: [entry], errors: [] });
      // The check reads the remotes of a real checkout and runs the host CLI in it.
      const project = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-project-')));
      (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
        id: 'cb',
        name: 'test/repo',
        default_cwd: project,
        kind: 'repo',
      });
      Bun.spawnSync(['git', 'init', '-q', project]);
      Bun.spawnSync([
        'git',
        '-C',
        project,
        'remote',
        'add',
        'origin',
        'https://git.example/o/r.git',
      ]);
      const cli = stubForgeCli();
      process.env.ARCHON_CLI_COMMAND = cli.command;
      (isolation.getIsolationProvider as ReturnType<typeof mock>).mockClear();
      (executeWorkflow as ReturnType<typeof mock>).mockClear();
      mockCreateWorkflowRun.mockClear();

      const error = await workflowRunCommand(createTestWorkflowHost(), project, 'forge-run', 'go', {
        detach,
      }).catch((caught: unknown) => caught as Error);

      expect(error).toMatchObject({
        name: 'ForgeRequirementError',
        failures: [
          {
            remote: 'origin',
            reason: 'no_plugin_for_host',
            remedy: 'Install a forge plugin that claims this host.',
          },
        ],
      });
      expect(JSON.parse(await Bun.file(cli.requestFile).text())).toEqual({
        remote: 'https://git.example/o/r.git',
        operations: ['pr.view'],
      });
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(isolation.getIsolationProvider).not.toHaveBeenCalled();
      expect(executeWorkflow).not.toHaveBeenCalled();
    }
  );
});

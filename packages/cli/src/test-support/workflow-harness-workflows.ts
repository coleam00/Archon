/** Fakes for the `@archon/workflows` engine: discovery, source capture, execution and dry runs. */
import type * as WorkflowRunSource from '@archon/workflows/run-source';
import * as realRunSource from '@archon/workflows/run-source';
import * as realFixtureRunner from '@archon/workflows/fixture-runner';
import { afterAll, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type * as WorkflowDiscovery from '@archon/workflows/workflow-discovery';
import { withObservableCapturedSource } from '@archon/workflows/test-utils';

export const mockDiscoverWorkflowsWithConfig = mock<
  typeof WorkflowDiscovery.discoverWorkflowsWithConfig
>(() => Promise.resolve({ workflows: [], errors: [] }));
mock.module('@archon/workflows/workflow-discovery', () => ({
  discoverWorkflowsWithConfig: mockDiscoverWorkflowsWithConfig,
}));
mock.module('@archon/workflows/fixture-runner', () => ({
  NoFixturesError: realFixtureRunner.NoFixturesError,
  ignoredFixtureLines: realFixtureRunner.ignoredFixtureLines,
  runFixtures: mock(() => Promise.resolve({ results: [], passed: 0, failed: 0, ignored: [] })),
  formatFixtureReport: mock(() => 'FIXTURE REPORT'),
}));
const capturedSourceRecorders = new AsyncLocalStorage<string[]>();

export function recordCapturedSourceCalls<T>(body: (calls: string[]) => Promise<T>): Promise<T> {
  const calls: string[] = [];
  return capturedSourceRecorders.run(calls, () => body(calls));
}
/** The full owned roots shape a continuation carries — shared between the prepare and
 *  continuation mocks so the two cannot drift on which fields a `ResolvedContinuation`
 *  promises its consumer. */
export const CAPTURED_SOURCE_ROOTS: WorkflowRunSource.WorkflowSourceRoots = {
  project: '/test/capture/project',
  globalWorkflows: '/test/capture/global/workflows',
  globalCommands: '/test/capture/global/commands',
  globalScripts: '/test/capture/global/scripts',
  bundledWorkflows: '/test/capture/bundled/workflows',
  bundledCommands: '/test/capture/bundled/commands/defaults',
  installed: { kind: 'captured', captureRoot: '/test/capture' },
  kind: 'captured',
  anchor: {
    root: '/test/capture',
    digest: 'test-digest',
    config: {
      load_default_workflows: true,
      load_default_commands: true,
    },
  },
};
export const mockResolveContinuationWorkflow = mock<
  typeof WorkflowRunSource.resolveContinuationWorkflow
>(
  // Default: the run predates captures, so the caller keeps live discovery — what the
  // resume tests already assume. Tests that care about the frozen graph override
  // it per invocation.
  () => Promise.resolve(undefined)
);

export const mockArtifactsRoot = mkdtempSync(join(tmpdir(), 'archon-cli-container-artifacts-'));
afterAll(async () => {
  await removeTempTree(mockArtifactsRoot);
});

mock.module('@archon/workflows/executor', () => ({
  // Mirrors the real executor's adopt site (#2690): rename happens, then the wrap's
  // `capturedSourceOwner.adopt()` is called. For a continuation (no `preparedSource`)
  // the executor takes the legacy branch and does not adopt, so the wrap reclaims.
  executeWorkflow: mock((...args: unknown[]) => {
    const opts = args[7] as
      | {
          preparedSource?: unknown;
          capturedSourceOwner?: { adopt: () => void };
        }
      | undefined;
    if (opts?.preparedSource) opts.capturedSourceOwner?.adopt();
    return Promise.resolve({ success: true, workflowRunId: 'test-run-id' });
  }),
}));
mock.module('@archon/workflows/run-resume', () => ({
  hydrateResumableRun: mock((_deps: unknown, candidate: { id: string }) =>
    Promise.resolve({
      preCreatedRun: { ...candidate, status: 'running' },
      priorCompletedNodes: new Map(),
      priorFailedNodes: new Map(),
      resumeCause: 'retry_failed',
      priorUsage: { costUsd: 0 },
      priorNodeSessions: [],
    })
  ),
}));
// The rest stays real: a module the run loads late must still find every export.
mock.module('@archon/workflows/run-source', () => ({
  ...realRunSource,
  withCapturedSource: mock((body: Parameters<typeof withObservableCapturedSource>[1]) =>
    withObservableCapturedSource(capturedSourceRecorders.getStore() ?? [], body)
  ),
  resolveContinuationWorkflow: mockResolveContinuationWorkflow,
  // Stub capture so routing tests do not freeze real source trees.
  prepareWorkflowSource: mock((_deps: unknown, opts?: { definitions?: unknown }) =>
    Promise.resolve({
      ...(opts?.definitions !== undefined ? { definitions: opts.definitions } : {}),
      runId: 'test-run-id',
      origin: '/test/path',
      manifest: {
        version: 1,
        engine_version: 'test',
        origin: '/test/path',
        captured_at: '2026-08-21T00:00:00.000Z',
        digest: 'test-digest',
        file_count: 0,
        byte_count: 0,
        scopes: [],
        source_config: {
          load_default_workflows: true,
          load_default_commands: true,
        },
      },
      anchor: CAPTURED_SOURCE_ROOTS.anchor,
      roots: CAPTURED_SOURCE_ROOTS,
    })
  ),
  disposeWorkflowSource: mock(() => Promise.resolve()),
  finalizeWorkflowSource: mock((_deps: unknown, prepared: unknown) => Promise.resolve(prepared)),
  preparedWorkflowSourceRecord: (
    prepared: import('@archon/workflows/run-source').PreparedWorkflowSource
  ) => ({
    version: 1,
    root: prepared.anchor.root,
    origin: prepared.origin,
    captured_at: prepared.manifest.captured_at,
    digest: prepared.manifest.digest,
    source_config: prepared.anchor.config,
    file_count: prepared.manifest.file_count,
    byte_count: prepared.manifest.byte_count,
  }),
}));
mock.module('@archon/workflows/run-paths', () => ({
  // The container dispatch resolves the run's artifacts directory to bind it into the
  // container and creates it on the host first, so hand it a real, reclaimed temp path.
  resolveProjectPaths: mock(() =>
    Promise.resolve({
      artifactsDir: join(mockArtifactsRoot, 'artifacts', 'runs', 'test-run-id'),
      workflowSourceDir: join(mockArtifactsRoot, 'workflow-source', 'runs', 'test-run-id'),
      logDir: join(mockArtifactsRoot, 'logs'),
      artifactsRoot: join(mockArtifactsRoot, 'artifacts'),
      stateDir: join(mockArtifactsRoot, 'state'),
      outputRoot: mockArtifactsRoot,
      identityFaulted: false,
    })
  ),
}));
const realDryRun = { ...(await import('@archon/workflows/dry-run')) };
mock.module('@archon/workflows/dry-run', () => ({
  ...realDryRun,
  loadDryRunStubs: mock(() => Promise.resolve({ node: 'stubbed output' })),
  writeDryRunStubScaffold: mock(() => Promise.resolve({ first: 'TODO', second: 'TODO' })),
  dryRunWorkflow: mock(() =>
    Promise.resolve({
      workflow: 'plan',
      outcome: 'completed',
      authoredOutcome: null,
      trace: [
        {
          nodeId: 'node',
          nodeType: 'command',
          state: 'stubbed',
          resolvedText: 'command:test-command',
          output: 'stubbed output',
        },
      ],
      missingStubs: [],
      toleratedMissingStubs: [],
      unusedStubs: [],
      summary: 'stubbed output',
    })
  ),
  formatDryRunTrace: mock(() => 'DRY RUN TRACE'),
}));

mock.module('@archon/workflows/event-emitter', () => ({
  getWorkflowEventEmitter: mock(() => ({ emit: mock(() => undefined) })),
}));

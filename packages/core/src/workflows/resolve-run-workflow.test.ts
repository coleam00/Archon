// @archon-test-isolated
import { createWorkflowDeps } from './store-adapter';
import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  WorkflowSourceUnavailableError,
  captureWorkflowSource,
} from '../../../workflows/src/workflow-source';
import type { WorkflowDeps } from '@archon/workflows/deps';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { resolveRunWorkflow } from './resolve-run-workflow';

const trackTempRoot = trackTempRoots();

// Live discovery loads config; a stub keeps these tests off this machine's ~/.archon.
function workflowDeps(): WorkflowDeps {
  return {
    ...createWorkflowDeps(),
    loadConfig: async () => ({
      assistant: 'claude',
      assistants: { claude: {}, codex: {} },
      commands: {},
    }),
  };
}

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    origin: { conversationId: 'conversation-1' },
    id: 'run-1',
    workflow_name: 'continued',
    conversation_id: 'conversation-1',
    parent_conversation_id: null,
    codebase_id: null,
    status: 'paused',
    outcome: null,
    completed_outcome: null,
    user_message: 'continue',
    metadata: {},
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
    ...overrides,
  };
}

async function writeWorkflow(root: string, description: string): Promise<void> {
  await mkdir(join(root, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(root, '.archon', 'workflows', 'continued.yaml'),
    `name: continued\ndescription: ${description}\nnodes:\n  - id: work\n    prompt: Do the work\n`
  );
}

function capturedMetadata(capture: Awaited<ReturnType<typeof captureWorkflowSource>>) {
  return {
    workflow_source: {
      version: 1 as const,
      root: capture.anchor.root,
      origin: capture.origin,
      captured_at: capture.manifest.captured_at,
      digest: capture.manifest.digest,
      source_config: capture.manifest.source_config,
      file_count: capture.manifest.file_count,
      byte_count: capture.manifest.byte_count,
    },
  };
}

describe('resolveRunWorkflow', () => {
  test('uses a run capture when the live same-name workflow conflicts', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-resolve-run-')));
    const source = join(root, 'source');
    await writeWorkflow(source, 'Captured graph');
    const capture = await captureWorkflowSource({
      sourceRoot: source,
      captureRoot: join(root, 'capture'),
    });
    await writeWorkflow(source, 'Conflicting live graph');

    const result = await resolveRunWorkflow(
      workflowDeps(),
      makeRun({
        metadata: capturedMetadata(capture),
      }),
      source,
      {}
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.workflow.description).toBe('Captured graph');
  });

  test('refuses a missing capture without falling back to a live same-name workflow', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-run-source-')));
    const source = join(root, 'source');
    await writeWorkflow(source, 'Live graph must not substitute');
    const capture = await captureWorkflowSource({
      sourceRoot: source,
      captureRoot: join(root, 'capture'),
    });
    await rm(capture.anchor.root, { recursive: true });

    const result = await resolveRunWorkflow(
      workflowDeps(),
      makeRun({ metadata: capturedMetadata(capture) }),
      source,
      {}
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('recorded workflow source is unavailable');
      expect(result.sourceError).toBeInstanceOf(WorkflowSourceUnavailableError);
      expect(result.sourceError?.path).toBe(join(capture.anchor.root, 'manifest.json'));
      expect(result.resumeHint).toBe('Start a fresh run to execute the current workflow.');
    }
  });

  test('uses live discovery only for a run without a capture', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-resolve-legacy-run-')));
    await writeWorkflow(root, 'Legacy live graph');

    const result = await resolveRunWorkflow(workflowDeps(), makeRun(), root, {});

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.workflow.description).toBe('Legacy live graph');
  });

  test('continues a run whose command file is empty, captured or not', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-resolve-empty-command-')));
    const source = join(root, 'source');
    await mkdir(join(source, '.archon', 'workflows'), { recursive: true });
    await mkdir(join(source, '.archon', 'commands'), { recursive: true });
    await writeFile(
      join(source, '.archon', 'workflows', 'continued.yaml'),
      'name: continued\ndescription: d\nnodes:\n  - id: plan\n    command: plan\n'
    );
    await writeFile(join(source, '.archon', 'commands', 'plan.md'), '');
    const capture = await captureWorkflowSource({
      sourceRoot: source,
      captureRoot: join(root, 'capture'),
    });

    for (const run of [makeRun({ metadata: capturedMetadata(capture) }), makeRun()]) {
      const result = await resolveRunWorkflow(workflowDeps(), run, source, {});
      expect(result.ok).toBe(true);
    }
  });

  test('refuses a non-exact legacy workflow with a suggestion', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-exact-legacy-run-')));
    await writeWorkflow(root, 'Exact name only');
    const result = await resolveRunWorkflow(
      workflowDeps(),
      makeRun({ workflow_name: 'CONTINUED' }),
      root,
      {}
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('Workflow `CONTINUED` for run run-1 was not found');
      expect(result.message).toContain('Did you mean:\n  - continued');
    }
  });

  test('reports a malformed legacy workflow instead of treating it as absent', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-malformed-legacy-run-')));
    await mkdir(join(root, '.archon', 'workflows'), { recursive: true });
    await writeFile(join(root, '.archon', 'workflows', 'continued.yaml'), 'name: [invalid');

    const result = await resolveRunWorkflow(workflowDeps(), makeRun(), root, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('Workflow `continued` failed to load:');
      expect(result.message).toContain('Fix the YAML file and try again.');
    }
  });

  // chmod cannot make a file unreadable on Windows.
  test.skipIf(process.platform === 'win32')(
    'a workflow file discovery cannot read is a fault, not a YAML problem',
    async () => {
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-unreadable-legacy-run-')));
      await writeWorkflow(root, 'Legacy live graph');
      const file = join(root, '.archon', 'workflows', 'continued.yaml');
      await chmod(file, 0o000);
      try {
        await expect(resolveRunWorkflow(workflowDeps(), makeRun(), root, {})).rejects.toThrow(
          'could not finish reading its workflows'
        );
      } finally {
        await chmod(file, 0o644);
      }
    }
  );

  test('lets a config load failure propagate as a fault', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-config-error-run-')));
    await writeWorkflow(root, 'Legacy live graph');
    const configError = new Error(
      `Invalid model binding config in '${join(root, '.archon', 'config.yaml')}': tiers.medium.thinking`
    );

    await expect(
      resolveRunWorkflow(
        {
          ...workflowDeps(),
          loadConfig: async () => {
            throw configError;
          },
        },
        makeRun(),
        root,
        {}
      )
    ).rejects.toBe(configError);
  });

  test('reports a missing legacy workflow', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-legacy-run-')));

    const result = await resolveRunWorkflow(workflowDeps(), makeRun(), root, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toStartWith('Workflow `continued` for run run-1 was not found.');
      expect(result.message).toContain('Did you mean:');
      expect(result.message).toEndWith('Use archon workflow list to check available workflows.');
    }
  });

  test('spells the list command for the surface', async () => {
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-missing-legacy-run-')));

    const result = await resolveRunWorkflow(workflowDeps(), makeRun(), root, {
      formatWorkflowCommand: command => `/archon-workflow ${command}`,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('Use /archon-workflow list');
  });
});

test('a run whose files retention retired gets a message naming retention, not the live workflow', async () => {
  const cwd = trackTempRoot(await mkdtemp(join(tmpdir(), 'resolve-retired-')));
  // A live definition the run would otherwise resolve to, since it recorded no source.
  await writeWorkflow(cwd, 'live');
  const result = await resolveRunWorkflow(
    workflowDeps(),
    makeRun({ status: 'failed', files_retired_at: new Date(0) }),
    cwd,
    { formatWorkflowCommand: command => `archon workflow ${command}` }
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.message).toMatch(/run-file retention/i);
  expect(result.sourceError).toBeUndefined();
});

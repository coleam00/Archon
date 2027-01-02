import { describe, expect, mock, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowCommandRoute } from './workflow';
import { runResumeOwner, runWorkflowDryRun, runWorkflowTry } from './workflow-run';
import { WrongUse } from '../utils/wrong-use';

const track = trackTempRoots();

/** A `workflow <subcommand>` route invoked from `/launch`, whose gate moved it to `/repo`. */
function route(positionals: string[], values: Record<string, unknown>) {
  const commands = {
    cliContinueResumedRun: mock(async () => undefined),
    workflowTryCommand: mock(async () => 0),
    workflowDryRunCommand: mock(async () => 0),
  };
  const context = {
    positionals: ['workflow', ...positionals],
    values,
    command: 'workflow',
    subcommand: positionals[0],
    cwd: '/launch',
    effectiveCwd: '/repo',
    json: undefined,
    inheritedEnv: {},
    forgeTrustedEnv: { TRUSTED: '1' },
    commands,
  } as unknown as WorkflowCommandRoute;
  return { context, commands };
}

test('the resume owner continues the run its flag names', async () => {
  const { context, commands } = route(['run'], { 'internal-resume-run': 'run-1' });
  expect(await runResumeOwner(context)).toBe(0);
  expect(commands.cliContinueResumedRun).toHaveBeenCalledWith('run-1', { TRUSTED: '1' }, undefined);
});

describe('workflow try', () => {
  test('reads the cwd as the source unless --source names one', async () => {
    const { context, commands } = route(['try'], { workflow: 'probe' });
    expect(await runWorkflowTry(context)).toBe(0);
    expect(commands.workflowTryCommand).toHaveBeenCalledWith({ workflow: 'probe' }, undefined, {
      forgeTrustedEnv: { TRUSTED: '1' },
      cwd: '/launch',
      source: '.',
    });
  });
});

describe('workflow dry-run', () => {
  test('traces in the checkout, with --config and --input-file paths read from --cwd', async () => {
    const launch = track(await mkdtemp(join(tmpdir(), 'archon-dry-run-route-')));
    await writeFile(join(launch, 'notes.md'), 'the notes\n');
    const { context, commands } = route(['dry-run', 'probe'], {
      message: 'hello',
      config: 'config.yaml',
      'input-file': ['notes=notes.md'],
      input: ['diff=D1'],
    });
    expect(await runWorkflowDryRun({ ...context, cwd: launch })).toBe(0);
    expect(commands.workflowDryRunCommand).toHaveBeenCalledWith(
      '/repo',
      'probe',
      'hello',
      expect.objectContaining({
        configPath: join(launch, 'config.yaml'),
        inputs: { diff: 'D1', notes: 'the notes\n' },
      })
    );
  });

  test("exits with the dry run's own code, so a failed trace exits 1", async () => {
    const { context, commands } = route(['dry-run', 'probe'], {});
    commands.workflowDryRunCommand.mockResolvedValueOnce(1);
    expect(await runWorkflowDryRun(context)).toBe(1);
  });

  test('refuses a call without a workflow as a wrong use', async () => {
    const { context, commands } = route(['dry-run'], {});
    await expect(runWorkflowDryRun(context)).rejects.toBeInstanceOf(WrongUse);
    expect(commands.workflowDryRunCommand).not.toHaveBeenCalled();
  });
});

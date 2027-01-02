import { describe, it, expect, spyOn, mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import { parseArgs } from 'node:util';
import { PassThrough } from 'node:stream';
// Registers the module mocks `cliContinueRun` reaches: the executor it must never call.
import '../test-support/workflow-command-harness';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { detachedResumeReceipt } from '../utils/detached-resume-receipt';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { RUN_JOB_ESCAPE_BUN_CONFIG_ARG } from '@archon/paths/run-job-broker';
import { cliArgOptions } from '../args';
import { buildDetachedRunCmd, cliContinueRun, readRerunArg } from './workflow-detach';

describe('cliContinueRun', () => {
  // working_path is deliberately a distro-style path: the child must spawn in the command's
  // cwd (it resolves the run by id), because a container run's working_path is unreachable
  // on the host and would ENOENT the spawn.
  const failedRun = {
    id: 'run-123',
    status: 'failed',
    workflow_name: 'assist',
    working_path: '/distro/only/path',
  } as unknown as WorkflowRun;

  it('names the child by run id, never by its own argv, and answers with its receipt', async () => {
    const { executeWorkflow } = await import('@archon/workflows/executor');
    const execBefore = (executeWorkflow as ReturnType<typeof mock>).mock.calls.length;
    const child = new childProcess.ChildProcess();
    const receipt = new PassThrough();
    Object.defineProperty(child, 'stdio', { value: [null, null, null, receipt] });
    Object.defineProperty(child, 'pid', { value: 12345 });
    spyOn(child, 'unref').mockImplementation(() => child);
    const spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(child);
    const savedArgv = process.argv;
    // An item target: the child must not select again.
    process.argv = ['bun', '/abs/cli.ts', 'workflow', 'resume', '--project', 'p', '--item', 'k'];
    const refusal = {
      code: 'item_held',
      message: 'Run r-9 holds the item.',
      final: false,
      holderRunId: 'r-9',
    } as const;
    try {
      const continued = cliContinueRun('/launch/cwd')(failedRun, { kind: 'operator' });
      for (let attempt = 0; attempt < 200 && spawnSpy.mock.calls.length === 0; attempt++) {
        await Promise.resolve();
      }
      receipt.write(detachedResumeReceipt({ ok: false, refusal }));
      expect(await continued).toEqual({ ok: false, refusal });
      const [, args, options] = spawnSpy.mock.calls[0] as [string, string[], { cwd: string }];
      expect(args).toEqual([
        ...archonCliInvocation().slice(1),
        'workflow',
        'run',
        '--cwd',
        '/launch/cwd',
        '--internal-resume-run',
        'run-123',
      ]);
      expect(options.cwd).toBe('/launch/cwd');
    } finally {
      process.argv = savedArgv;
      spawnSpy.mockRestore();
      receipt.destroy();
    }
    expect((executeWorkflow as ReturnType<typeof mock>).mock.calls.length).toBe(execBefore);
  });

  it('fails fast with the executable when the child fails to spawn', async () => {
    // Bun's failed spawn: no pid and no receipt pipe; the ENOENT arrives later as an event.
    const child = new childProcess.ChildProcess();
    Object.defineProperty(child, 'stdio', { value: [null, null, null, null] });
    const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation((() => {
      setTimeout(() => child.emit('error', new Error('ENOENT: no such file')), 0);
      return child;
    }) as unknown as typeof childProcess.spawn);
    try {
      await expect(cliContinueRun('/launch/cwd')(failedRun, { kind: 'operator' })).rejects.toThrow(
        /Failed to start detached workflow child \(executable: .*ENOENT/
      );
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

describe('buildDetachedRunCmd', () => {
  const source: [string, ...string[]] = ['/bun', '--no-env-file', '/cli.ts'];
  const resume = ['workflow', 'run', '--cwd', '/project', '--internal-resume-run', 'run-1'];

  it('hands the request to do steps again to the child unchanged', () => {
    const rerun: RerunRequest = {
      steps: ['checks', 'lint'],
      reason: 'CI was "flaky"\n--run other',
      requested: {
        at: '2026-01-01T00:00:00.000Z',
        via: 'cli',
        by: { declared: 'ops' },
        byProof: 'declared',
        fromRun: null,
      },
    };
    const argv = buildDetachedRunCmd(source, [], '/project', 'run-1', rerun).slice(source.length);
    const { values } = parseArgs({ args: argv, options: cliArgOptions, allowPositionals: true });
    expect(readRerunArg(values['internal-resume-rerun'])).toEqual(rerun);
  });

  it("drops the caller's Bun flags before changing cwd", () => {
    const execArgv = ['--config=./config.toml', '--config=/caller/config.toml', '--inspect'];
    expect(buildDetachedRunCmd(source, execArgv, '/project', 'run-1')).toEqual([
      ...source,
      ...resume,
    ]);
  });

  it("keeps the escape broker's Bun config", () => {
    const execArgv = [RUN_JOB_ESCAPE_BUN_CONFIG_ARG, '--no-env-file'];
    expect(buildDetachedRunCmd(source, execArgv, '/project', 'run-1')).toEqual([
      '/bun',
      RUN_JOB_ESCAPE_BUN_CONFIG_ARG,
      '--no-env-file',
      '/cli.ts',
      ...resume,
    ]);
  });

  it('gives a compiled binary no Bun flag', () => {
    expect(buildDetachedRunCmd(['/archon'], [], '/project', 'run-1')).toEqual([
      '/archon',
      ...resume,
    ]);
  });
});

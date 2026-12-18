import { describe, it, expect, spyOn, mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import { PassThrough } from 'node:stream';
// Registers the module mocks `cliContinueRun` reaches: the executor it must never call.
import '../test-support/workflow-command-harness';
import { detachedResumeReceipt } from '../utils/detached-resume-receipt';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { buildDetachedRunCmd, cliContinueRun } from './workflow-detach';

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
        '/abs/cli.ts',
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
    const spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(child);
    try {
      await expect(cliContinueRun('/launch/cwd')(failedRun, { kind: 'operator' })).rejects.toThrow(
        /Failed to start detached workflow child \(executable: /
      );
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

describe('buildDetachedRunCmd', () => {
  // The owner `cliContinueRun` spawns: `workflow run` and the flags it appends.
  const resumeOwner = (entry: string) => ['bun', entry, 'workflow', 'run'];

  it('drops caller Bun configs before changing cwd', () => {
    for (const config of ['--config=./config.toml', '--config=/caller/config.toml']) {
      const cmd = buildDetachedRunCmd(
        false,
        '/bun',
        resumeOwner('/cli.ts'),
        '/project',
        [],
        [config]
      );
      expect(cmd.slice(0, 2)).toEqual(['/bun', '/cli.ts']);
      expect(cmd).not.toContain(config);
    }
  });

  it("preserves the broker's Bun config", () => {
    const config = `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`;
    const runtimeArgs = [config, '--inspect'];
    const source = buildDetachedRunCmd(
      false,
      '/bun',
      resumeOwner('/cli.ts'),
      '/repo',
      [],
      runtimeArgs
    );
    expect(source.slice(0, 3)).toEqual(['/bun', config, '/cli.ts']);
    expect(source).not.toContain('--inspect');
    const binary = buildDetachedRunCmd(
      true,
      '/archon',
      resumeOwner('/cli.ts'),
      '/repo',
      [],
      runtimeArgs
    );
    expect(binary.slice(0, 3)).toEqual(['/archon', 'workflow', 'run']);
    expect(binary).not.toContain(config);
  });

  it('dev mode: keeps [execPath, entryScript], then argv from 2, --cwd and the extra flags', () => {
    expect(
      buildDetachedRunCmd(false, '/path/to/bun', resumeOwner('/abs/cli.ts'), '/abs/cwd', [
        '--internal-resume-run',
        'run-1',
      ])
    ).toEqual([
      '/path/to/bun',
      '/abs/cli.ts',
      'workflow',
      'run',
      '--cwd',
      '/abs/cwd',
      '--internal-resume-run',
      'run-1',
    ]);
  });

  // A Bun single-file executable's argv is NOT [binary, ...userArgs]. Bun
  // injects a virtual entry path at argv[1] and reports argv[0] as 'bun':
  //   ['bun', '/$bunfs/root/archon', 'workflow', 'run', ...]
  // Verified against a real `bun build --compile` artifact. The previous
  // fixture modelled a compiled argv with no argv[1] at all, which is why
  // #2248 (detached child dies with `Unknown command: B:/~BUN/root/...`)
  // shipped green.
  it('binary mode: uses [execPath] only (no duplicated entry arg), drops the Bun SFE virtual argv[1]', () => {
    const cmd = buildDetachedRunCmd(
      true,
      '/usr/local/bin/archon',
      resumeOwner('/$bunfs/root/archon'),
      '/abs/cwd',
      ['--internal-resume-run', 'run-1']
    );

    // The virtual entry path must never reach the child: cli.ts parses
    // process.argv.slice(2), so a leaked argv[1] becomes the child's command.
    expect(cmd).toEqual([
      '/usr/local/bin/archon',
      'workflow',
      'run',
      '--cwd',
      '/abs/cwd',
      '--internal-resume-run',
      'run-1',
    ]);
  });

  it('binary mode: drops the Windows Bun SFE virtual argv[1] (#2248 repro)', () => {
    const cmd = buildDetachedRunCmd(
      true,
      'C:\\Users\\dev\\archon.exe',
      resumeOwner('B:/~BUN/root/archon-windows-x64.exe'),
      'C:\\checkout',
      []
    );

    expect(cmd[0]).toBe('C:\\Users\\dev\\archon.exe');
    // The exact token that appeared as `Unknown command: ...` in the report.
    expect(cmd).not.toContain('B:/~BUN/root/archon-windows-x64.exe');
    expect(cmd.slice(1, 3)).toEqual(['workflow', 'run']);
  });
});

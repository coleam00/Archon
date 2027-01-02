import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkChatConfig, checkForgeConfig } from '@archon/core/doctor/config';
import { hostForgeAccess } from '@archon/core/services/project-forge-access';
import type { CheckResult } from '@archon/core/doctor/report';
import type { DoctorChecks } from '@archon/core/doctor/run';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { captureCommand, captureStreams } from '../test-support/command';
import { doctorCommand, type DoctorDocument } from './doctor';
import { listPlugins } from './plugin-installed';

const pass = (label: string) => (): CheckResult => ({ label, status: 'pass', message: 'ok' });
const problem = (label: string, status: 'warn' | 'fail' | 'skip') => (): CheckResult => ({
  label,
  status,
  message: `${label} says ${status}`,
});
const throwing = (): never => {
  throw new Error('blew up');
};
const rejecting = async (): Promise<never> => throwing();

describe('doctorCommand', () => {
  let log: ReturnType<typeof spyOn<Console, 'log'>>;
  const level = getLogLevel();

  beforeEach(() => {
    // As the CLI sets it for --json, so a log line cannot reach stdout here either.
    setLogLevel('silent');
    log = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    setLogLevel(level);
  });

  /** The exit code and the text report. */
  async function text(checks: DoctorChecks): Promise<{ exit: number; printed: string }> {
    log.mockClear();
    const exit = await doctorCommand({ checks });
    return { exit, printed: log.mock.calls.map(([line]) => `${String(line)}\n`).join('') };
  }

  /** The exit code and the document, which must be all of stdout. */
  async function json(checks: DoctorChecks): Promise<{ exit: number; report: DoctorDocument }> {
    log.mockClear();
    const { value: exit, stdout } = await captureStreams(() =>
      doctorCommand({ json: true, checks })
    );
    expect(log).not.toHaveBeenCalled();
    return { exit, report: JSON.parse(stdout) as DoctorDocument };
  }

  it('prints every result of every check, then how many failed', async () => {
    expect(
      await text({
        a: pass('A'),
        b: () => [problem('B', 'warn')(), problem('C', 'skip')()],
        d: rejecting,
        e: throwing,
        f: problem('F', 'fail'),
      })
    ).toEqual({
      exit: 1,
      printed: [
        'archon doctor — verifying your setup\n',
        '✓ A: ok',
        '! B: B says warn',
        '○ C: C says skip',
        '✗ unknown: check threw: blew up',
        '✗ unknown: check threw: blew up',
        '✗ F: F says fail',
        '',
        '3 check(s) failed. Run `archon setup` to reconfigure.',
        '',
      ].join('\n'),
    });
  });

  it('with --json, prints each result with its check and state', async () => {
    expect(await json({ a: pass('A'), b: pass('B') })).toEqual({
      exit: 0,
      report: {
        ok: true,
        version: expect.any(String),
        directory: process.cwd(),
        checks: [
          { check: 'a', label: 'A', status: 'pass', message: 'ok' },
          { check: 'b', label: 'B', status: 'pass', message: 'ok' },
        ],
      },
    });
    const { exit, report } = await json({
      several: () => [problem('A', 'fail')(), problem('B', 'fail')()],
      c: pass('C'),
    });
    expect(exit).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.checks).toEqual([
      { check: 'several', label: 'A', status: 'fail', message: 'A says fail' },
      { check: 'several', label: 'B', status: 'fail', message: 'B says fail' },
      { check: 'c', label: 'C', status: 'pass', message: 'ok' },
    ]);
  });

  it('with --json, a check that throws is a failed check under its own id', async () => {
    const { exit, report } = await json({ a: rejecting, b: throwing, c: pass('C') });
    expect(exit).toBe(1);
    expect(report.ok).toBe(false);
    const threw = { label: 'unknown', status: 'fail', message: 'check threw: blew up' } as const;
    expect(report.checks).toEqual([
      { check: 'a', ...threw },
      { check: 'b', ...threw },
      { check: 'c', label: 'C', status: 'pass', message: 'ok' },
    ]);
  });

  it('a warning or a skip does not change the exit code', async () => {
    const checks = { a: pass('A'), b: problem('B', 'warn'), c: problem('C', 'skip') };
    const { exit, printed } = await text(checks);
    expect(exit).toBe(0);
    expect(printed).toEndWith('\nNo check failed; 1 warning(s) above.\n');
    expect(await json(checks)).toMatchObject({ exit: 0, report: { ok: true } });
    expect((await text({ a: pass('A') })).printed).toEndWith('\nAll checks passed.\n');
  });
});

describe('plugins the config runs, in doctor and plugin list', () => {
  const roots = trackTempRoots();

  it('are named with their command, and their arguments are never printed', async () => {
    const home = roots(mkdtempSync(join(tmpdir(), 'doctor-configured-plugins-')));
    const marker = 'marker-6956-s3cret';
    const command = process.execPath;
    const args = [`--token=${marker}`];
    writeFileSync(
      join(home, 'config.yaml'),
      JSON.stringify({
        forge: {
          plugins: [{ plugin: 'gitea', command, args }],
          hosts: { [`me:${marker}@b.example`]: { plugin: 'other', command, args } },
        },
        chat: {
          plugins: [
            { plugin: 'matrix', command, args },
            { plugin: 'bad', command: 'x' },
          ],
        },
      })
    );
    const env = { ARCHON_HOME: home };
    const results = [
      await captureCommand(env, () =>
        doctorCommand({
          checks: {
            forge: () => checkForgeConfig(env, hostForgeAccess(env).discover),
            chat: () => checkChatConfig(env),
          },
        })
      ),
      await captureCommand(env, () =>
        listPlugins({
          configPath: join(home, 'config.yaml'),
          pluginsDir: join(home, 'plugins'),
          archonVersion: '0.0.0',
          projectDir: home,
        })
      ),
    ];
    for (const { stdout, output } of results) {
      for (const identity of ['gitea', 'other', 'matrix', 'chat.plugins.1', command])
        expect(stdout).toContain(identity);
      expect(output).not.toContain(marker);
    }
  });
});

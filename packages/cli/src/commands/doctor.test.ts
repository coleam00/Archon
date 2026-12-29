import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { errorWithFixes } from '@archon/paths/error-fixes';
import { captureStreams } from '../test-support/command';
import type { CheckResult } from './doctor-check';
import { doctorCommand, type DoctorChecks, type DoctorReport } from './doctor';

const pass = (label: string) => (): CheckResult => ({ label, status: 'pass', message: 'ok' });
const problem =
  (label: string, status: 'warn' | 'fail' | 'skip', ...fixes: string[]) =>
  (): CheckResult => ({
    label,
    status,
    message: `${label} says ${status}`,
    fixes,
  });
const throwing = (): never => {
  throw errorWithFixes('blew up', ['calm it']);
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
  async function json(checks: DoctorChecks): Promise<{ exit: number; report: DoctorReport }> {
    log.mockClear();
    const { value: exit, stdout } = await captureStreams(() =>
      doctorCommand({ json: true, checks })
    );
    expect(log).not.toHaveBeenCalled();
    return { exit, report: JSON.parse(stdout) as DoctorReport };
  }

  it('prints every result of every check, then how many failed', async () => {
    expect(
      await text({
        a: pass('A'),
        b: () => [problem('B', 'warn', 'fix b')(), problem('C', 'skip')()],
        d: rejecting,
        e: throwing,
        f: problem('F', 'fail', 'fix f'),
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

  it('with --json, prints each result with its check, state and fixes', async () => {
    expect(await json({ a: pass('A'), b: pass('B') })).toEqual({
      exit: 0,
      report: {
        ok: true,
        directory: process.cwd(),
        checks: [
          { check: 'a', label: 'A', status: 'pass', message: 'ok', fixes: [] },
          { check: 'b', label: 'B', status: 'pass', message: 'ok', fixes: [] },
        ],
      },
    });
    const { exit, report } = await json({
      several: () => [problem('A', 'fail', 'one', 'two')(), problem('B', 'fail')()],
      c: pass('C'),
    });
    expect(exit).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.checks).toMatchObject([
      {
        check: 'several',
        label: 'A',
        status: 'fail',
        message: 'A says fail',
        fixes: ['one', 'two'],
      },
      { check: 'several', label: 'B', status: 'fail', fixes: [] },
      { check: 'c', label: 'C', status: 'pass', fixes: [] },
    ]);
  });

  it('with --json, a check that throws is a failed check under its own id', async () => {
    const { exit, report } = await json({ a: rejecting, b: throwing, c: pass('C') });
    expect(exit).toBe(1);
    expect(report.ok).toBe(false);
    const threw = {
      label: 'unknown',
      status: 'fail',
      message: 'check threw: blew up',
      fixes: ['calm it'],
    };
    expect(report.checks).toMatchObject([
      { check: 'a', ...threw },
      { check: 'b', ...threw },
      { check: 'c', status: 'pass' },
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

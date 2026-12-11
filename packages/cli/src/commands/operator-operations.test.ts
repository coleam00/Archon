/**
 * A new operation gets its CLI command from its table entry alone: the `echo` fixture has no
 * code in the CLI, and is selected, read from flags or `--data-file`, run, and printed with
 * the operator envelope and exit codes.
 */
import { describe, expect, test } from 'bun:test';
import { trackTempRoots } from '@archon/paths/test-utils';
import { echoOperations } from '@archon/core/operations/operation.test-fixture';
import { operationArgvRefusal, operationOf } from '../routes/operator-operations';
import { captureCommand } from '../test-support/command';
import { cliSurface } from '../test-support/operation-surface';
import { runOperationCommand } from './operator-operations';

const track = trackTempRoots();
const deps = { store: { getWorkflowRun: async () => null } };
const surface = cliSurface(echoOperations, deps, track);

describe('an operation the CLI has no code for', () => {
  test('its command words select it', () => {
    expect(operationOf(echoOperations, 'test', 'echo', {})).toBe('echo');
    expect(operationOf(echoOperations, 'test', 'other', {})).toBeUndefined();
  });

  test('a flag it does not read, or a positional, is refused', () => {
    const { cli } = echoOperations.echo;
    expect(operationArgvRefusal(cli, ['test', 'echo'], { value: 'x' })).toBeUndefined();
    expect(operationArgvRefusal(cli, ['test', 'echo'], { value: 'x', ref: 'r' })).toContain(
      '--ref does not apply'
    );
    expect(operationArgvRefusal(cli, ['test', 'echo', 'x'], {})).toContain("'x' does not apply");
  });

  test('its result, typed refusal and input refusal come through --data-file', async () => {
    expect(await surface.call('echo', { value: 'x' })).toEqual({
      ok: true,
      result: { value: 'x' },
    });
    expect(await surface.call('echo', { value: 'no' })).toEqual({
      ok: false,
      refusal: { code: 'echo_refused', message: "The echo refuses 'no'." },
    });
    expect(await surface.call('echo', {})).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });

  test('its input flags fill its input, and text mode prints the result', async () => {
    const { status, stdout } = await captureCommand({}, () =>
      runOperationCommand(echoOperations, deps, 'echo', { value: 'x' }, false)
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ value: 'x' });
  });

  test('no input at all is a usage error', async () => {
    const { status, stdout } = await captureCommand({}, () =>
      runOperationCommand(echoOperations, deps, 'echo', {}, true)
    );
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ ok: false, error: echoOperations.echo.cli.usage });
  });
});

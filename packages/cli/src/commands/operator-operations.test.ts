// @archon-test-isolated
/**
 * A new operation gets its CLI command from its table entry alone. The `echo` fixture has no
 * code in the CLI: handed to `runCli` as the table it serves, it is parsed with the flags its
 * entry declares, selected, gated, checked and run through the CLI's own dispatch, and printed
 * with the operator envelope and exit codes.
 */
import { expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { echoOperations } from '@archon/core/operations/operation.test-fixture';
import type { CliOperations } from '../routes/operator-operations';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { captureCli, captureCommand } from '../test-support/command';
import { runOperationCommand, type OperationCommandDeps } from './operator-operations';

const track = trackTempRoots();

/** The fixture table, served over the CLI's workflow host as the operator table is. */
const echoCli: CliOperations<typeof echoOperations> = {
  declarations: echoOperations,
  run: (route, name) =>
    runOperationCommand(
      echoOperations,
      { store: route.host.deps.store },
      name,
      route.values,
      route.json
    ),
};

async function echo(...args: string[]) {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-echo-cli-')));
  const run = await captureCli(
    ['test', 'echo', ...args, '--cwd', home],
    { ARCHON_HOME: home },
    {},
    echoCli
  );
  return { ...run, home };
}

test('its declared flag carries its input, and its result prints flat beside ok', async () => {
  const { status, stdout } = await echo('--value', 'x', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'x' });
  expect(status).toBe(0);
});

test('an integer flag carries a number, and text that is not one is refused by the schema', async () => {
  const { status, stdout } = await echo('--value', 'x', '--times', '3', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'xxx' });
  expect(status).toBe(0);
  for (const times of ['three', '', '1.5']) {
    const refused = await echo('--value', 'x', '--times', times, '--json');
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid', message: expect.stringContaining('times') },
    });
    expect(refused.status).toBe(2);
  }
});

test('the words after the command fill its declared positional keys, as their flags do', async () => {
  const { status, stdout } = await echo('x', '3', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'xxx' });
  expect(status).toBe(0);
  const mixed = await echo('x', '--times', '2', '--json');
  expect(JSON.parse(mixed.stdout)).toEqual({ ok: true, value: 'xx' });
  const both = await echo('x', '--value', 'y', '--json');
  expect(JSON.parse(both.stdout).error).toContain('not both');
  expect(both.status).toBe(1);
  const extra = await echo('x', '3', 'more', '--json');
  expect(JSON.parse(extra.stdout).error).toContain("'more' does not apply");
  expect(extra.status).toBe(1);
});

test('an operation whose every input is optional runs with no input', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-capacity-cli-')));
  const table = { capacityList: operatorOperations.capacityList };
  const deps: OperationCommandDeps<typeof table> = {
    store: { getWorkflowRun: async () => null },
    capacity: {
      store: { listResourceSlots: async () => [] },
      drainStarts: async () => ({ hostIds: [], failures: [] }),
      roleOf: async () => undefined,
    },
  };
  const { status, stdout } = await captureCommand({ ARCHON_HOME: home }, () =>
    runOperationCommand(table, deps, 'capacityList', {}, true)
  );
  expect(JSON.parse(stdout)).toEqual({ ok: true, resources: [] });
  expect(status).toBe(0);
});

test('--data-file carries its input as JSON', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-echo-cli-')));
  const file = join(home, 'input.json');
  await writeFile(file, JSON.stringify({ value: 'x' }));
  const { status, stdout } = await captureCli(
    ['test', 'echo', '--data-file', file, '--json', '--cwd', home],
    { ARCHON_HOME: home },
    {},
    echoCli
  );
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'x' });
  expect(status).toBe(0);
});

test('its typed refusal and an input its schema refuses exit 2 with the refusal', async () => {
  const refused = await echo('--value', 'no', '--json');
  expect(JSON.parse(refused.stdout)).toEqual({
    ok: false,
    refusal: { code: 'echo_refused', message: "The echo refuses 'no'." },
  });
  expect(refused.status).toBe(2);
  const invalid = await echo('--value', '', '--json');
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    ok: false,
    refusal: { code: 'input_invalid' },
  });
  expect(invalid.status).toBe(2);
});

test('a flag it does not read, or no input at all, is a usage error', async () => {
  const stray = await echo('--value', 'x', '--ref', 'r', '--json');
  expect(JSON.parse(stray.stdout).error).toContain('--ref does not apply');
  expect(stray.status).toBe(1);
  const none = await echo('--json');
  expect(JSON.parse(none.stdout)).toEqual({
    ok: false,
    error: echoOperations.echo.cli.usage,
  });
  expect(none.status).toBe(1);
});

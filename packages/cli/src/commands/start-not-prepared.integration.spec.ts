// @archon-test-isolated
/**
 * A start whose preparation a fault stops, through the CLI as it ships: the command that made it,
 * `trigger inspect` and `workflow attention` each say why, and a later drain starts it.
 */
import { queuedStarts } from '../test-support/in-process-executor';
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { captureCli } from '../test-support/command';
import { NO_BUNDLED_DEFAULTS } from '../test-support/trigger-store-fixture';

const track = trackTempRoots();

test('a start that could not be prepared is refused with its reason, listed, and started by a later drain', async () => {
  const root = track(await realpath(await mkdtemp(join(tmpdir(), 'archon-not-prepared-'))));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const triggers = join(home, 'triggers');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await mkdir(triggers, { recursive: true });
  await writeFile(join(project, '.archon/config.yaml'), NO_BUNDLED_DEFAULTS);
  await writeFile(
    join(project, '.archon/workflows/hello.yaml'),
    'name: hello\ndescription: d\nworktree:\n  enabled: false\nnodes:\n  - id: a\n    bash: echo hi\n'
  );
  const env = { ARCHON_HOME: home, ARCHON_TRIGGER_HOST: 'host', ARCHON_USER_ID: 'operator' };
  const cli = (...argv: string[]) => captureCli([...argv, '--cwd', project], env);
  /** The triggers directory cannot be listed while `call` runs: a file is in its place. */
  const withFault = async <T>(call: () => Promise<T>): Promise<T> => {
    await rename(triggers, `${triggers}-away`);
    await writeFile(triggers, '');
    try {
      return await call();
    } finally {
      await rm(triggers);
      await rename(`${triggers}-away`, triggers);
    }
  };
  const json = (output: { stdout: string }) =>
    JSON.parse(output.stdout) as Record<string, unknown> & { refusal: Record<string, unknown> };
  expect((await cli('project', 'add', '--path', project, '--folder')).status).toBe(0);
  const run = ['workflow', 'run', '--workflow', 'hello', '--project', 'project'];

  const asJson = await withFault(() => cli(...run, '--json'));
  expect(asJson.status).toBe(2);
  const { refusal } = json(asJson);
  const drain = 'archon trigger drain --host host';
  expect(refusal).toMatchObject({
    code: 'start_not_prepared',
    reason: expect.stringContaining('ENOTDIR'),
    retry: {
      by: 'nothing',
      command: drain,
      wakeWith: expect.arrayContaining([expect.stringContaining('archon ')]),
    },
  });
  const receiptId = String(refusal.receiptId);

  // Followed, it ends with the refusal instead of waiting for a drain nothing may run.
  const asText = await withFault(() => cli(...run));
  expect(asText.status).toBe(2);
  expect(asText.stderr).toContain('it did not begin. Do not start it again.');
  expect(asText.stderr).toContain(
    `Nothing that runs on this install tries it again. Try it now: ${drain}, or start a waker: archon `
  );
  expect(asText.stderr).toContain('ENOTDIR');

  const inspected = await cli('trigger', 'inspect', receiptId);
  expect(inspected.stdout).toContain('ENOTDIR');

  const attention = await cli('workflow', 'attention', '--all');
  expect(attention.stdout).toContain(`the start of hello (receipt ${receiptId}) did not begin`);
  expect(attention.stdout).toContain(drain);

  expect((await cli('trigger', 'drain', '--host', 'host')).status).toBe(0);
  // Both starts use the checkout in place, so the second waits its turn behind the first.
  expect(queuedStarts()).toHaveLength(1);
  expect((await cli('trigger', 'inspect', receiptId)).stdout).not.toContain('ENOTDIR');
  expect((await cli('workflow', 'attention', '--all')).stdout).not.toContain('did not begin');
}, 60_000);

// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { dryRunResultSchema } from '@archon/workflows/dry-run';
import { readArchonDb } from '../test-support/archon-db';
import { captureCli } from '../test-support/command';

const track = trackTempRoots();

const WRITES = [
  'item title-set --project p --item seeded --title changed',
  'item priority-set --project p --item seeded',
  'hold set --project p --reason probe',
  'hold set --install --reason probe',
  'item end --project p --item seeded --reason probe',
  'project add --path . --name from-test',
  'trigger add rules/by-hand.json',
];
const READS = ['hold list', 'trigger list'];

/** Runs each command, its answer on one line behind its exit status, and never fails itself. */
const CALLS = [...WRITES, ...READS]
  .map(
    command =>
      `      answer=$(archon ${command} --json) && code=0 || code=$?; echo "$code" $(echo "$answer" | tr '\\n' ' ')`
  )
  .join('\n');

const FILES = {
  'rules/by-hand.json': JSON.stringify({
    version: 1,
    sourceInstanceId: 'by-hand',
    binding: {
      bindingId: 'by-hand',
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'nobody',
      resource: 'next',
      overlap: 'queue',
      launch: {
        cwd: join(tmpdir(), 'no-such-project'),
        workflowName: 'next',
        inputs: {},
        isolation: { kind: 'in-place' },
      },
    },
  }),
  '.archon/workflows/writes/writes.yaml': `name: writes
description: Calls commands that change the install, and two that read it
nodes:
  - id: call
    bash: |
${CALLS}
`,
  '.archon/workflows/writes/fixtures/calls.stubs.yaml': `fixture:
  reached: [call]
exec-code: true
`,
};

test('code in a dry run or a fixture cannot change the install, and can read it', async () => {
  const root = await realpath(track(await mkdtemp(join(tmpdir(), 'dry-run-install-'))));
  const project = join(root, 'project');
  const home = join(root, 'home');
  await mkdir(home);
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), text);
  }
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: project });
  await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'start');

  // The nodes call this checkout's CLI, as they do when its own process entry starts them.
  const env: NodeJS.ProcessEnv = { ARCHON_HOME: home, WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' };
  publishArchonCliCommand(env);
  const json = async (...args: string[]): Promise<unknown> => {
    const run = await captureCli([...args, '--json', '--cwd', project], env);
    expect(run.status, run.output).toBe(0);
    return JSON.parse(run.stdout);
  };
  // No command lists the items with priority.
  const priorities = () =>
    readArchonDb(home, db => db.query('SELECT * FROM remote_agent_item_priorities').all());
  const install = async () => ({
    priorities: priorities(),
    projects: await json('project', 'list'),
    holds: await json('hold', 'list'),
    items: await json('item', 'list', '--project', 'p', '--state', 'resting'),
    triggers: await readdir(join(home, 'triggers')).catch(() => []),
  });

  await json('project', 'add', '--path', project, '--name', 'p');
  await json('item', 'title-set', '--project', 'p', '--item', 'seeded', '--title', 'Seeded');
  await json('hold', 'set', '--project', 'p', '--reason', 'seeded');
  const before = await install();
  expect(JSON.stringify(before.items)).toContain('Seeded');

  const dryRun = dryRunResultSchema.parse(
    await json('workflow', 'dry-run', 'writes', '--exec-code')
  );
  const answers = (dryRun.trace[0]?.output ?? '').trim().split('\n');
  expect(answers).toHaveLength(WRITES.length + READS.length);
  for (const [index, command] of WRITES.entries()) {
    const [name] = command.split(/ (?:--|rules)/);
    expect(answers[index]).toStartWith('2 ');
    expect(answers[index]).toContain('"code": "dry_run"');
    expect(answers[index]).toContain(`archon ${name} does not work in a dry run`);
    expect(answers[index]).not.toContain('WORKFLOW_ID');
  }
  for (const answer of answers.slice(WRITES.length)) expect(answer).toStartWith('0 ');
  expect(await install()).toEqual(before);

  expect(await json('workflow', 'test', 'writes')).toMatchObject({ passed: 1, failed: 0 });
  expect(await install()).toEqual(before);

  // A node of a real run changes the install, as before.
  Object.assign(env, {
    WORKFLOW_ID: 'real-run',
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: 'real-run', path: 'call' }),
  });
  await json('item', 'title-set', '--project', 'p', '--item', 'seeded', '--title', 'By a run');
  expect(JSON.stringify((await install()).items)).toContain('By a run');
}, 60_000);

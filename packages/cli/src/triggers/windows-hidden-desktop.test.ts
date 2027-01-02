// @archon-test-windows
import { afterEach, expect, it, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { SCHEDULE_LAUNCH_FLAG } from './schedule-launch-flag';
import { lastStartOf, scheduleStartRecordPath } from './schedule-start-record';
import { runScheduleLaunch } from './windows-hidden-desktop';

const CLI_ENTRY = join(import.meta.dir, '..', 'cli.ts');
const RUN_JOB_ESCAPE = join(import.meta.dir, '..', 'utils', 'run-job-escape.ts');
const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) await removeTempTree(root);
});

// The task's own second hop, as Task Scheduler runs it: the CLI with the launch flag starts
// the wrapper through the native launcher, waits for it, and exits with its exit code. Conhost
// drops that code, so the launcher also records it, and why it could not run a wrapper.
it.skipIf(process.platform !== 'win32')(
  'a schedule launch runs the wrapper to its end, and exits with and records its exit code',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'archon-schedule-launch-'));
    tempRoots.push(directory);
    const wrapper = join(directory, 'com.archon.trigger.launch.cmd');
    const ran = join(directory, 'ran.txt');
    await writeFile(wrapper, `@echo off\r\necho ran> "${ran}"\r\nexit /b 3\r\n`);

    const launch = () =>
      spawnSync(process.execPath, [CLI_ENTRY, SCHEDULE_LAUNCH_FLAG, wrapper], {
        cwd: directory,
        env: { ...process.env, ARCHON_HOME: directory, ARCHON_TELEMETRY_DISABLED: '1' },
        encoding: 'utf8',
        timeout: 60_000,
      });
    const run = { startedAt: new Date().toISOString(), running: false };
    const lastStart = () => lastStartOf(run, scheduleStartRecordPath(wrapper));

    expect(launch().status).toBe(3);
    expect((await readFile(ran, 'utf8')).trim()).toBe('ran');
    expect(lastStart()).toMatchObject({ state: 'exited', code: 3 });

    await unlink(wrapper);
    expect(launch().status).toBe(1);
    expect(lastStart()).toMatchObject({
      state: 'refused',
      reason: expect.stringContaining(wrapper),
    });
  }
);

test('a start that cannot be recorded leaves why it failed in the log', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'archon-schedule-launch-'));
  tempRoots.push(directory);
  const wrapper = join(directory, 'com.archon.trigger.launch.cmd');
  // A directory in the record's place: no record can be written, and the wrapper is missing.
  await mkdir(scheduleStartRecordPath(wrapper));
  expect(runScheduleLaunch(wrapper)).toBe(1);
  const log = await readFile(join(directory, 'com.archon.trigger.launch.log'), 'utf8');
  expect(log).toContain(wrapper);
});

// The run a tick starts outlives the wrapper. A detached Archon process must still start
// programs on the desktop after the launcher has exited (#6735: Git Bash and git exited 66 at
// startup once the desktop was gone). It is started as `trigger fire` starts one, because what
// Bun passes to a child is the part that broke.
it.skipIf(process.platform !== 'win32')(
  'a detached process the wrapper starts can start git after the launch ends',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'archon-schedule-launch-'));
    tempRoots.push(directory);
    const wrapper = join(directory, 'com.archon.trigger.outlive.cmd');
    const out = join(directory, 'git.txt');
    const survivor = join(directory, 'survivor.ts');
    await writeFile(
      survivor,
      `await Bun.sleep(2000);
const git = Bun.spawnSync(['git', '--version']);
await Bun.write(${JSON.stringify(out)}, \`exit \${git.exitCode}: \${git.stdout.toString()}\`);
`
    );
    const starter = join(directory, 'starter.ts');
    await writeFile(
      starter,
      `import { spawnDetachedCli } from ${JSON.stringify(RUN_JOB_ESCAPE)};
await spawnDetachedCli([process.execPath, ${JSON.stringify(survivor)}], ${JSON.stringify(directory)}, process.env, ${JSON.stringify(join(directory, 'survivor.log'))});
process.exit(0);
`
    );
    await writeFile(
      wrapper,
      `@echo off\r\n"${process.execPath}" "${starter}"\r\nexit /b %ERRORLEVEL%\r\n`
    );

    const result = spawnSync(process.execPath, [CLI_ENTRY, SCHEDULE_LAUNCH_FLAG, wrapper], {
      cwd: directory,
      env: { ...process.env, ARCHON_HOME: directory, ARCHON_TELEMETRY_DISABLED: '1' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(0);

    let text = '';
    for (let attempt = 0; attempt < 40 && text === ''; attempt++) {
      await Bun.sleep(250);
      text = await readFile(out, 'utf8').catch(() => '');
    }
    expect(text).toContain('git version');
  }
);

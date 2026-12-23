// @archon-test-isolated
/**
 * The two watchers the CLI runs, as processes: a `workflow wake --watch` started by hand, and
 * the one the installed wake job starts with its launch key. Each takes an event file added and
 * one broken while it runs, on its next pass, with the same process. The server's is proved in
 * packages/server/src/services/event-files-serving.integration.test.ts. Last, a watcher on an
 * install with no event source at all takes what `pack bindings --apply` registers.
 */
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { eventWatcherStanding, readEventWatchers } from '@archon/core/workflows/event-watchers';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  inspectInstalledSchedule,
  SCHEDULE_KEY_ENV,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { wakeJobId } from '@archon/core/workflows/wake-last-pass';
import { archonHomeIdentity } from '@archon/paths/home-identity';

const CLI_ENTRY = resolve(import.meta.dir, '..', 'cli.ts');
const FAKE_SCHEDULER = resolve(import.meta.dir, '..', 'test-support', 'fake-scheduler.preload.ts');
const children: Bun.Subprocess[] = [];
const roots: string[] = [];
// After both tests, not after each: they run at the same time, so a hook per test would stop
// the other's watcher and remove its home.
afterAll(async () => {
  for (const child of children) {
    child.kill('SIGKILL');
    await child.exited;
  }
  for (const root of roots) await removeTempTree(root);
});

/** Reads the label of each binding without asking the forge, and refuses one with none. */
const PLUGIN = `export default ({ bindings }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async () => ({ acceptances: [], labelAcceptances: [], labelFailures: [], unserved: [], failed: [] }),
  bindings: bindings.map(({ binding: { bindingId, label } }) =>
    label === undefined
      ? { bindingId, refused: [{ path: 'binding.label', message: 'is missing' }] }
      : { bindingId, event: 'label', workflow: 'w', cwd: '/p', delivered: false,
          reads: [{ kind: 'label', repo: { host: 'forge.test', path: 'acme/app' }, label }] }
  ),
});\n`;

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

test.concurrent.each(['watch', 'job'] as const)(
  'a %s takes an added binding and keeps the last good version of a broken one, without a restart',
  async kind => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `archon-event-${kind}-`)));
    roots.push(root);
    const [home, user, scheduler] = ['home', 'user', 'scheduler'].map(name => join(root, name)) as [
      string,
      string,
      string,
    ];
    for (const directory of [home, user, scheduler]) mkdirSync(directory);
    const module = join(root, 'plugin.ts');
    writeFileSync(module, PLUGIN);
    const add = (...ids: string[]) =>
      writeEventFiles(
        [
          {
            sourceInstanceId: 'forge',
            module,
            config: {},
            observe: { everySeconds: 600 },
            bindings: ids.map(id => ({ binding: { bindingId: id, label: id } })),
          },
        ],
        join(home, 'events')
      );
    const files = await add('first', 'broken');
    const env = {
      ...process.env,
      ...{ ARCHON_HOME: home, HOME: user, XDG_CONFIG_HOME: join(user, '.config') },
      ...{ DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' },
      // The install still names the old file, which the watcher must say and not read.
      ARCHON_WEBHOOK_SOURCES: join(root, 'old.json'),
      ARCHON_FAKE_SCHEDULER_DIR: scheduler,
    };

    let argv = [process.execPath, CLI_ENTRY, 'workflow', 'wake', '--watch', '--json'];
    let key = '';
    if (kind === 'job') {
      // Not `spawnSync`, which would stop the other test's clock and reads with this one's.
      const install = Bun.spawn(
        [
          process.execPath,
          '--preload',
          FAKE_SCHEDULER,
          CLI_ENTRY,
          ...['workflow', 'wake', 'schedule', 'install'],
        ],
        { cwd: home, env, stdout: 'ignore', stderr: 'pipe' }
      );
      children.push(install);
      const failure = await new Response(install.stderr).text();
      if ((await install.exited) !== 0) throw new Error(failure);
      const schedules: NativeScheduleOptions = {
        launchAgentsDirectory: join(user, 'Library', 'LaunchAgents'),
        systemdUserDirectory: join(user, '.config', 'systemd', 'user'),
        runCommand: async () => undefined,
      };
      const job = (
        await inspectInstalledSchedule(
          { id: wakeJobId(archonHomeIdentity(home)), archonHome: home },
          schedules
        )
      )?.job;
      if (!job?.key) throw new Error('the wake job is not installed');
      ({ key, programArguments: argv } = { key: job.key, programArguments: job.programArguments });
    }

    const child = Bun.spawn(argv, {
      cwd: home,
      env: { ...env, [SCHEDULE_KEY_ENV]: key },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    children.push(child);
    const record = async () => (await readEventWatchers(join(home, 'event-watchers')))[0]?.watcher;
    const started = await until(async () => {
      if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
      const watcher = await record();
      return watcher?.bindings.length === 2 ? watcher : undefined;
    }, 'the first pass');
    expect(started).toMatchObject({
      ...{ kind, pid: child.pid },
      notices: [{ file: join(root, 'old.json'), fix: 'archon event move' }],
    });

    const { added = '' } = await add('added');
    writeFileSync(
      files.broken ?? '',
      JSON.stringify({ version: 1, sourceInstanceId: 'forge', binding: { bindingId: 'broken' } })
    );
    const changed = await until(async () => {
      const watcher = await record();
      return watcher?.bindings.some(({ bindingId }) => bindingId === 'added') ? watcher : undefined;
    }, 'the added binding to be read');
    expect(changed.pid).toBe(child.pid);
    const stateOf = (file: string | undefined) => changed.files.find(seen => seen.file === file);
    expect(stateOf(added)).toMatchObject({ state: 'loaded' });
    expect(stateOf(files.first)).toMatchObject({ state: 'loaded' });
    expect(stateOf(files.broken)).toMatchObject({
      state: 'last_good',
      fault: { reason: expect.stringContaining('binding.label: is missing') },
    });

    child.kill('SIGTERM');
    const exitCode = await child.exited;
    const ended = await record();
    // Windows ends a process on SIGTERM without running its handler, so nothing records a clean
    // stop there: that the process is gone is what tells a reader.
    if (process.platform !== 'win32') {
      expect(exitCode).toBe(0);
      expect(ended?.stoppedAt).toEqual(expect.any(String));
    }
    expect(ended && eventWatcherStanding(ended)).toBe('ended');
  },
  60_000
);

test.concurrent('a watcher on a fresh install takes the source and binding a pack apply registers, and trigger check passes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-event-apply-')));
  roots.push(root);
  const [home, user, cwd] = ['home', 'user', 'checkout'].map(name => join(root, name)) as [
    string,
    string,
    string,
  ];
  const pack = join(cwd, '.archon', 'workflows', 'fixture');
  for (const directory of [home, user, join(pack, '.pack'), join(pack, 'fixture-work')])
    mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', cwd]);
  writeFileSync(
    join(cwd, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n'
  );
  writeFileSync(
    join(pack, 'fixture-work', 'fixture-work.yaml'),
    'name: fixture-work\ndescription: d\nnodes:\n  - id: a\n    bash: echo hi\n'
  );
  writeFileSync(
    join(pack, '.pack', 'pack.yaml'),
    `bindings:
  intake:
    workflow: fixture-work
    resource: intake
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
      predicates: [{ field: label.name, equals: factory }]
`
  );
  const spawn = (...args: string[]) => {
    const child = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
      cwd,
      env: {
        ...process.env,
        ...{ ARCHON_HOME: home, HOME: user, XDG_CONFIG_HOME: join(user, '.config') },
        ...{ DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1', ARCHON_TRIGGER_HOST: '' },
        // Without a credential a read fails before it asks GitHub; the set is loaded all the same.
        ...{ ARCHON_WEBHOOK_SOURCES: '', GH_TOKEN: '', GITHUB_TOKEN: '' },
      },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    children.push(child);
    return child;
  };
  const succeeded = async (...args: string[]) => {
    const child = spawn(...args);
    const failure = await new Response(child.stderr).text();
    if ((await child.exited) !== 0) throw new Error(failure);
  };

  const watch = spawn('workflow', 'wake', '--watch', '--json');
  const record = async () => (await readEventWatchers(join(home, 'event-watchers')))[0]?.watcher;
  const started = await until(async () => {
    if (watch.exitCode !== null) throw new Error(await new Response(watch.stderr).text());
    return record();
  }, 'the first pass');
  expect(started).toMatchObject({ pid: watch.pid, bindings: [], files: [] });

  await succeeded(
    ...['pack', 'bindings', 'fixture', '--repo', 'github.com/acme/widgets'],
    ...['--cwd', cwd, '--apply']
  );
  const taken = await until(async () => {
    const watcher = await record();
    return watcher?.bindings.length === 1 ? watcher : undefined;
  }, 'the registered binding to be read');
  expect(taken).toMatchObject({ pid: watch.pid, bindings: [{ sourceInstanceId: 'github' }] });
  expect(taken.files.map(({ state }) => state)).toEqual(['loaded', 'loaded']);
  await succeeded('trigger', 'check');
}, 60_000);

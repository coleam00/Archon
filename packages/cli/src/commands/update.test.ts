import { describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { NETWORK_GUARD_ENV } from '@archon/paths/network-guard';
import { trackTempRoots } from '@archon/paths/test-utils';
import { UPGRADING_URL } from '@archon/paths/upgrading-pages';
import {
  forgeReceiptSchema,
  maintainedProviderPluginId,
  providerReceiptSchema,
} from '@archon/plugin-manifest';
import type { BrokenReceipt } from '@archon/plugin-manifest/store';
import { maintainedDescriptors } from '@archon/providers';
import { writeServerRecord } from '@archon/paths/server-discovery';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { Hold } from '@archon/workflows/schemas/hold';
import type { HeldStart } from '@archon/workflows/resource-start-store';
import {
  installedScheduleKey,
  installNativeSchedule,
  listNativeSchedules,
  removeNativeSchedule,
  replaceNativeSchedule,
  SCHEDULE_KEY_ENV,
  type NativeScheduleConfig,
  type NativeScheduleOptions,
} from '../triggers/native-schedule';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { installationOf } from '../utils/cli-program-arguments';
import { updateInstall, type CommandResult, type UpdateDeps, type UpdateFlags } from './update';
import {
  parseUpdateFlags,
  updateEntry,
  updateFromCommandLine,
  type RunningArchon,
} from './update-entry';
import { showOperation } from './update-move';
import {
  refusal,
  renderResult,
  type Command,
  type InstallHold,
  type UpdateReport,
  type UpdateResult,
} from './update-report';
import { backupHome, readServices } from './update-deps';
import { followedWakeJob, lastPassRecorder } from './wake-job';
import {
  installWakeJob,
  readWakeJob,
  workflowWakeScheduleConfig,
  workflowWakeScheduleTarget,
  type WakeJob,
} from './wake-schedule';
import { listLiveRuns } from '@archon/core/workflows/live-runs';

const track = trackTempRoots();
const tempDir = (): string => track(mkdtempSync(join(tmpdir(), 'archon-update-')));
/**
 * The block of commands the report's message prints after `lead` (a blank line on each side),
 * as an operator would copy it.
 */
function printedBlock(message: string, lead: string): string {
  const start = message.indexOf(`${lead}\n\n`);
  if (start < 0) throw new Error(`no "${lead}" block in: ${message}`);
  const text = message.slice(start + lead.length + 2);
  const end = text.indexOf('\n\n');
  return end < 0 ? text : text.slice(0, end);
}

/** The list archon.diy publishes in these tests, newest first as the site lists it. */
const page = (version: string) => ({ version, url: `${UPGRADING_URL}${version}/` });
const PAGES = ['0.21.0', '0.20.0', '0.19.0'].map(page);

const FROM = 'a'.repeat(40);
const UPSTREAM = 'b'.repeat(40);
const CHOSEN = 'c'.repeat(40);
// The fake checkout's paths are absolute by the host's rules, as git reports them there.
const CHECKOUT = resolve('/repo');
const GIT_DIR = join(CHECKOUT, '.git');
/** The set id the fake install's hold store gives the first hold an update sets. */
const OWN_SET_ID = 'set-1';
/** The withdrawal of the install hold this update set, and of that set only. */
const WITHDRAW_OWN = ['hold', 'withdraw', '--install', '--set-id', OWN_SET_ID];
/** A command of the fake source install's CLI, run in its checkout as the update runs it. */
const inCheckout = (...args: string[]): Command => ({
  argv: ['bun', 'cli', ...args],
  cwd: CHECKOUT,
});
/** What a stop that left the code as it was tells the operator to run. */
const withdrawAndRerun = showOperation([inCheckout(...WITHDRAW_OWN), inCheckout('update')]);

/** A root `package.json` of that version. */
const versioned = (version: string) => JSON.stringify({ name: 'archon', version });

interface Install {
  dirty: string;
  upstream: boolean;
  fastForward: boolean;
  hold: InstallHold | null;
  /** Live runs per read; the last value repeats. */
  live: number[];
  failing: Set<string>;
  backupVerdict: string;
  wake: WakeJob;
  /** What the root `package.json` of a commit holds; a commit not named reads as git fails. */
  manifests: Record<string, string>;
}

/** The installation the fake update runs, and the launch key of its wake job's definition. */
const INSTALLATION = '/installs/archon';
const KEY = 'com.archon.trigger.workflow-wake-fake:key';

/** A wake pass of the job's watch, with the writer the record names. */
type WakePass = {
  pid: number;
  at: string;
  ok: boolean;
  revision: string;
  key?: string;
  installation?: string;
};
const pass = (pid: number, at: string, revision: string, ok = true): WakePass => ({
  pid,
  at,
  ok,
  revision,
  key: KEY,
  installation: INSTALLATION,
});

/** `job` with `recorded` as its watch's latest record, as `readWakeJob` reports it. */
function withPass(job: WakeJob, recorded: WakePass): WakeJob {
  if (!job.installed) return job;
  const { pid, at, ok, ...writer } = recorded;
  return {
    ...job,
    lastPass: { at, pid, ok, parts: {}, ...writer },
    lastWakePass: { pid, at, ok },
  };
}

/** A keyed wake job of `INSTALLATION` whose own watch passed on the old code before the update. */
function wakeJobOf(
  registered = true,
  definition: {
    key?: string | undefined;
    installation?: string | undefined;
    executableMissing?: boolean;
    intervalSeconds?: number | null;
  } = {}
): WakeJob {
  return withPass(
    {
      installed: true,
      path: '/home/job.plist',
      registered,
      intervalSeconds: 60,
      executable: '/bin/archon',
      executableMissing: false,
      key: KEY,
      installation: INSTALLATION,
      ...definition,
    },
    pass(100, '2026-12-09T09:59:00.000Z', 'old')
  );
}

/**
 * A fake source install: git answers as git does, the engine deps answer from `install`, and
 * every command (with its directory) and dep call is recorded, so a test can say what was
 * and was not done.
 */
function fakeInstall(overrides: Partial<Install> = {}) {
  const install: Install = {
    dirty: '',
    upstream: true,
    fastForward: true,
    hold: null,
    live: [0],
    failing: new Set(),
    backupVerdict: 'ok',
    wake: wakeJobOf(),
    manifests: Object.fromEntries([FROM, UPSTREAM, CHOSEN].map(sha => [sha, versioned('0.21.0')])),
    ...overrides,
  };
  const ran: string[] = [];
  const cwds: Record<string, string> = {};
  const envs: Record<string, Record<string, string> | undefined> = {};
  const calls: string[] = [];
  const announced: string[] = [];
  const setIds = new WeakMap<InstallHold, string>();
  let sets = 0;
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  let runReads = 0;
  let head = FROM;
  // Whether the install's code changed; the wake job's watch restarts only then.
  const code = { changed: () => head !== FROM };
  const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
  const no = (stderr = ''): CommandResult => ({ code: 1, stdout: '', stderr });
  // What the fake checkout's git answers: an exact command first, then a command prefix.
  const gitExact: Record<string, () => CommandResult> = {
    'rev-parse HEAD': () => ok(head),
    '--no-optional-locks status --porcelain': () => ok(install.dirty),
    'rev-parse --path-format=absolute --git-common-dir': () => ok(GIT_DIR),
    'symbolic-ref --quiet HEAD': () => (install.upstream ? ok('refs/heads/dev') : no()),
    // The last fetch saw nothing new; only the remote knows UPSTREAM.
    'rev-parse --verify @{upstream}^{commit}': () => ok(FROM),
    'rev-parse --verify --quiet main^{commit}': () => ok(CHOSEN),
  };
  const gitPrefixed: [string, () => CommandResult][] = [
    ['for-each-ref', () => ok('origin\0refs/heads/dev')],
    ['ls-remote', () => ok(`${UPSTREAM}\trefs/heads/dev`)],
    ['rev-parse --verify --quiet', () => no()],
    ['merge-base', () => (install.fastForward ? ok() : no())],
  ];
  const answerGit = (args: string[]): CommandResult => {
    const command = args.join(' ');
    if (command.startsWith('cat-file blob ')) {
      const manifest =
        install.manifests[command.slice('cat-file blob '.length).split(':')[0] ?? ''];
      return manifest === undefined ? no('fatal: Not a valid object name') : ok(manifest);
    }
    if (command.startsWith('merge --ff-only')) head = args.at(-1) ?? head;
    const answer =
      gitExact[command] ?? gitPrefixed.find(([prefix]) => command.startsWith(prefix))?.[1];
    return answer ? answer() : ok();
  };
  const deps: UpdateDeps = {
    exec: async (argv, cwd, env) => {
      const command = argv.join(' ').replace(/^bun cli /, 'archon ');
      ran.push(command);
      cwds[command] = cwd;
      envs[command] = env;
      if (argv[0] === 'git') return answerGit(argv.slice(1));
      const name = command.replace(/^archon /, '').split(' --')[0] ?? '';
      if (install.failing.has(name)) return { code: 1, stdout: '', stderr: `${name} failed` };
      // The new code's install adds the launch key to a definition an earlier version wrote.
      if (name === 'workflow wake schedule install' && install.wake.installed)
        install.wake = { ...install.wake, key: KEY };
      return ok();
    },
    archon: (...args) => ['bun', 'cli', ...args],
    store: { kind: 'sqlite', path: '/home/archon.db', exists: true },
    currentHold: async () => {
      calls.push('currentHold');
      return install.hold;
    },
    runs: async () => {
      calls.push('runs');
      const live = install.live[Math.min(runReads++, install.live.length - 1)] ?? 0;
      return { live: Array.from({ length: live }, (_, index) => `r${index}`), paused: 0 };
    },
    wakeJob: async () => install.wake,
    installation: () => INSTALLATION,
    revision: () => (code.changed() ? 'new' : 'old'),
    services: async () => [{ kind: 'serve', pid: 42, port: 3090 }],
    discoverSources: async () => [{ source: '/packs/factory', cwd: '/projects/site' }],
    openForWrites: async () => {
      calls.push('openForWrites');
      return {
        setHold: async () => {
          calls.push('setHold');
          if (install.hold !== null) return { hold: install.hold, alreadySet: true };
          install.hold = { setBy: 'updater', setAt: new Date(clock).toISOString() };
          // Numbered, so a hold set again has another id and the first is OWN_SET_ID.
          sets += 1;
          const setId = `set-${String(sets)}`;
          setIds.set(install.hold, setId);
          return { hold: install.hold, alreadySet: false, setId };
        },
        withdrawIfSet: async setId => {
          calls.push('withdrawIfSet');
          // Only the set this id names: a hold set again, even at the same time, has another.
          if (!install.hold || setIds.get(install.hold) !== setId) return false;
          install.hold = null;
          return true;
        },
        startHeld: async () => {
          calls.push('startHeld');
          return [];
        },
      };
    },
    backupHome: async dir => {
      calls.push('backupHome');
      return install.backupVerdict === 'ok'
        ? {
            ok: true,
            result: {
              path: join(dir, 'archon-backup-fake'),
              takenAt: new Date(clock).toISOString(),
              database: { quickCheck: 'ok', bytes: 1 },
              files: [],
              unclassified: [],
              notHeld: [],
            },
          }
        : {
            ok: false,
            refusal: {
              code: 'copy_failed',
              verdict: install.backupVerdict,
              message: `quick_check on the database copy reported: ${install.backupVerdict}`,
            },
          };
    },
    latestRelease: async () => {
      throw new Error('a source install reads no release');
    },
    release: () => {
      throw new Error('a source install reads no release');
    },
    upgradingPages: async () => {
      calls.push('upgradingPages');
      return PAGES;
    },
    announce: async text => {
      calls.push('announce');
      announced.push(text);
    },
    installedPlugins: async () => ({ receipts: [], broken: [] }),
    archonOnPath: () => null,
    sleep: async ms => {
      clock += ms;
      // The wake job's scheduler starts a new watch once the old one saw the new code.
      // Only a keyed definition's watch writes the record.
      if (code.changed() && install.wake.installed && install.wake.key !== undefined)
        install.wake = withPass(install.wake, pass(200, new Date(clock).toISOString(), 'new'));
    },
    now: () => new Date(clock),
  };
  return { install, ran, cwds, envs, calls, announced, deps, code };
}

function flags(overrides: Partial<UpdateFlags> = {}): UpdateFlags {
  return {
    dryRun: false,
    backupDir: tempDir(),
    waitMinutes: 5,
    pollSeconds: 30,
    restartSeconds: 60,
    databaseBackedUp: false,
    workflowSources: [],
    ...overrides,
  };
}

/** Update a source install through `deps`, invoked from its checkout. */
async function update(deps: UpdateDeps, overrides: Partial<UpdateFlags> = {}) {
  const result = await updateInstall(flags(overrides), {
    installKind: 'source',
    checkout: CHECKOUT,
    invokedFrom: CHECKOUT,
    connect: async () => deps,
  });
  if (result.installKind !== 'source') throw new Error('a source install was refused');
  return result;
}

/** Commands that change the checkout, its refs or its dependencies, or run the checks. */
const writes = (ran: string[]) =>
  ran.filter(
    command =>
      /^git (merge |checkout|reset|update-ref)/.test(command) ||
      (/^git fetch/.test(command) && !command.includes('--refmap=')) ||
      / install --frozen-lockfile$/.test(command) ||
      command.startsWith('archon ')
  );
const stepOf = (report: UpdateReport, name: string) =>
  report.steps.find(step => step.name === name);
const steps = (report: UpdateReport) => report.steps.map(step => [step.name, step.status]);

/** `archon update <values>` as the route runs it, with stdout captured. */
async function commandLine(
  values: Record<string, unknown>,
  running: Partial<RunningArchon>,
  connect: (archon: [string, ...string[]]) => Promise<UpdateDeps>
) {
  let stdout = '';
  const write = spyOn(process.stdout, 'write').mockImplementation(((
    text: string | Uint8Array,
    done?: (error?: Error | null) => void
  ) => {
    stdout += String(text);
    done?.();
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await updateFromCommandLine(
      values,
      tempDir(),
      {
        env: {},
        execPath: '/nowhere/archon',
        isBinary: true,
        version: '0.19.0',
        cwd: '/projects/site',
        ...running,
      },
      connect
    );
    return { code, stdout };
  } finally {
    write.mockRestore();
  }
}

describe('archon update on a source install', () => {
  it('holds, drains, backs up, moves to the upstream, checks and withdraws the hold it set', async () => {
    const { install, ran, cwds, envs, calls, deps } = fakeInstall({ live: [0, 2, 0] });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['hold', 'done'],
      ['drain', 'done'],
      ['backup', 'done'],
      ['fast-forward', 'done'],
      ['install', 'done'],
      ['doctor', 'done'],
      ['trigger-check', 'done'],
      ['validate', 'done'],
      ['validate', 'done'],
      ['wake-restart', 'done'],
      ['withdraw', 'done'],
      ['start-held', 'done'],
    ]);
    expect(report.targetRef).toBe('origin/dev');
    expect(report.target).toBe(UPSTREAM);
    // Preflight fetches into a scratch object directory and checks the fast-forward there; the
    // checkout gets the objects and its remote-tracking ref only with the merge.
    const git = ran.filter(command => command.startsWith('git '));
    const quarantined =
      'git fetch --quiet --no-write-fetch-head --no-auto-maintenance --refmap= origin refs/heads/dev';
    expect(git.indexOf('git ls-remote --exit-code origin refs/heads/dev')).toBeLessThan(
      git.indexOf(quarantined)
    );
    const scratch = envs[quarantined];
    expect(scratch).toMatchObject({ GIT_ALTERNATE_OBJECT_DIRECTORIES: join(GIT_DIR, 'objects') });
    expect(envs[`git merge-base --is-ancestor ${FROM} ${UPSTREAM}`]).toEqual(scratch);
    expect(envs['git fetch --quiet origin refs/heads/dev']).toBeUndefined();
    expect(git.slice(-2)).toEqual([
      'git fetch --quiet origin refs/heads/dev',
      `git merge --ff-only --quiet ${UPSTREAM}`,
    ]);
    // Dependencies are installed after the merge, in the checkout.
    const installAt = ran.findIndex(command => command.endsWith(' install --frozen-lockfile'));
    expect(installAt).toBeGreaterThan(ran.indexOf(`git merge --ff-only --quiet ${UPSTREAM}`));
    expect(cwds[ran[installAt] ?? '']).toBe(CHECKOUT);
    // The checkout is validated in itself, each pack source in its binding's project.
    expect(cwds['archon validate workflows --all --json']).toBe(CHECKOUT);
    expect(cwds['archon validate workflows --workflow-source /packs/factory --json']).toBe(
      '/projects/site'
    );
    expect(report.restart).toEqual([
      { kind: 'serve', pid: 42, port: 3090 },
      { kind: 'hand-started' },
    ]);
    expect(report.hold.withdrawnByThisUpdate).toBe(true);
    expect(calls.indexOf('withdrawIfSet')).toBeLessThan(calls.indexOf('startHeld'));
    expect(install.hold).toBeNull();
  });

  it('moves to a commit the checkout knows with --ref, without reading the remote', async () => {
    const { ran, deps } = fakeInstall();
    const report = await update(deps, { ref: 'main' });
    expect(report.ok).toBe(true);
    expect(report.target).toBe(CHOSEN);
    expect(ran).toContain(`git merge --ff-only --quiet ${CHOSEN}`);
    expect(ran.some(command => /^git (ls-remote|fetch)/.test(command))).toBe(false);
  });

  it('compares the releases the two commits state, and reads the target in the scratch objects', async () => {
    const { envs, announced, deps } = fakeInstall({
      manifests: { [FROM]: versioned('0.19.2'), [UPSTREAM]: versioned('0.20.0') },
    });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(report.upgrading).toEqual({ status: 'read', pages: [page('0.20.0')] });
    expect(announced).toHaveLength(1);
    // A real run has the upstream's objects only while preflight's scratch directory exists.
    expect(envs[`git cat-file blob ${UPSTREAM}:package.json`]).toMatchObject({
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(GIT_DIR, 'objects'),
    });
  });

  it('updates and says it could not look when a commit states no version', async () => {
    const { deps } = fakeInstall({ manifests: { [FROM]: versioned('0.19.2') } });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(report.upgrading).toEqual({
      status: 'unavailable',
      reason: expect.stringContaining(`package.json at ${UPSTREAM.slice(0, 12)}`),
    });
  });

  it('refuses a --ref the checkout does not know before holding anything', async () => {
    const { ran, calls, deps } = fakeInstall();
    const report = await update(deps, { ref: 'origin/elsewhere' });
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        summary: expect.stringContaining('fetch it first'),
      }),
    ]);
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('openForWrites');
  });

  it('keeps a hold someone else set and never tries to withdraw it', async () => {
    const owner = { setBy: 'owner', setAt: '2026-12-08T19:13:51.000Z' };
    const { install, calls, deps } = fakeInstall({ hold: owner });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(report.hold).toEqual({
      before: owner,
      setByThisUpdate: null,
      withdrawnByThisUpdate: false,
    });
    expect(calls).not.toContain('withdrawIfSet');
    expect(stepOf(report, 'withdraw')?.status).toBe('skipped');
    expect(install.hold).toEqual(owner);
  });

  it('keeps the hold when it is no longer the one this update set', async () => {
    const { install, deps } = fakeInstall();
    let replaced: InstallHold | undefined;
    // Someone withdraws this update's hold and sets their own, recorded at the same time.
    const exec = deps.exec;
    deps.exec = async (argv, cwd) => {
      if (argv[1] === 'install' && install.hold)
        install.hold = replaced = { setBy: 'owner', setAt: install.hold.setAt };
      return exec(argv, cwd);
    };
    const report = await update(deps);
    expect(stepOf(report, 'withdraw')).toMatchObject({
      status: 'skipped',
      summary: expect.stringContaining('no longer the one this update set'),
    });
    expect(report.hold.withdrawnByThisUpdate).toBe(false);
    expect(replaced).toBeDefined();
    expect(install.hold).toBe(replaced ?? null);
  });

  it('waits for a live run to end on its own and cancels nothing', async () => {
    const { ran, calls, deps } = fakeInstall({ live: [1, 1, 1, 0] });
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(calls.filter(call => call === 'runs').length).toBeGreaterThanOrEqual(4);
    expect(ran.some(command => /cancel|abandon|delete/.test(command))).toBe(false);
  });

  it('ends a drain that times out with its hold still set and nothing cancelled', async () => {
    const { install, ran, deps } = fakeInstall({ live: [1] });
    const report = await update(deps, { waitMinutes: 2 });
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'drain', status: 'failed' });
    expect(report.message).toContain(`run the update again:\n\n${withdrawAndRerun}`);
    expect(install.hold?.setBy).toBe('updater');
    expect(ran.some(command => /cancel|abandon|merge --ff-only/.test(command))).toBe(false);
  });

  it('keeps its hold when a check fails, after running every check', async () => {
    const { install, ran, calls, deps } = fakeInstall({ failing: new Set(['doctor']) });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(ran).toContain('archon trigger check --json');
    expect(ran).toContain('archon validate workflows --workflow-source /packs/factory --json');
    expect(calls).not.toContain('withdrawIfSet');
    expect(install.hold?.setBy).toBe('updater');
    expect(stepOf(report, 'doctor')?.status).toBe('failed');
    // The checkout moved: what is left to run is named before the withdrawal, not the withdrawal alone.
    expect(report.recovery).toEqual({
      retry: [{ argv: ['bun', 'cli', 'doctor'], cwd: CHECKOUT }],
      back: null,
    });
    expect(report.message).toContain(
      `Fix the failure, then run:\n\n${showOperation(report.recovery?.retry ?? [])}\n\n`
    );
    expect(report.message).toContain(
      `withdraw the hold this update set:\n\n${showOperation([inCheckout(...WITHDRAW_OWN)])}`
    );
  });

  it('keeps its hold when a pack source does not validate', async () => {
    const { install, calls, deps } = fakeInstall({ failing: new Set(['validate workflows']) });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps.filter(step => step.name === 'validate').map(step => step.status)).toEqual([
      'failed',
      'failed',
    ]);
    expect(calls).not.toContain('withdrawIfSet');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('names every step left when the install fails after the checkout moved', async () => {
    const { install, deps } = fakeInstall();
    const exec = deps.exec;
    deps.exec = async (argv, cwd, env) =>
      argv[1] === 'install' ? { code: 1, stdout: '', stderr: 'lockfile' } : exec(argv, cwd, env);
    const report = await update(deps);
    expect(report.steps.at(-1)).toMatchObject({ name: 'install', status: 'failed' });
    // Each retry is the argv the step ran (Bun and the checkout's CLI) in the directory it ran
    // in, so the text does not depend on where it is pasted.
    const cli = (...args: string[]): Command => ({ argv: ['bun', 'cli', ...args], cwd: CHECKOUT });
    expect(report.recovery?.retry).toEqual([
      { argv: [process.execPath, 'install', '--frozen-lockfile'], cwd: CHECKOUT },
      cli('doctor'),
      cli('trigger', 'check', '--json'),
      cli('validate', 'workflows', '--all', '--json'),
      {
        argv: [
          'bun',
          'cli',
          'validate',
          'workflows',
          '--workflow-source',
          '/packs/factory',
          '--json',
        ],
        cwd: '/projects/site',
      },
      cli('workflow', 'wake', 'schedule', 'status'),
    ]);
    expect(report.message).toContain(showOperation(report.recovery?.retry ?? []));
    expect(install.hold?.setBy).toBe('updater');
  });

  it('keeps its hold when an engine read throws mid-update', async () => {
    const { install, deps } = fakeInstall();
    const runs = deps.runs;
    let reads = 0;
    deps.runs = async () => {
      if (++reads > 2) throw new Error('database is locked');
      return runs();
    };
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({ name: 'unexpected', status: 'failed' });
    expect(report.message).toContain('still set');
    expect(install.hold?.setBy).toBe('updater');
  });

  it('stops before the merge when the backup copy does not pass quick_check', async () => {
    const { install, ran, deps } = fakeInstall({ backupVerdict: '*** in database main ***' });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({
      name: 'backup',
      status: 'failed',
      summary: 'quick_check on the database copy reported: *** in database main ***',
    });
    expect(ran.some(command => command.startsWith('git merge --ff-only'))).toBe(false);
    // The checkout did not move: withdraw, then run the update again.
    expect(report.message).toContain(`run the update again:\n\n${withdrawAndRerun}`);
    expect(install.hold?.setBy).toBe('updater');
  });

  it('refuses a dirty checkout before reading the remote or holding anything', async () => {
    const { ran, calls, deps } = fakeInstall({ dirty: ' M package.json' });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps).toEqual([
      expect.objectContaining({ name: 'preflight', status: 'failed' }),
    ]);
    expect(ran.some(command => /^git (ls-remote|fetch)/.test(command))).toBe(false);
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('openForWrites');
  });

  describe.each([
    {
      step: 'preflight',
      fetch:
        'fetch --quiet --no-write-fetch-head --no-auto-maintenance --refmap= origin refs/heads/dev',
    },
    { step: 'fast-forward', fetch: 'fetch --quiet origin refs/heads/dev' },
  ])('the $step fetch', ({ step, fetch }) => {
    /** An update whose fetch exits with `codes` in turn, then succeeds. */
    async function updateWithFetchExits(codes: number[]) {
      const { ran, envs, deps } = fakeInstall();
      const exec = deps.exec;
      deps.exec = async (argv, cwd, env) => {
        const result = await exec(argv, cwd, env);
        const code = argv.join(' ') === `git ${fetch}` ? (codes.shift() ?? 0) : 0;
        return code === 0 ? result : { code, stdout: '', stderr: 'fatal: what git said' };
      };
      const report = await update(deps);
      return { report, envs, fetches: ran.filter(command => command === `git ${fetch}`).length };
    }

    // Another start's half-written worktree entry ends a fetch with exit 1.
    it('is repeated after exit 1', async () => {
      const { report, envs, fetches } = await updateWithFetchExits([1]);
      expect(report.ok).toBe(true);
      expect(fetches).toBe(2);
      // The repeat still fetches into the scratch object directory, or into the checkout.
      expect(envs[`git ${fetch}`] !== undefined).toBe(step === 'preflight');
    });

    it("fails the step with git's output when the failure lasts", async () => {
      const { report, fetches } = await updateWithFetchExits([128, 128, 128]);
      expect(report.ok).toBe(false);
      expect(fetches).toBe(3);
      expect(stepOf(report, step)).toMatchObject({
        status: 'failed',
        summary: `git ${fetch} exited 128`,
        output: 'fatal: what git said',
      });
    });
  });

  it('refuses a target that is not a fast-forward and moves no ref', async () => {
    const { ran, calls, deps } = fakeInstall({ fastForward: false });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps[0]?.summary).toContain('origin/dev is not a fast-forward');
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('openForWrites');
  });

  it('refuses a branch with no upstream unless --ref names the target', async () => {
    const refused = fakeInstall({ upstream: false });
    const report = await update(refused.deps);
    expect(report.steps[0]?.summary).toContain('--ref');
    expect(writes(refused.ran)).toEqual([]);
    const named = await update(fakeInstall({ upstream: false }).deps, { ref: 'main' });
    expect(named.ok).toBe(true);
  });

  it('refuses PostgreSQL without the backup confirmation before any write', async () => {
    const { ran, calls, deps } = fakeInstall();
    deps.store = { kind: 'postgresql' };
    const refused = await update(deps);
    expect(refused.steps[0]?.summary).toContain('pg_dump');
    // The target is read first, so an install already there is not asked for a backup.
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('openForWrites');
    const confirmed = fakeInstall();
    confirmed.deps.store = { kind: 'postgresql' };
    const updated = await update(confirmed.deps, { databaseBackedUp: true });
    expect(updated.ok).toBe(true);
    expect(stepOf(updated, 'backup')?.status).toBe('skipped');
  });

  it('upgrades a wake job definition an earlier version installed on the new code, then withdraws on its watch', async () => {
    const { install, ran, deps } = fakeInstall({ wake: wakeJobOf(true, { key: undefined }) });
    const planned = await update(fakeInstall({ wake: wakeJobOf(true, { key: undefined }) }).deps, {
      dryRun: true,
    });
    expect(stepOf(planned, 'wake-definition')?.status).toBe('planned');
    const report = await update(deps);
    // After the checks, on the new code, with the definition's own interval.
    expect(ran.indexOf('archon workflow wake schedule install --interval 60')).toBeGreaterThan(
      ran.indexOf('archon doctor')
    );
    expect(stepOf(report, 'wake-definition')?.status).toBe('done');
    expect(stepOf(report, 'wake-restart')?.status).toBe('done');
    expect(install.hold).toBeNull();
  });

  it('keeps its hold and names the install when the wake job definition is not upgraded', async () => {
    const { install, deps } = fakeInstall({
      wake: wakeJobOf(true, { key: undefined }),
      failing: new Set(['workflow wake schedule install']),
    });
    const report = await update(deps);
    expect(stepOf(report, 'wake-definition')?.status).toBe('failed');
    expect(stepOf(report, 'wake-restart')?.status).toBe('skipped');
    expect(install.hold?.setBy).toBe('updater');
    expect(report.recovery?.retry).toContainEqual({
      argv: ['bun', 'cli', 'workflow', 'wake', 'schedule', 'install', '--interval', '60'],
      cwd: CHECKOUT,
    });
    expect(report.message).toContain(
      "Once each passes and the wake job's status in it says the job's own watch passed a wake on this archon, withdraw the hold this update set:"
    );
  });

  // The repair `wake schedule status` gives, as this checkout's CLI runs it.
  const wakeRepair = showOperation([
    { argv: ['bun', 'cli', 'workflow', 'wake', 'schedule', 'remove'], cwd: CHECKOUT },
    {
      argv: ['bun', 'cli', 'workflow', 'wake', 'schedule', 'install', '--interval', '60'],
      cwd: CHECKOUT,
    },
  ]);

  it.each([
    ['not loaded', wakeJobOf(false), 'the scheduler has not loaded it'],
    [
      'running an executable that is gone',
      wakeJobOf(true, { executableMissing: true }),
      'runs /bin/archon, which no longer exists',
    ],
  ] as const)(
    'refuses a wake job %s before holding anything, dry run or not',
    async (_, wake, problem) => {
      for (const dryRun of [false, true]) {
        const { ran, calls, deps } = fakeInstall({ wake });
        const report = await update(deps, { dryRun });
        expect(report.ok).toBe(false);
        expect(report.steps).toEqual([
          expect.objectContaining({ name: 'preflight', status: 'failed' }),
        ]);
        const summary = report.steps[0]?.summary ?? '';
        expect(summary).toContain(problem);
        expect(summary).toContain(`Remove it, then install it again:\n\n${wakeRepair}\n\n`);
        expect(writes(ran)).toEqual([]);
        expect(calls).not.toContain('openForWrites');
      }
    }
  );

  it('refuses when invoked from outside the checkout, before opening the install', async () => {
    let connected = false;
    const result = await updateInstall(flags(), {
      installKind: 'source',
      checkout: CHECKOUT,
      invokedFrom: '/projects/site',
      connect: async () => {
        connected = true;
        return fakeInstall().deps;
      },
    });
    expect(result.ok).toBe(false);
    expect(connected).toBe(false);
    expect(result.message).toContain(`cd ${CHECKOUT}`);
  });

  it('reports a withdrawal whose drain failed as withdrawn, with what to run', async () => {
    const { install, deps } = fakeInstall();
    const open = deps.openForWrites;
    deps.openForWrites = async () => ({
      ...(await open()),
      startHeld: async () => ['Retry with: archon trigger drain --host factory'],
    });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.hold.withdrawnByThisUpdate).toBe(true);
    expect(install.hold).toBeNull();
    expect(stepOf(report, 'withdraw')?.status).toBe('done');
    expect(stepOf(report, 'start-held')).toMatchObject({
      status: 'failed',
      output: expect.stringContaining('archon trigger drain --host factory'),
    });
    expect(report.message).toContain('is withdrawn');
    expect(report.message).not.toContain('still set');
  });

  it('reports a withdrawal as withdrawn when starting what it kept throws', async () => {
    const { deps } = fakeInstall();
    const open = deps.openForWrites;
    deps.openForWrites = async () => ({
      ...(await open()),
      startHeld: async () => {
        throw new Error('trigger file unreadable');
      },
    });
    const report = await update(deps);
    expect(report.hold.withdrawnByThisUpdate).toBe(true);
    expect(stepOf(report, 'start-held')?.output).toContain('archon trigger drain');
    expect(report.message).not.toContain('still set');
  });

  it('plans every step in a dry run to the remote upstream, names its pages and writes nothing', async () => {
    const { ran, calls, deps } = fakeInstall({
      manifests: { [FROM]: versioned('0.19.2'), [UPSTREAM]: versioned('0.21.0') },
    });
    const report = await update(deps, { dryRun: true });
    expect(report.ok).toBe(true);
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['hold', 'planned'],
      ['drain', 'planned'],
      ['backup', 'planned'],
      ['fast-forward', 'planned'],
      ['install', 'planned'],
      ['doctor', 'planned'],
      ['trigger-check', 'planned'],
      ['validate', 'planned'],
      ['validate', 'planned'],
      ['wake-restart', 'planned'],
      ['withdraw', 'planned'],
    ]);
    expect(report.target).toBe(UPSTREAM);
    expect(report.upgrading).toEqual({ status: 'read', pages: [page('0.20.0'), page('0.21.0')] });
    expect(writes(ran)).toEqual([]);
    expect(calls).not.toContain('openForWrites');
    expect(calls).not.toContain('backupHome');
  });

  it('says it could not look when a dry run cannot read the remote, and plans offline with --ref', async () => {
    const { deps } = fakeInstall();
    const exec = deps.exec;
    deps.exec = async (argv, cwd, env) =>
      argv[1] === 'ls-remote'
        ? { code: 128, stdout: '', stderr: 'fatal: unable to access' }
        : exec(argv, cwd, env);
    const report = await update(deps, { dryRun: true });
    expect(report).toMatchObject({ ok: false, target: null, upgrading: null });
    expect(report.message).toContain('the upgrading pages up to it, are unknown');
    expect(await update(deps, { dryRun: true, ref: 'main' })).toMatchObject({ ok: true });
  });
});

describe('archon update on a quick-installer install', () => {
  const OLD = 'archon v0.19.0';
  const NEW = 'archon v0.20.0';
  const NEWER = 'archon v0.21.0';
  // Named here rather than derived, so a wrong target or arch in the code under test misses.
  const ASSETS: Record<string, string> = {
    'darwin-arm64': 'archon-darwin-arm64',
    'darwin-x64': 'archon-darwin-x64',
    'linux-arm64': 'archon-linux-arm64',
    'linux-x64': 'archon-linux-x64',
    'win32-x64': 'archon-windows-x64.exe',
  };
  const ASSET = ASSETS[`${process.platform}-${process.arch}`] ?? 'no asset for this machine';
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const releaseFiles = (payload: string, listed = payload) => ({
    [ASSET]: payload,
    'checksums.txt': `${digest(listed)}  ${ASSET}\n`,
  });
  const receipt = (id: string, kind: 'provider' | 'forge', name: string) => ({
    schemaVersion: 1,
    id,
    manifest: {
      schemaVersion: 1,
      kind,
      name,
      description: name,
      executable: `archon-${kind}-${name}`,
    },
    tag: 'v0.19.0',
    commit: 'a'.repeat(40),
    installedAt: new Date(0).toISOString(),
    files: [{ path: `archon-${kind}-${name}`, sha256: 'b'.repeat(64) }],
  });
  const claude = providerReceiptSchema.parse({
    ...receipt(maintainedProviderPluginId('claude'), 'provider', 'claude'),
    descriptor: { ...maintainedDescriptors.claude, version: '0.19.0' },
  });
  const forge = forgeReceiptSchema.parse(
    receipt('coleam00/Archon/plugins/forge-github', 'forge', 'github')
  );
  const theirs = forgeReceiptSchema.parse(
    receipt('acme/forge/plugins/forge-acme', 'forge', 'acme')
  );
  // A Codex receipt of an older provider protocol reads as broken; `provider add` replaces it.
  const olderCodex: BrokenReceipt = {
    id: maintainedProviderPluginId('codex'),
    file: '/home/plugins/installed/coleam00/Archon/plugins/provider-codex/receipt.json',
    message: 'uses protocol 1',
    incompatibleProviderReceipt: {
      ...receipt(maintainedProviderPluginId('codex'), 'provider', 'codex'),
      schemaVersion: 1,
      manifest: {
        schemaVersion: 1,
        kind: 'provider',
        name: 'codex',
        description: 'codex',
        executable: 'archon-provider-codex',
      },
      descriptor: { ...maintainedDescriptors.codex, protocol: 1, version: '0.12.0' },
    },
  };

  interface Release {
    /** Each release's files by tag; each holds its own build. */
    releases: Record<string, Record<string, string>>;
    latest: string;
    /** The exit code of the staged binary's `version`. */
    probe: number;
    /** Commands of the new binary that exit 1, as `archon <args>`. */
    failing: string[];
  }

  /**
   * A quick-installer install in a scratch directory: the executable is a real file the swap
   * replaces, the releases answer from `releases`, and the engine is `fakeInstall`'s.
   */
  function fakeRelease(overrides: Partial<Release> = {}, install: Partial<Install> = {}) {
    const dir = realpathSync(tempDir());
    const executable = join(dir, 'archon');
    writeFileSync(executable, OLD, { mode: 0o755 });
    const release: Release = {
      releases: { 'v0.20.0': releaseFiles(NEW), 'v0.21.0': releaseFiles(NEWER) },
      latest: 'v0.20.0',
      probe: 0,
      failing: [],
      ...overrides,
    };
    const fake = fakeInstall(install);
    const fetched: string[] = [];
    const probed: string[] = [];
    const ran: string[] = [];
    const exec = fake.deps.exec;
    const { deps } = fake;
    deps.latestRelease = async () => release.latest;
    deps.release = tag => ({
      repo: 'coleam00/Archon',
      tag,
      file: async name => {
        fetched.push(`${tag}/${name}`);
        const text = release.releases[tag]?.[name];
        return text === undefined ? undefined : new TextEncoder().encode(text);
      },
    });
    deps.installedPlugins = async () => ({
      receipts: [claude, forge, theirs],
      broken: [olderCodex],
    });
    deps.archon = (...args) => [executable, ...args];
    deps.exec = async (argv, cwd, env) => {
      const [program = '', ...args] = argv;
      if (program.startsWith(join(dir, '.archon-update-'))) {
        // The staged file is only ever run once verified: it holds the release's bytes.
        probed.push(readFileSync(program, 'utf8'));
        return {
          code: release.probe,
          stdout: '',
          stderr: release.probe ? 'Illegal instruction' : '',
        };
      }
      if (program !== executable) return exec(argv, cwd, env);
      const command = `archon ${args.join(' ')}`;
      // What the executable path runs is what the swap left there.
      ran.push(`${readFileSync(executable, 'utf8')}: ${command}`);
      if (release.failing.includes(command)) return { code: 1, stdout: '', stderr: 'failed' };
      return exec(['bun', 'cli', ...args], cwd, env);
    };
    fake.code.changed = () => readFileSync(executable, 'utf8') !== OLD;
    return { ...fake, dir, executable, fetched, probed, ran };
  }

  async function update(
    deps: UpdateDeps,
    executable: string,
    overrides: Partial<UpdateFlags> = {},
    invokedFrom = '/projects/site',
    version = '0.19.0'
  ) {
    const result = await updateInstall(flags(overrides), {
      installKind: 'quick-installer',
      executable,
      version,
      invokedFrom,
      connect: async () => deps,
    });
    if (result.installKind !== 'quick-installer')
      throw new Error('a quick-installer install was refused');
    return result;
  }

  /** Nothing on disk changed: the old binary in place, no staged or previous file. */
  const untouched = (dir: string, executable: string) => {
    expect(readdirSync(dir)).toEqual(['archon']);
    expect(readFileSync(executable, 'utf8')).toBe(OLD);
  };

  it('downloads and verifies the latest release, holds, swaps, updates the plugins, checks on the new binary and withdraws', async () => {
    const { install, dir, executable, fetched, probed, ran, cwds, deps } = fakeRelease({
      latest: 'v0.21.0',
    });
    const report = await update(deps, executable);
    expect(report.ok).toBe(true);
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['download', 'done'],
      ['hold', 'done'],
      ['drain', 'done'],
      ['backup', 'done'],
      ['swap', 'done'],
      ['plugins', 'done'],
      ['doctor', 'done'],
      ['trigger-check', 'done'],
      ['validate', 'done'],
      ['wake-restart', 'done'],
      ['withdraw', 'done'],
      ['start-held', 'done'],
    ]);
    expect(report).toMatchObject({
      from: '0.19.0',
      target: '0.21.0',
      targetRef: 'v0.21.0',
      executable,
      previous: join(dir, 'archon.previous'),
    });
    expect(fetched).toEqual([`v0.21.0/${ASSET}`, 'v0.21.0/checksums.txt']);
    expect(probed).toEqual([NEWER]);
    // The plugin commands and every check ran on the new binary, in the invoking directory.
    expect(ran).toEqual([
      `${NEWER}: archon provider add claude codex`,
      `${NEWER}: archon plugin update coleam00/Archon/plugins/forge-github@v0.21.0`,
      `${NEWER}: archon doctor`,
      `${NEWER}: archon trigger check --json`,
      `${NEWER}: archon validate workflows --workflow-source /packs/factory --json`,
    ]);
    expect(cwds['archon doctor']).toBe('/projects/site');
    expect(stepOf(report, 'preflight')?.summary).toContain(
      'plugins left as they are: acme/forge/plugins/forge-acme'
    );
    expect(readFileSync(executable, 'utf8')).toBe(NEWER);
    expect(readFileSync(join(dir, 'archon.previous'), 'utf8')).toBe(OLD);
    expect(readdirSync(dir).sort()).toEqual(['archon', 'archon.previous']);
    expect(install.hold).toBeNull();
    expect(report.message).toBe('Updated to v0.21.0.');
  });

  it('moves to the release --ref names, not the latest', async () => {
    const { executable, fetched, ran, deps } = fakeRelease({ latest: 'v0.21.0' });
    const report = await update(deps, executable, { ref: 'v0.20.0' });
    expect(report).toMatchObject({ ok: true, targetRef: 'v0.20.0', target: '0.20.0' });
    expect(fetched).toEqual([`v0.20.0/${ASSET}`, 'v0.20.0/checksums.txt']);
    expect(readFileSync(executable, 'utf8')).toBe(NEW);
    expect(ran).toContain(
      `${NEW}: archon plugin update coleam00/Archon/plugins/forge-github@v0.20.0`
    );
  });

  it('names the upgrading page of every release it crosses, oldest first, before anything changes', async () => {
    const { calls, announced, fetched, executable, deps } = fakeRelease({ latest: 'v0.21.0' });
    const crossed = { status: 'read' as const, pages: [page('0.20.0'), page('0.21.0')] };
    const planned = await update(deps, executable, { dryRun: true });
    expect(planned.upgrading).toEqual(crossed);
    const named = `oldest first:\n  0.20.0  ${page('0.20.0').url}\n  0.21.0  ${page('0.21.0').url}`;
    expect(renderResult(planned)).toContain(named);
    // A dry run's report comes before anything changes, so only a real run announces.
    expect(announced).toEqual([]);

    const announce = deps.announce;
    let fetchedBefore: string[] | undefined;
    deps.announce = async text => {
      fetchedBefore = [...fetched];
      await announce(text);
    };
    const report = await update(deps, executable);
    expect(report).toMatchObject({ ok: true, upgrading: crossed });
    expect(announced).toEqual([expect.stringContaining(named)]);
    expect(fetchedBefore).toEqual([]);
    expect(calls.indexOf('announce')).toBeLessThan(calls.indexOf('setHold'));
  });

  it('says nothing about upgrading pages when it crosses none', async () => {
    const { calls, announced, executable, deps } = fakeRelease({
      latest: 'v0.21.1',
      releases: { 'v0.21.1': releaseFiles(NEWER) },
    });
    const report = await update(deps, executable, {}, '/projects/site', '0.21.0');
    expect(report).toMatchObject({ ok: true, upgrading: { status: 'read', pages: [] } });
    expect(announced).toEqual([]);
    expect(renderResult(report)).not.toContain('upgrading page');
    // Already there: nothing is crossed, so the list is not read.
    calls.length = 0;
    await update(deps, executable, {}, '/projects/site', '0.21.1');
    expect(calls).not.toContain('upgradingPages');
  });

  it('updates when the upgrading pages cannot be read, and says it could not look', async () => {
    const { announced, executable, deps } = fakeRelease();
    deps.upgradingPages = async () => {
      throw new Error('HTTP 503');
    };
    const report = await update(deps, executable);
    expect(report).toMatchObject({
      ok: true,
      upgrading: { status: 'unavailable', reason: 'HTTP 503' },
    });
    expect(announced).toEqual([
      `Could not look up the upgrading pages this update crosses (HTTP 503). ${UPGRADING_URL} lists them.`,
    ]);
  });

  it('changes nothing when a checksum does not match', async () => {
    const { calls, dir, executable, probed, deps } = fakeRelease({
      releases: { 'v0.20.0': releaseFiles(NEW, 'another build') },
    });
    const report = await update(deps, executable);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toMatchObject({
      name: 'download',
      status: 'failed',
      summary: expect.stringContaining(`${ASSET} does not match checksums.txt of release v0.20.0`),
    });
    expect(probed).toEqual([]);
    expect(calls).not.toContain('setHold');
    expect(calls).not.toContain('backupHome');
    untouched(dir, executable);
  });

  it('runs the verified binary against a scratch home, so the live install.json stays as it was', async () => {
    const { dir, executable, deps } = fakeRelease({}, { live: [1] });
    // Where this process's home would be: a compiled archon records its executable there.
    const live = tempDir();
    const manifest = join(live, 'install.json');
    writeFileSync(manifest, '{"executable":"/the/live/archon"}');
    const exec = deps.exec;
    let probeHome: string | undefined;
    deps.exec = async (argv, cwd, env) => {
      if (argv[0]?.startsWith(join(dir, '.archon-update-'))) {
        probeHome = env?.ARCHON_HOME;
        writeFileSync(join(probeHome ?? live, 'install.json'), `{"executable":"${argv[0]}"}`);
      }
      return exec(argv, cwd, env);
    };
    // The drain never ends, so the update stops before the swap and discards the staged file.
    const report = await update(deps, executable, { waitMinutes: 0 });
    expect(report.steps.at(-1)).toMatchObject({ name: 'drain', status: 'failed' });
    expect(probeHome).toBeString();
    expect(probeHome).not.toBe(live);
    expect(existsSync(probeHome ?? live)).toBe(false);
    expect(readFileSync(manifest, 'utf8')).toBe('{"executable":"/the/live/archon"}');
    untouched(dir, executable);
  });

  it('changes nothing when the verified binary does not run here', async () => {
    const { calls, dir, executable, deps } = fakeRelease({ probe: 132 });
    const report = await update(deps, executable);
    expect(report.steps.at(-1)).toMatchObject({ name: 'download', status: 'failed' });
    expect(calls).not.toContain('setHold');
    untouched(dir, executable);
  });

  // On Windows removing a directory is refused as a held file is, and would wait the real bound.
  it.skipIf(process.platform === 'win32')(
    'still reports why it stopped when the staged file cannot be removed',
    async () => {
      const { dir, executable, deps } = fakeRelease({ probe: 132 });
      const exec = deps.exec;
      deps.exec = async (argv, cwd, env) => {
        const result = await exec(argv, cwd, env);
        const [program = ''] = argv;
        if (program.startsWith(join(dir, '.archon-update-'))) {
          rmSync(program);
          mkdirSync(program);
        }
        return result;
      };
      const report = await update(deps, executable);
      expect(steps(report).slice(-2)).toEqual([
        ['download', 'failed'],
        ['discard', 'failed'],
      ]);
      expect(report.message).toContain(stepOf(report, 'download')?.summary ?? 'no download step');
    }
  );

  it('says it is already at the release before asking for anything a move needs', async () => {
    const { calls, dir, executable, fetched, deps } = fakeRelease({ latest: 'v0.19.0' });
    // PostgreSQL without --database-backed-up would refuse a move, not a release already there.
    deps.store = { kind: 'postgresql' };
    const report = await update(deps, executable);
    expect(report).toMatchObject({ ok: true, message: 'Already at v0.19.0; nothing to update.' });
    expect(fetched).toEqual([]);
    expect(calls).not.toContain('openForWrites');
    untouched(dir, executable);
  });

  it('reports a release it is already at as done under a hold someone else set, and leaves the hold', async () => {
    const theirs = { setBy: 'ops', setAt: '2026-12-09T08:00:00.000Z' };
    const { install, calls, executable, deps } = fakeRelease(
      { latest: 'v0.19.0' },
      { hold: theirs }
    );
    const report = await update(deps, executable);
    expect(report).toMatchObject({
      ok: true,
      message: 'Already at v0.19.0; nothing to update.',
      recovery: null,
    });
    expect(calls).not.toContain('currentHold');
    expect(calls).not.toContain('withdrawIfSet');
    expect(install.hold).toBe(theirs);
  });

  it('refuses an older release in preflight', async () => {
    const { calls, dir, executable, deps } = fakeRelease();
    const report = await update(deps, executable, { ref: 'v0.18.0' });
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        summary: expect.stringContaining('v0.18.0 is older than this install (v0.19.0)'),
      }),
    ]);
    expect(calls).not.toContain('openForWrites');
    untouched(dir, executable);
  });

  it('plans the move in a dry run without downloading anything', async () => {
    const { calls, dir, executable, fetched, deps } = fakeRelease();
    const report = await update(deps, executable, { dryRun: true });
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['download', 'planned'],
      ['hold', 'planned'],
      ['drain', 'planned'],
      ['backup', 'planned'],
      ['swap', 'planned'],
      ['plugins', 'planned'],
      ['doctor', 'planned'],
      ['trigger-check', 'planned'],
      ['validate', 'planned'],
      ['wake-restart', 'planned'],
      ['withdraw', 'planned'],
    ]);
    expect(stepOf(report, 'plugins')?.summary).toBe(
      showOperation([
        { argv: [executable, 'provider', 'add', 'claude', 'codex'], cwd: '/projects/site' },
        {
          argv: [executable, 'plugin', 'update', 'coleam00/Archon/plugins/forge-github@v0.20.0'],
          cwd: '/projects/site',
        },
      ])
    );
    expect(report.target).toBe('0.20.0');
    expect(fetched).toEqual([]);
    expect(calls).not.toContain('openForWrites');
    untouched(dir, executable);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a directory this user cannot write before holding anything, naming the installer at the release',
    async () => {
      const { calls, dir, executable, fetched, deps } = fakeRelease();
      chmodSync(dir, 0o555);
      try {
        const report = await update(deps, executable);
        expect(report.steps).toEqual([
          expect.objectContaining({
            name: 'preflight',
            status: 'failed',
            summary: expect.stringContaining(`this user cannot write ${dir}`),
          }),
        ]);
        // The installer is handed over with the pages to read before running it.
        expect(report.upgrading).toEqual({ status: 'read', pages: [page('0.20.0')] });
        // The installer at the release, into this directory, with this install's providers,
        // then the plugin update the installer does not make. archon update never elevates.
        expect(report.steps[0]?.summary).toContain(
          showOperation([
            {
              argv: [
                'env',
                'VERSION=v0.20.0',
                `INSTALL_DIR=${dir}`,
                'SKIP_CHECKSUM=false',
                'ARCHON_PROVIDERS=claude,codex',
                'bash',
                '-o',
                'pipefail',
                '-c',
                'curl -fsSL https://archon.diy/install | bash',
              ],
              cwd: '/projects/site',
            },
            {
              argv: [
                executable,
                'plugin',
                'update',
                'coleam00/Archon/plugins/forge-github@v0.20.0',
              ],
              cwd: '/projects/site',
            },
          ])
        );
        expect(report.hold.setByThisUpdate).toBeNull();
        expect(fetched).toEqual([]);
        expect(calls).not.toContain('openForWrites');
      } finally {
        chmodSync(dir, 0o755);
      }
      untouched(dir, executable);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names an empty provider selection and checksum verification to the installer, whatever the shell has',
    async () => {
      const { dir, executable, deps } = fakeRelease();
      deps.installedPlugins = async () => ({ receipts: [], broken: [] });
      chmodSync(dir, 0o555);
      try {
        const [installer] = (await update(deps, executable)).steps;
        // Set even when empty: an inherited SKIP_CHECKSUM=true or ARCHON_PROVIDERS never reaches it.
        expect(installer?.summary).toContain(
          `env VERSION=v0.20.0 INSTALL_DIR=${dir} SKIP_CHECKSUM=false ARCHON_PROVIDERS= bash`
        );
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  );

  it('keeps its hold after the swap when a check fails, and says how to go back as one operation', async () => {
    const { install, calls, dir, executable, deps } = fakeRelease(
      {},
      { failing: new Set(['doctor']) }
    );
    // Another archon on PATH: the report must name the one this update replaced.
    deps.archonOnPath = () => '/other/archon';
    // A directory that exists, so the steps after a failed restore could run if nothing
    // stopped them.
    const site = realpathSync(tempDir());
    const report = await update(deps, executable, {}, site);
    expect(report.ok).toBe(false);
    expect(calls).not.toContain('withdrawIfSet');
    expect(install.hold?.setBy).toBe('updater');
    expect(readFileSync(executable, 'utf8')).toBe(NEW);
    const previous = join(dir, 'archon.previous');
    const cli = (...args: string[]): Command => ({ argv: [executable, ...args], cwd: site });
    // The way back is the plugins step's own argv and directory, at the old version.
    expect(report.recovery).toEqual({
      retry: [cli('doctor')],
      back: [
        process.platform === 'win32'
          ? {
              argv: [
                'Move-Item',
                '-LiteralPath',
                previous,
                '-Destination',
                executable,
                '-Force',
                '-ErrorAction',
                'Stop',
              ],
              cwd: site,
              kind: 'cmdlet',
            }
          : { argv: ['mv', '-f', previous, executable], cwd: site },
        cli('provider', 'add', 'claude', 'codex'),
        cli('plugin', 'update', 'coleam00/Archon/plugins/forge-github@v0.19.0'),
      ],
    });
    expect(printedBlock(report.message, 'Fix the failure, then run:')).toBe(
      showOperation(report.recovery?.retry ?? [])
    );
    expect(report.message).toContain(
      `withdraw the hold this update set:\n\n${showOperation([cli(...WITHDRAW_OWN)])}`
    );
    const back = printedBlock(
      report.message,
      'To go back to v0.19.0 instead, stop the archon processes that run it, then run:'
    );
    expect(back).toBe(showOperation(report.recovery?.back ?? []));
    expect(report.message).not.toMatch(/(^|\s)archon (doctor|hold|provider|plugin)/);

    // Pasted with the old binary gone, the restore fails and nothing after it runs.
    if (process.platform === 'win32') return;
    const log = join(dir, 'ran.log');
    rmSync(previous);
    writeFileSync(executable, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
    const pasted = spawnSync('/bin/sh', ['-c', back], { encoding: 'utf8' });
    expect(pasted.status).toBeNumber();
    expect(pasted.status).not.toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('keeps its hold when a plugin does not update, and names the commands left', async () => {
    const { install, calls, executable, deps } = fakeRelease({
      failing: ['archon provider add claude codex'],
    });
    const report = await update(deps, executable);
    const cli = (...args: string[]): Command => ({
      argv: [executable, ...args],
      cwd: '/projects/site',
    });
    expect(report.steps.at(-1)).toMatchObject({
      name: 'plugins',
      status: 'failed',
      summary: `failed: ${showOperation([cli('provider', 'add', 'claude', 'codex')])}`,
    });
    expect(calls).not.toContain('withdrawIfSet');
    expect(install.hold?.setBy).toBe('updater');
    expect(report.recovery?.retry.slice(0, 3)).toEqual([
      cli('provider', 'add', 'claude', 'codex'),
      cli('plugin', 'update', 'coleam00/Archon/plugins/forge-github@v0.20.0'),
      cli('doctor'),
    ]);
    expect(printedBlock(report.message, 'Fix the failure, then run:')).toBe(
      showOperation(report.recovery?.retry ?? [])
    );
  });

  it.each([
    ['another installation', '/elsewhere/archon', 60, ['--interval', '60']],
    ['a command that does not resolve', undefined, 60, ['--interval', '60']],
    ['another installation at an unreadable interval', '/elsewhere/archon', null, []],
  ])(
    'refuses a wake job that runs %s, before holding anything',
    async (_, installation, intervalSeconds, interval) => {
      const wake = wakeJobOf(true, { installation, intervalSeconds });
      const { calls, dir, executable, deps } = fakeRelease({}, { wake });
      const report = await update(deps, executable);
      expect(report.steps).toEqual([
        expect.objectContaining({
          name: 'preflight',
          status: 'failed',
          summary: expect.stringContaining(`not the archon this update replaces (${INSTALLATION})`),
        }),
      ]);
      expect(report.steps[0]?.summary).toContain(
        `install it from this archon with:\n\n${showOperation([
          { argv: [executable, 'workflow', 'wake', 'schedule', 'remove'], cwd: '/projects/site' },
          {
            argv: [executable, 'workflow', 'wake', 'schedule', 'install', ...interval],
            cwd: '/projects/site',
          },
        ])}\n\n`
      );
      expect(calls).not.toContain('openForWrites');
      untouched(dir, executable);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'names a failed check as the command sh runs with the same argv and directory',
    async () => {
      const { executable, deps } = fakeRelease({}, { failing: new Set(['validate workflows']) });
      const root = realpathSync(tempDir());
      const pack = join(root, "the team's pack");
      const project = join(root, 'my project');
      mkdirSync(pack);
      mkdirSync(project);
      deps.discoverSources = async () => [{ source: pack, cwd: project }];
      const exec = deps.exec;
      let checked: { argv: string[]; cwd: string } | undefined;
      deps.exec = async (argv, cwd, env) => {
        if (argv.includes('--workflow-source')) checked = { argv, cwd };
        return exec(argv, cwd, env);
      };
      const report = await update(deps, executable);
      if (!checked) throw new Error('the pack was not validated');
      // The retry as the report prints it, which is the operation it carries.
      const retry = printedBlock(report.message, 'Fix the failure, then run:');
      expect(retry).toBe(showOperation(report.recovery?.retry ?? []));
      expect(report.recovery?.retry).toEqual([{ argv: checked.argv, cwd: checked.cwd }]);
      // Pasted into sh, the retry runs the same argv in the same directory. The stub at the
      // executable's path prints them; an empty PATH keeps any other archon from answering.
      writeFileSync(executable, '#!/bin/sh\nprintf \'%s\\n\' "$PWD" "$@"\n', { mode: 0o755 });
      const pasted = spawnSync('/bin/sh', ['-c', retry], {
        encoding: 'utf8',
        env: { PATH: tempDir() },
      });
      expect(pasted.status, pasted.stderr).toBe(0);
      expect(checked.argv[0]).toBe(executable);
      expect(pasted.stdout.trimEnd().split('\n')).toEqual([checked.cwd, ...checked.argv.slice(1)]);
    }
  );

  describe('from its command line', () => {
    it('plans with --dry-run --json and downloads nothing', async () => {
      const { executable, fetched, deps } = fakeRelease();
      const { code, stdout } = await commandLine(
        { 'dry-run': true, json: true },
        { execPath: executable },
        async () => deps
      );
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        dryRun: true,
        installKind: 'quick-installer',
        executable,
        targetRef: 'v0.20.0',
        target: '0.20.0',
        upgrading: { status: 'read', pages: [page('0.20.0')] },
        previous: null,
      });
      expect(fetched).toEqual([]);
    });

    it('updates with --json, running every command through the executable it replaced', async () => {
      const { dir, executable, ran, deps } = fakeRelease();
      let connectedWith: string[] = [];
      const { code, stdout } = await commandLine(
        { json: true },
        { execPath: executable },
        async archon => {
          connectedWith = archon;
          deps.archon = (...args) => [...archon, ...args];
          return deps;
        }
      );
      expect(code).toBe(0);
      expect(connectedWith).toEqual([executable]);
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        installKind: 'quick-installer',
        executable,
        previous: join(dir, 'archon.previous'),
      });
      expect(ran).toContain(`${NEW}: archon provider add claude codex`);
      expect(readFileSync(executable, 'utf8')).toBe(NEW);
    });
  });
});

describe('archon update on a Homebrew install', () => {
  const PREFIX = '/opt/homebrew';
  const BREW = `${PREFIX}/bin/brew`;
  const LINK = `${PREFIX}/bin/archon`;
  const SITE = '/projects/site';
  const FORMULA = 'coleam00/archon/archon';
  /** The fake wake job, its definition running `executable`. */
  const wakeJobRunning = (executable: string): WakeJob => {
    const job = wakeJobOf();
    return job.installed ? { ...job, executable } : job;
  };
  const providers = (): ReturnType<UpdateDeps['installedPlugins']> =>
    Promise.resolve({
      receipts: [
        providerReceiptSchema.parse({
          schemaVersion: 1,
          id: maintainedProviderPluginId('claude'),
          manifest: {
            schemaVersion: 1,
            kind: 'provider',
            name: 'claude',
            description: 'claude',
            executable: 'archon-provider-claude',
          },
          tag: 'v0.19.0',
          commit: 'a'.repeat(40),
          installedAt: new Date(0).toISOString(),
          files: [{ path: 'archon-provider-claude', sha256: 'b'.repeat(64) }],
          descriptor: { ...maintainedDescriptors.claude, version: '0.19.0' },
        }),
        forgeReceiptSchema.parse({
          schemaVersion: 1,
          id: 'coleam00/Archon/plugins/forge-github',
          manifest: {
            schemaVersion: 1,
            kind: 'forge',
            name: 'github',
            description: 'github',
            executable: 'archon-forge-github',
          },
          tag: 'v0.19.0',
          commit: 'a'.repeat(40),
          installedAt: new Date(0).toISOString(),
          files: [{ path: 'archon-forge-github', sha256: 'b'.repeat(64) }],
        }),
      ],
      broken: [],
    });

  /** What `brew upgrade` does in the fake. */
  type Upgrade = 'links' | 'fails' | 'links-then-fails' | 'leaves';

  interface Brew {
    /** The formula's stable version and revision in the tap; `brew update` moves them to `published`. */
    tap: string;
    revision: number;
    published: string;
    publishedRevision: number;
    /** The keg `<prefix>/bin/archon` leads to. */
    linked: string;
    pinned: boolean;
    /** The exit code of `brew update`. */
    updateCode: number;
    upgrade: Upgrade;
  }

  const brewArgv = (...args: string[]) => [BREW, ...args].join(' ');
  const INFO = brewArgv('info', '--json=v2', FORMULA);
  const UPGRADE_ARGV = [
    'env',
    'HOMEBREW_NO_AUTO_UPDATE=1',
    'HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1',
    BREW,
    'upgrade',
    FORMULA,
  ];
  const UPGRADE = UPGRADE_ARGV.join(' ');

  /**
   * A Homebrew install: brew answers from `brew`, `brew upgrade` repoints the link, and every
   * archon command runs whichever keg the link leads to when it runs. Each brew argv joins the
   * dep calls, so a test can say what ran before the hold. A successful upgrade prints nothing,
   * so nothing can depend on brew's prose.
   */
  function fakeBrew(overrides: Partial<Brew> = {}, install: Partial<Install> = {}) {
    const brew: Brew = {
      tap: '0.19.0',
      revision: 0,
      published: '0.20.0',
      publishedRevision: 0,
      linked: '0.19.0',
      pinned: false,
      updateCode: 0,
      upgrade: 'links',
      ...overrides,
    };
    const fake = fakeInstall({ wake: wakeJobRunning(LINK), ...install });
    const ran: string[] = [];
    const exec = fake.deps.exec;
    const { deps, calls } = fake;
    const keg = () => (brew.revision > 0 ? `${brew.tap}_${brew.revision}` : brew.tap);
    const info = () =>
      JSON.stringify({
        formulae: [
          {
            name: 'archon',
            full_name: FORMULA,
            pinned: brew.pinned,
            outdated: brew.linked !== keg(),
            linked_keg: brew.linked,
            revision: brew.revision,
            versions: { stable: brew.tap, head: null, bottle: false },
            installed: [{ version: brew.linked }],
          },
        ],
      });
    deps.installedPlugins = providers;
    deps.archon = (...args) => [LINK, ...args];
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const failed = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
    // What each brew subcommand does to the fake install, and answers.
    const answers: Record<string, () => CommandResult> = {
      info: () => ok(info()),
      update: () => {
        if (brew.updateCode !== 0) return failed('fatal: could not read');
        brew.tap = brew.published;
        brew.revision = brew.publishedRevision;
        return ok();
      },
      upgrade: () => {
        if (brew.upgrade === 'links' || brew.upgrade === 'links-then-fails') brew.linked = keg();
        const fails = brew.upgrade === 'fails' || brew.upgrade === 'links-then-fails';
        return fails ? failed('Error: post-install failed') : ok();
      },
    };
    const answerBrew = (argv: string[]): CommandResult => {
      calls.push(argv.join(' '));
      const subcommand = argv[argv.indexOf(BREW) + 1] ?? '';
      const answer = answers[subcommand];
      if (!answer) throw new Error(`brew ${subcommand} is not part of the update`);
      return answer();
    };
    deps.exec = async (argv, cwd, env) => {
      if (argv.includes(BREW)) return answerBrew(argv);
      if (argv[0] !== LINK) return exec(argv, cwd, env);
      ran.push(`${brew.linked}: archon ${argv.slice(1).join(' ')}`);
      return exec(['bun', 'cli', ...argv.slice(1)], cwd, env);
    };
    fake.code.changed = () => brew.linked !== '0.19.0';
    return { ...fake, brew, ran };
  }

  async function update(
    deps: UpdateDeps,
    overrides: Partial<UpdateFlags> = {},
    brew: string | null = BREW
  ) {
    const result = await updateInstall(flags(overrides), {
      installKind: 'homebrew',
      executable: LINK,
      brew,
      version: '0.19.0',
      invokedFrom: SITE,
      connect: async () => deps,
    });
    if (result.installKind !== 'homebrew') throw new Error('a Homebrew install was refused');
    return result;
  }

  const brewRan = (calls: string[]) =>
    calls.filter(call => call.startsWith(BREW) || call.startsWith('env '));
  const cli = (...args: string[]): Command => ({ argv: [LINK, ...args], cwd: SITE });
  const upgradeCommand: Command = { argv: UPGRADE_ARGV, cwd: SITE };

  it('refreshes the tap, holds, drains, backs up, upgrades only archon through brew, brings the plugins along, checks on the new binary and withdraws', async () => {
    const { install, calls, ran, deps } = fakeBrew();
    const report = await update(deps);
    expect(report.ok).toBe(true);
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['hold', 'done'],
      ['drain', 'done'],
      ['backup', 'done'],
      ['brew-upgrade', 'done'],
      ['plugins', 'done'],
      ['doctor', 'done'],
      ['trigger-check', 'done'],
      ['validate', 'done'],
      ['wake-restart', 'done'],
      ['withdraw', 'done'],
      ['start-held', 'done'],
    ]);
    expect(report).toMatchObject({
      installKind: 'homebrew',
      executable: LINK,
      formula: FORMULA,
      from: '0.19.0',
      target: '0.20.0',
      targetRef: 'v0.20.0',
      recovery: null,
    });
    // The tap is refreshed before the hold; only the archon formula is upgraded, inside it.
    expect(calls.filter(call => brewRan([call]).length > 0 || call === 'setHold')).toEqual([
      INFO,
      brewArgv('update'),
      INFO,
      'setHold',
      UPGRADE,
      INFO,
    ]);
    // The plugin commands and every check ran on the keg the link leads to after the upgrade.
    expect(ran).toEqual([
      '0.20.0: archon provider add claude',
      '0.20.0: archon plugin update coleam00/Archon/plugins/forge-github@v0.20.0',
      '0.20.0: archon doctor',
      '0.20.0: archon trigger check --json',
      '0.20.0: archon validate workflows --workflow-source /packs/factory --json',
    ]);
    expect(install.hold).toBeNull();
    expect(report.message).toBe('Updated to v0.20.0 through Homebrew.');
  });

  it('keeps its hold when brew upgrade fails without moving archon, with brew output and what to run', async () => {
    const { install, calls, ran, deps } = fakeBrew({ upgrade: 'fails' });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(report.steps.at(-1)).toEqual({
      name: 'brew-upgrade',
      status: 'failed',
      summary: `brew upgrade ${FORMULA} exited 1`,
      output: 'Error: post-install failed',
    });
    expect(report.hold.withdrawnByThisUpdate).toBe(false);
    expect(install.hold?.setBy).toBe('updater');
    expect(calls).not.toContain('withdrawIfSet');
    expect(ran).toEqual([]);
    expect(report.message).toContain(
      `the hold this update set is still set. Fix the failure, then withdraw the hold and run the update again:\n\n${showOperation([cli(...WITHDRAW_OWN), cli('update')])}`
    );
  });

  it('keeps its hold and finishes by hand, before any withdrawal, when brew relinks archon and then fails', async () => {
    const { install, calls, ran, deps } = fakeBrew({ upgrade: 'links-then-fails' });
    const report = await update(deps);
    expect(report.ok).toBe(false);
    expect(stepOf(report, 'brew-upgrade')).toMatchObject({
      status: 'failed',
      output: 'Error: post-install failed',
    });
    expect(install.hold?.setBy).toBe('updater');
    expect(calls).not.toContain('withdrawIfSet');
    expect(ran).toEqual([]);
    // The upgrade again, the plugins and every check on the new binary, then the wake job.
    expect(report.recovery).toEqual({
      retry: [
        upgradeCommand,
        cli('provider', 'add', 'claude'),
        cli('plugin', 'update', 'coleam00/Archon/plugins/forge-github@v0.20.0'),
        cli('doctor'),
        cli('trigger', 'check', '--json'),
        {
          argv: [LINK, 'validate', 'workflows', '--workflow-source', '/packs/factory', '--json'],
          cwd: '/projects/site',
        },
        cli('workflow', 'wake', 'schedule', 'status'),
      ],
      back: null,
    });
    expect(report.message).not.toContain('was not changed');
    expect(report.message).not.toContain('run the update again');
    expect(printedBlock(report.message, 'Fix the failure, then run:')).toBe(
      showOperation(report.recovery?.retry ?? [])
    );
    expect(report.message).toContain(
      `withdraw the hold this update set:\n\n${showOperation([cli(...WITHDRAW_OWN)])}`
    );
  });

  it('reports a rerun after brew relinked and failed as held, with the same recovery, and withdraws nothing', async () => {
    const { install, calls, ran, deps } = fakeBrew({ upgrade: 'links-then-fails' });
    const first = await update(deps);
    const held = install.hold;
    expect(held?.setBy).toBe('updater');
    // The operator runs the update again, from the binary brew now links.
    const second = await update(deps);
    expect(second.ok).toBe(false);
    expect(second.hold.before).toEqual(held);
    expect(second.message).toStartWith(
      `Already at v0.20.0, but the install is held (set by updater at ${held?.setAt}).`
    );
    expect(second.recovery).toEqual(first.recovery);
    expect(printedBlock(second.message, 'To finish it, run:')).toBe(
      showOperation(second.recovery?.retry ?? [])
    );
    expect(second.message).toContain(showOperation([cli('hold', 'withdraw', '--install')]));
    expect(install.hold).toBe(held);
    expect(calls).not.toContain('withdrawIfSet');
    expect(calls.filter(call => call === UPGRADE)).toHaveLength(1);
    expect(ran).toEqual([]);
  });

  it('keeps its hold when brew upgrade exits 0 but Homebrew still links the old keg', async () => {
    const { install, calls, ran, deps } = fakeBrew({ upgrade: 'leaves' });
    const report = await update(deps);
    expect(report.steps.at(-1)).toMatchObject({ name: 'brew-upgrade', status: 'failed' });
    expect(install.hold?.setBy).toBe('updater');
    expect(calls).not.toContain('withdrawIfSet');
    expect(ran).toEqual([]);
    expect(report.message).toContain(showOperation([cli(...WITHDRAW_OWN), cli('update')]));
  });

  it('upgrades a formula revision of the release it runs', async () => {
    const { calls, deps } = fakeBrew({ published: '0.19.0', publishedRevision: 1 });
    const report = await update(deps);
    expect(report).toMatchObject({ ok: true, from: '0.19.0', target: '0.19.0_1' });
    expect(calls).toContain(UPGRADE);
  });

  it('names the upgrading pages by the formula version, not by the keg', async () => {
    const { deps } = fakeBrew({ publishedRevision: 1 });
    const report = await update(deps, { dryRun: true });
    expect(report).toMatchObject({
      target: '0.20.0_1',
      upgrading: { status: 'read', pages: [page('0.20.0')] },
    });
  });

  it('refuses a pinned formula before refreshing the tap or holding anything', async () => {
    const { calls, deps } = fakeBrew({ pinned: true });
    const report = await update(deps);
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        summary: expect.stringContaining(`${FORMULA} is pinned`),
      }),
    ]);
    expect(report.steps[0]?.summary).toContain(
      showOperation([{ argv: [BREW, 'unpin', FORMULA], cwd: SITE }, cli('update')])
    );
    expect(calls).not.toContain('openForWrites');
    expect(brewRan(calls)).toEqual([INFO]);
  });

  it('refuses an install whose prefix has no brew before running anything', async () => {
    const { calls, deps } = fakeBrew();
    const report = await update(deps, {}, null);
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        summary: expect.stringContaining('brew is not in the Homebrew prefix'),
      }),
    ]);
    expect(calls).not.toContain('openForWrites');
    expect(brewRan(calls)).toEqual([]);
  });

  it('changes nothing when brew update fails', async () => {
    const { calls, deps } = fakeBrew({ updateCode: 1 });
    const report = await update(deps);
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        output: 'fatal: could not read',
      }),
    ]);
    expect(calls).not.toContain('openForWrites');
    expect(calls).not.toContain(UPGRADE);
  });

  it('keeps a hold someone else set, after an upgrade and when already current', async () => {
    const theirs = { setBy: 'ops', setAt: '2026-12-09T08:00:00.000Z' };
    const upgraded = fakeBrew({}, { hold: theirs });
    const report = await update(upgraded.deps);
    expect(report.ok).toBe(true);
    expect(stepOf(report, 'withdraw')).toMatchObject({ status: 'skipped' });
    expect(upgraded.calls).not.toContain('withdrawIfSet');
    expect(upgraded.install.hold).toBe(theirs);

    const current = fakeBrew({ published: '0.19.0' }, { hold: theirs });
    const already = await update(current.deps);
    expect(already.ok).toBe(false);
    expect(already.message).toStartWith(
      'Already at v0.19.0, but the install is held (set by ops at 2026-12-09T08:00:00.000Z).'
    );
    expect(current.calls).not.toContain('openForWrites');
    expect(current.install.hold).toBe(theirs);
    expect(current.calls).not.toContain(UPGRADE);
  });

  it('plans in a dry run from the tap as a run refreshes it, without upgrading anything', async () => {
    // The tap still advertises the running release until `brew update` refreshes it.
    const { calls, deps } = fakeBrew();
    const report = await update(deps, { dryRun: true });
    expect(steps(report)).toEqual([
      ['preflight', 'done'],
      ['hold', 'planned'],
      ['drain', 'planned'],
      ['backup', 'planned'],
      ['brew-upgrade', 'planned'],
      ['plugins', 'planned'],
      ['doctor', 'planned'],
      ['trigger-check', 'planned'],
      ['validate', 'planned'],
      ['wake-restart', 'planned'],
      ['withdraw', 'planned'],
    ]);
    expect(report.target).toBe('0.20.0');
    expect(stepOf(report, 'brew-upgrade')?.summary).toBe(
      `${showOperation([upgradeCommand])}: 0.19.0 -> 0.20.0`
    );
    expect(stepOf(report, 'plugins')?.summary).toBe(
      showOperation([
        cli('provider', 'add', 'claude'),
        cli('plugin', 'update', 'coleam00/Archon/plugins/forge-github@v0.20.0'),
      ])
    );
    expect(brewRan(calls)).toEqual([INFO, brewArgv('update'), INFO]);
    expect(calls).not.toContain('openForWrites');
  });

  it('refuses --ref before reading brew', async () => {
    const { calls, deps } = fakeBrew();
    const report = await update(deps, { ref: 'v0.20.0' });
    expect(report.steps).toEqual([
      expect.objectContaining({ name: 'preflight', status: 'failed' }),
    ]);
    expect(brewRan(calls)).toEqual([]);
  });

  it('refuses a wake job that runs the versioned file the upgrade removes, before holding anything', async () => {
    const versioned = `${PREFIX}/Cellar/archon/0.19.0/bin/archon`;
    const { calls, deps } = fakeBrew({}, { wake: wakeJobRunning(versioned) });
    const report = await update(deps);
    expect(report.steps).toEqual([
      expect.objectContaining({
        name: 'preflight',
        status: 'failed',
        summary: expect.stringContaining(`the wake job runs ${versioned}, not ${LINK}`),
      }),
    ]);
    expect(report.steps[0]?.summary).toContain(
      showOperation([
        cli('workflow', 'wake', 'schedule', 'remove'),
        cli('workflow', 'wake', 'schedule', 'install', '--interval', '60'),
      ])
    );
    expect(calls).not.toContain('openForWrites');
    expect(calls).not.toContain(UPGRADE);
  });

  it.skipIf(process.platform === 'win32')(
    'from its command line, updates a Cellar binary through its link and its prefix brew, and reports with --json',
    async () => {
      // A Homebrew layout: the formula's versioned binary, its link, and the prefix's brew.
      const prefix = realpathSync(tempDir());
      const keg = join(prefix, 'Cellar', 'archon', '0.19.0', 'bin');
      mkdirSync(keg, { recursive: true });
      mkdirSync(join(prefix, 'bin'));
      writeFileSync(join(keg, 'archon'), 'archon v0.19.0', { mode: 0o755 });
      writeFileSync(join(prefix, 'bin', 'brew'), '', { mode: 0o755 });
      symlinkSync(join(keg, 'archon'), join(prefix, 'bin', 'archon'));
      const link = join(prefix, 'bin', 'archon');
      const prefixBrew = join(prefix, 'bin', 'brew');
      const { deps } = fakeBrew({}, { wake: { installed: false } });
      const exec = deps.exec;
      const brews = new Set<string>();
      // The fake answers as the default prefix; record which brew and link the update ran.
      deps.exec = (argv, cwd, env) => {
        for (const word of argv) if (word.endsWith('/brew')) brews.add(word);
        return exec(
          argv.map(word => (word === prefixBrew ? BREW : word === link ? LINK : word)),
          cwd,
          env
        );
      };
      let connectedWith: string[] = [];
      const { code, stdout } = await commandLine(
        { json: true },
        { execPath: join(keg, 'archon') },
        async archon => {
          connectedWith = archon;
          deps.archon = (...args) => [...archon, ...args];
          return deps;
        }
      );
      expect(code).toBe(0);
      expect(connectedWith).toEqual([link]);
      expect([...brews]).toEqual([prefixBrew]);
      const report = JSON.parse(stdout);
      expect(report).toMatchObject({
        ok: true,
        dryRun: false,
        installKind: 'homebrew',
        executable: link,
        formula: FORMULA,
        from: '0.19.0',
        target: '0.20.0',
        message: 'Updated to v0.20.0 through Homebrew.',
      });
      expect(report.steps).toContainEqual(
        expect.objectContaining({ name: 'brew-upgrade', status: 'done' })
      );
    }
  );
});

describe('the wake job on the new code', () => {
  /**
   * The wake job, the watch that writes its record and the update that reads it, all real,
   * over one scratch home and one scratch scheduler directory: install writes the definition,
   * `followedWakeJob` and `lastPassRecorder` write as a watch does, and the update reads
   * through `readWakeJob`.
   */
  async function scratchInstall() {
    const home = tempDir();
    const directory = tempDir();
    const scheduler: NativeScheduleOptions = {
      uid: 501,
      launchAgentsDirectory: directory,
      systemdUserDirectory: directory,
      windowsUserId: 'user',
      // The scheduler loads every job and answers every query.
      runCommand: async () => undefined,
    };
    const saved = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    const restore = () => {
      if (saved === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = saved;
    };
    const target = workflowWakeScheduleTarget();
    const key = () => installedScheduleKey(target, scheduler);
    return { home, scheduler, target, key, restore };
  }
  type Scratch = Awaited<ReturnType<typeof scratchInstall>>;

  /** A watch of `revision` started with `launchKey` in its environment ('' for none) passes. */
  async function watch(scratch: Scratch, launchKey: string, revision: string): Promise<void> {
    process.env[SCHEDULE_KEY_ENV] = launchKey;
    const job = await followedWakeJob(true, revision, scratch.scheduler);
    await lastPassRecorder(job)('wake', true, []);
  }

  /** Update, with `onPoll` run on each poll once the hold is set: what the watches do. */
  async function updateWith(scratch: Scratch, onPoll: () => Promise<void>) {
    const fake = fakeInstall();
    const { install, deps } = fake;
    deps.wakeJob = () => readWakeJob(workflowWakeScheduleConfig(), scratch.scheduler);
    deps.installation = () => installationOf(archonCliInvocation());
    // The new code's `wake schedule install`, on the scratch scheduler.
    const exec = deps.exec;
    deps.exec = async (argv, cwd, env) => {
      const [, , ...args] = argv;
      if (args.slice(0, 4).join(' ') !== 'workflow wake schedule install')
        return exec(argv, cwd, env);
      await installWakeJob(workflowWakeScheduleConfig(Number(args[5])), scratch.scheduler);
      return { code: 0, stdout: '', stderr: '' };
    };
    const sleep = deps.sleep;
    deps.sleep = async ms => {
      await sleep(ms);
      if (install.hold) await onPoll();
    };
    return { ...fake, report: await update(deps) };
  }

  /** Runs `body` on a scratch install; the job is installed from `config` first. */
  async function on<T>(
    config: (scratch: Scratch) => NativeScheduleConfig,
    body: (scratch: Scratch) => Promise<T>
  ): Promise<T> {
    const scratch = await scratchInstall();
    try {
      await installNativeSchedule(config(scratch), scratch.scheduler);
      return await body(scratch);
    } finally {
      scratch.restore();
      process.env[SCHEDULE_KEY_ENV] = '';
    }
  }
  const current = () => workflowWakeScheduleConfig();
  /** The job's command when it runs `entry`, by default the one an earlier version recorded: no Bun flag. */
  const recordedFor = (entry = archonCliInvocation().at(-1) ?? ''): [string, ...string[]] => {
    const [bun, ...rest] = current().programArguments;
    return [bun, entry, ...rest.slice(archonCliInvocation().length - 1)];
  };

  it("withdraws on a pass of the installed definition's own watch on the new code", () =>
    on(current, async scratch => {
      const { report, install } = await updateWith(scratch, async () =>
        watch(scratch, (await scratch.key()) ?? '', 'new')
      );
      expect(stepOf(report, 'wake-restart')).toMatchObject({ status: 'done' });
      expect(install.hold).toBeNull();
    }));

  it('keeps the hold on a watch started by hand, or from a copy of the job command, without its launch key', () =>
    on(current, async scratch => {
      const { report, install } = await updateWith(scratch, () => watch(scratch, '', 'new'));
      expect(stepOf(report, 'wake-restart')?.status).toBe('failed');
      expect(install.hold?.setBy).toBe('updater');
    }));

  it('does not count a pass of a definition since replaced', () =>
    on(current, async scratch => {
      const earlier = (await scratch.key()) ?? '';
      let polls = 0;
      const { report, install } = await updateWith(scratch, async () => {
        await watch(scratch, earlier, 'new');
        // The definition changes after its watch passed once; that watch keeps going.
        if (++polls === 1)
          await replaceNativeSchedule(
            scratch.target,
            workflowWakeScheduleConfig(process.platform === 'win32' ? 120 : 7),
            scratch.scheduler
          );
      });
      expect(await scratch.key()).not.toBe(earlier);
      expect(stepOf(report, 'wake-restart')?.status).toBe('failed');
      expect(install.hold?.setBy).toBe('updater');
    }));

  it("refuses a job whose definition runs another checkout's cli.ts at the same commit", () =>
    on(
      scratch => {
        const cli = join(scratch.home, 'other', 'packages', 'cli', 'src', 'cli.ts');
        mkdirSync(dirname(cli), { recursive: true });
        writeFileSync(cli, '');
        return { ...current(), programArguments: recordedFor(cli) };
      },
      async scratch => {
        const { report, calls } = await updateWith(scratch, async () => undefined);
        expect(report.steps).toEqual([
          expect.objectContaining({
            name: 'preflight',
            status: 'failed',
            summary: expect.stringContaining('not the archon this update replaces'),
          }),
        ]);
        expect(calls).not.toContain('openForWrites');
      }
    ));

  it('upgrades a definition an earlier version installed, then withdraws on its own watch', () =>
    on(
      () => ({ ...current(), keyed: false }),
      async scratch => {
        expect(await scratch.key()).toBeUndefined();
        const { report, install } = await updateWith(scratch, async () =>
          watch(scratch, (await scratch.key()) ?? '', 'new')
        );
        expect(stepOf(report, 'wake-definition')?.status).toBe('done');
        expect(await scratch.key()).toBeString();
        expect(stepOf(report, 'wake-restart')).toMatchObject({ status: 'done' });
        expect(install.hold).toBeNull();
      }
    ));

  it('updates past a job recorded before the command carried a Bun flag', () =>
    on(
      () => ({ ...current(), programArguments: recordedFor() }),
      async scratch => {
        const { report } = await updateWith(scratch, async () =>
          watch(scratch, (await scratch.key()) ?? '', 'new')
        );
        expect(stepOf(report, 'wake-restart')).toMatchObject({ status: 'done' });
      }
    ));

  it('install upgrades a definition an earlier version installed for this archon, keeping its command and PATH, and refuses one of another', () =>
    on(
      () => ({
        ...current(),
        keyed: false,
        path: '/legacy/bin',
        programArguments: recordedFor(),
      }),
      async scratch => {
        const upgraded = await installWakeJob(current(), scratch.scheduler);
        expect(upgraded.result).toMatchObject({ upgraded: true });
        const job = await readWakeJob(current(), scratch.scheduler);
        expect(job).toMatchObject({ installed: true, key: expect.any(String) });
        const [recorded] = await listNativeSchedules(scratch.home, scratch.scheduler);
        expect(recorded).toMatchObject({
          path: '/legacy/bin',
          programArguments: recordedFor(),
        });
        // The upgraded definition is what install writes from the job's own PATH, so installing
        // it again changes nothing; another installation's definition is refused.
        const again = await installWakeJob(
          { ...current(), path: '/legacy/bin', programArguments: recordedFor() },
          scratch.scheduler
        );
        expect(again.result).not.toHaveProperty('upgraded');
        await removeNativeSchedule(scratch.target, scratch.scheduler);
        await installNativeSchedule(
          { ...current(), keyed: false, programArguments: recordedFor('/elsewhere/cli.ts') },
          scratch.scheduler
        );
        await expect(installWakeJob(current(), scratch.scheduler)).rejects.toThrow(
          'Refusing to replace an existing native schedule'
        );
      }
    ));
});

describe('archon update on another install kind', () => {
  it('runs a source install as every other launch of it does', async () => {
    const connected: string[][] = [];
    const entry = updateEntry(
      { env: {}, execPath: process.execPath, isBinary: false, version: 'dev', cwd: '/' },
      async archon => {
        connected.push(archon);
        return fakeInstall().deps;
      }
    );
    if (entry.installKind === 'docker') throw new Error('Expected a source install');
    await entry.connect();
    expect(connected).toEqual([archonCliInvocation()]);
  });

  it('names the commands that update each kind', () => {
    const { instead: docker, message } = refusal('docker', { status: 'read', pages: [] });
    expect(docker[0]).toStartWith('docker compose pull && docker compose up -d');
    expect(docker[1]).toStartWith('docker pull ghcr.io/coleam00/archon:latest');
    expect(message).toContain('recreate the container');
  });

  it('refuses docker with the upgrading pages up to the latest release', async () => {
    const lookup = { latestRelease: async () => 'v0.20.1', upgradingPages: async () => PAGES };
    const entry = { installKind: 'docker', version: '0.19.0', lookup } as const;
    const result: UpdateResult = await updateInstall(flags(), entry);
    expect(result).toEqual(refusal('docker', { status: 'read', pages: [page('0.20.0')] }));
    expect(renderResult(result)).toContain(`  0.20.0  ${page('0.20.0').url}\nRun instead:\n`);
  });
});

describe('the update command line', () => {
  const source = realpathSync(join(import.meta.dir, '..', '..', '..', '..'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd: string, ...args: string[]): string => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`);
    return run.stdout.trim();
  };

  /**
   * A directory link as Bun makes one on Windows: a junction, which needs no privilege there,
   * where an untyped link to a directory cannot be read through (EPERM). POSIX ignores the type.
   */
  const link = (target: string, path: string): void => {
    symlinkSync(target, path, 'junction');
  };

  /**
   * The links under `from` (not the files; not the package store), recreated under `checkout`'s
   * `to`. A link into this checkout points at the same place in `checkout`, so `@archon/*`
   * resolves to the scratch checkout's own packages.
   */
  function linkTree(from: string, to: string, checkout: string): void {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.name === '.bun') continue;
      if (entry.isSymbolicLink()) {
        const target = realpathSync(join(from, entry.name));
        const inSource = relative(source, target);
        const outside = inSource.startsWith('..') || isAbsolute(inSource);
        link(outside ? target : join(checkout, inSource), join(to, entry.name));
      } else if (entry.isDirectory())
        linkTree(join(from, entry.name), join(to, entry.name), checkout);
    }
  }

  /**
   * A clean scratch checkout of this one, its uncommitted work committed, whose branch `work`
   * tracks `work` on a bare scratch remote. Clones share objects, so nothing is copied twice;
   * the dependencies are this checkout's, linked in.
   */
  function scratchInstall() {
    const root = realpathSync(tempDir());
    const checkout = join(root, 'checkout');
    const remote = join(root, 'remote.git');
    git(root, 'clone', '--quiet', '--shared', source, checkout);
    const changed = spawnSync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: source, encoding: 'utf8' }
    ).stdout;
    for (const entry of changed.split('\0').filter(Boolean)) {
      const path = entry.slice(3);
      if (existsSync(join(source, path))) {
        mkdirSync(dirname(join(checkout, path)), { recursive: true });
        copyFileSync(join(source, path), join(checkout, path));
      } else rmSync(join(checkout, path), { force: true });
    }
    appendFileSync(join(checkout, '.git', 'info', 'exclude'), 'node_modules\n');
    // The installed dependencies, linked as this checkout links them.
    for (const dir of [
      '.',
      ...readdirSync(join(source, 'packages')).map(name => `packages/${name}`),
    ])
      if (existsSync(join(source, dir, 'node_modules')))
        linkTree(join(source, dir, 'node_modules'), join(checkout, dir, 'node_modules'), checkout);
    link(join(source, 'node_modules', '.bun'), join(checkout, 'node_modules', '.bun'));
    git(checkout, 'checkout', '--quiet', '-B', 'work');
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'work in progress');
    git(root, 'clone', '--quiet', '--bare', '--shared', checkout, remote);
    git(checkout, 'remote', 'set-url', 'origin', remote);
    git(checkout, 'fetch', '--quiet', 'origin');
    git(checkout, 'branch', '--quiet', '--set-upstream-to=origin/work');
    return { root, checkout, remote };
  }

  /** `archon update` from the scratch checkout's own CLI, on an empty scratch home. */
  function update(
    checkout: string,
    args: string[],
    env: Record<string, string> = {},
    cwd = checkout
  ) {
    const home = tempDir();
    const result = spawnSync(
      process.execPath,
      [join(checkout, 'packages', 'cli', 'src', 'cli.ts'), 'update', ...args, '--json'],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        // Only what the CLI needs, so this machine's forge or database settings stay out.
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? home,
          TMPDIR: process.env.TMPDIR ?? '',
          ARCHON_HOME: home,
          ARCHON_USER_ID: 'operator',
          // Keeps the test network guard on in the child.
          BUN_OPTIONS: process.env.BUN_OPTIONS ?? '',
          [NETWORK_GUARD_ENV]: process.env[NETWORK_GUARD_ENV] ?? '',
          ...env,
        },
      }
    );
    if (result.status === null)
      throw new Error(`archon update ${args.join(' ')} did not end: ${result.stderr}`);
    // The whole of stdout is the one report; without one, the failure carries what went wrong.
    let report: UpdateResult;
    try {
      report = JSON.parse(result.stdout) as UpdateResult;
    } catch {
      throw new Error(
        `archon update ${args.join(' ')} exited ${String(result.status)} without a report: ${result.stderr}`
      );
    }
    return {
      status: result.status,
      report,
      home: readdirSync(home),
    };
  }

  /** Everything a read could change: HEAD, refs, the index file, the objects and FETCH_HEAD. */
  function state(checkout: string) {
    return {
      head: git(checkout, 'rev-parse', 'HEAD'),
      refs: git(checkout, 'for-each-ref', '--format=%(refname) %(objectname)'),
      index: readFileSync(join(checkout, '.git', 'index')).toString('base64'),
      objects: git(checkout, 'count-objects', '-v'),
      fetchHead: existsSync(join(checkout, '.git', 'FETCH_HEAD')),
    };
  }

  it('plans, refuses a diverged upstream, a run from elsewhere and Docker, and changes nothing', () => {
    const { root, checkout } = scratchInstall();
    // The upstream is one commit ahead, one this checkout never fetched.
    const other = join(root, 'other');
    git(root, 'clone', '--quiet', '--shared', join(root, 'remote.git'), other);
    git(other, 'checkout', '--quiet', '-B', 'work', 'origin/work');
    git(other, 'commit', '--quiet', '--allow-empty', '-m', 'next');
    git(other, 'push', '--quiet', 'origin', 'work');
    const next = git(other, 'rev-parse', 'HEAD');
    // New stat data on a tracked file: a status that refreshes the index would rewrite it.
    const touched = new Date(Date.now() + 60_000);
    utimesSync(join(checkout, 'package.json'), touched, touched);

    const before = state(checkout);
    const planned = update(checkout, ['--dry-run']);
    expect(planned.status).toBe(0);
    if (planned.report.installKind !== 'source') throw new Error('a source checkout was refused');
    expect(planned.report).toMatchObject({
      ok: true,
      dryRun: true,
      target: next,
      targetRef: 'origin/work',
      // Both commits' versions were read, the unfetched one's too, and they are the same.
      upgrading: { status: 'read', pages: [] },
    });
    expect(planned.report.steps.find(step => step.name === 'fast-forward')).toMatchObject({
      status: 'planned',
      summary: 'git merge --ff-only origin/work',
    });
    expect(planned.home).toEqual([]);
    expect(state(checkout)).toEqual(before);

    // Someone rewrites the upstream: its commit is one this checkout does not have.
    // Off the checkout's parent, so the checkout's HEAD is not its ancestor.
    git(other, 'checkout', '--quiet', '-B', 'work', 'origin/work~2');
    git(other, 'commit', '--quiet', '--allow-empty', '-m', 'diverged');
    git(other, 'push', '--quiet', '--force', 'origin', 'work');
    const diverged = git(other, 'rev-parse', 'HEAD');
    const refused = update(checkout, []);
    expect(refused.status).toBe(1);
    expect(refused.report.ok).toBe(false);
    expect(refused.report.message).toContain('origin/work is not a fast-forward');
    expect(refused.home).toEqual([]);
    expect(state(checkout)).toEqual(before);
    expect(spawnSync('git', ['cat-file', '-e', diverged], { cwd: checkout }).status).not.toBe(0);

    const elsewhere = update(checkout, ['--dry-run'], {}, realpathSync(tempDir()));
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.report.message).toContain(`cd ${checkout}`);
    expect(elsewhere.home).toEqual([]);

    // A store that cannot open: the Docker refusal must not reach it.
    const docker = update(checkout, [], {
      ARCHON_INSTALL_KIND: 'docker',
      DATABASE_URL: `postgresql://nobody@localhost/none?host=${join(root, 'no-socket')}`,
    });
    expect(docker.status).toBe(1);
    // The network is refused here: the lookup fails and the commands still come.
    expect(docker.report).toEqual(
      refusal('docker', {
        status: 'unavailable',
        reason: expect.stringContaining('Test network guard'),
      })
    );
    expect(docker.home).toEqual([]);
    expect(state(checkout)).toEqual(before);
  }, 60_000);
});

describe('live runs', () => {
  const hold: Hold = {
    id: 'install',
    target: { scope: 'install' },
    setBy: 'owner',
    setAt: '2026-12-09T10:00:00.000Z',
    reason: null,
    setId: 'set-1',
    until: null,
  };
  const queued: HeldStart = {
    kind: 'queued',
    startId: 'queued-run',
    requestId: 'queued-run',
    hostId: 'host',
    resource: 'pool',
    workflow: 'stage',
    queuedAt: '2026-12-09T10:00:00.000Z',
    holds: [hold],
  };

  it('does not count a queued start or a hand start a hold keeps as live', async () => {
    const runs = {
      running: [{ id: 'running-run' }],
      pending: [
        { id: 'queued-run', item_id: null },
        { id: 'hand-run', item_id: 'held-item' },
        { id: 'starting-run', item_id: null },
      ],
      paused: [{ id: 'paused-run' }],
    };
    const host = {
      deps: {
        store: {
          listHolds: async () => ({ holds: [hold], allows: [] }),
          listWorkflowRuns: async ({ status }: { status?: string[] } = {}) => ({
            runs: (status ?? []).flatMap(name => runs[name as keyof typeof runs] ?? []),
          }),
          // The queued start has its request; the other pending runs have none.
          getResourceStartRequest: async (id: string) => (id === 'queued-run' ? {} : null),
          // Only the hand start's item is held.
          holdsKeeping: async ({ itemId }: { itemId: string | null }) =>
            itemId === 'held-item' ? [hold] : [],
          listHeldStarts: async () => [queued],
        },
      },
      // Only the store reads `listLiveRuns` makes.
    } as unknown as WorkflowHost;
    expect(await listLiveRuns(host)).toEqual({
      live: ['running-run', 'starting-run'],
      paused: 1,
    });
  });
});

describe('the processes the update names', () => {
  it('names the serve this home records, by its pid and port', () => {
    const home = tempDir();
    const saved = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = home;
    try {
      expect(readServices()).toEqual([]);
      writeServerRecord({
        pid: process.pid,
        port: 3090,
        host: '127.0.0.1',
        version: 'dev',
        startedAt: new Date().toISOString(),
        storeId: 'store',
      });
      expect(readServices()).toEqual([{ kind: 'serve', pid: process.pid, port: 3090 }]);
    } finally {
      if (saved === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = saved;
    }
  });
});

describe('the update flags', () => {
  it('put the backup beside the home by default, so deleting the home keeps it', () => {
    const home = join(tmpdir(), 'install', '.archon');
    expect(parseUpdateFlags({}, home).backupDir).toBe(join(tmpdir(), 'install', '.archon-backups'));
    expect(parseUpdateFlags({}, `${home}/`).backupDir).toBe(
      join(tmpdir(), 'install', '.archon-backups')
    );
  });
});

describe('the update backup', () => {
  it('backs up through the backup operation, beside the home by default, with a checked copy', async () => {
    const home = join(tempDir(), '.archon');
    mkdirSync(home);
    writeFileSync(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
    const db = new Database(join(home, 'archon.db'));
    db.run('PRAGMA journal_mode = WAL');
    db.run("CREATE TABLE runs (id TEXT); INSERT INTO runs VALUES ('r1')");
    const keys = [
      'ARCHON_HOME',
      'DATABASE_URL',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_APP_PRIVATE_KEY_PATH',
    ];
    const saved = keys.map(key => process.env[key]);
    Object.assign(process.env, {
      ARCHON_HOME: home,
      DATABASE_URL: '',
      GITHUB_APP_PRIVATE_KEY: '',
      GITHUB_APP_PRIVATE_KEY_PATH: '',
    });
    try {
      const dir = parseUpdateFlags({}, home).backupDir;
      const outcome = await backupHome(dir);
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      expect(dirname(outcome.result.path)).toBe(dir);
      expect(outcome.result.database.quickCheck).toBe('ok');
      expect(readFileSync(join(outcome.result.path, 'files', 'config.yaml'), 'utf8')).toBe(
        'defaultAssistant: claude\n'
      );
      const copy = new Database(join(outcome.result.path, 'archon.db'), { readonly: true });
      expect(copy.query('SELECT id FROM runs').values()).toEqual([['r1']]);
      copy.close();
      expect(existsSync(join(outcome.result.path, 'manifest.json'))).toBe(true);
    } finally {
      db.close();
      keys.forEach((key, index) => {
        const value = saved[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
  });
});

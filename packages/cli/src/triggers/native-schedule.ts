/**
 * Native schedules: a timer the operating system owns that runs one Archon command at an
 * interval, as the installing user, with exactly `ARCHON_HOME` and the installing shell's
 * `PATH`, and a keyed job's launch key. Ownership, idempotency, rollback and status are decided here once; each backend
 * only renders its scheduler's files, reads them back for `trigger check`, and drives its
 * scheduler's CLI.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { archonHomeIdentity } from '@archon/paths/home-identity';
import { shellWord } from '@archon/paths/shell-word';
import { launchdBackend } from './native-schedule-launchd';
import { systemdBackend } from './native-schedule-systemd';
import { taskSchedulerBackend } from './native-schedule-task-scheduler';
import { LABEL_PREFIX, scheduleLogPath } from '../utils/background-log';

/**
 * The environment variable a keyed job's definition sets to its launch key, so a process can
 * tell it was started by that definition: a hand-started copy of its command lacks it.
 */
export const SCHEDULE_KEY_ENV = 'ARCHON_SCHEDULE_KEY';

export interface NativeScheduleConfig {
  id: string;
  programArguments: readonly [string, ...string[]];
  workingDirectory: string;
  archonHome: string;
  /** The installing shell's PATH; a scheduler's default PATH lacks bun, gh, and provider CLIs. */
  path: string;
  schedule: {
    intervalSeconds: number;
    /** Also run when the scheduler loads the job: at install and at each login. */
    runAtLoad: boolean;
  };
  /** 'log' appends stdout and stderr to the job's log file; 'discard' drops them. */
  output: 'log' | 'discard';
  /**
   * Whether the definition carries a launch key (`ScheduledJob.key`) in its environment, as
   * `SCHEDULE_KEY_ENV`. An unkeyed job's definition has none.
   */
  keyed: boolean;
  /**
   * launchd only: start the command itself, without the launcher in front that keeps an update
   * from costing a run. Only the wake job sets it (`workflowWakeScheduleConfig` says why).
   */
  withoutLauncher?: true;
  /** The commands a refused reinstall tells the operator to run, in order; not part of the job. */
  removeCommand: string;
  installCommand: string;
}

/** What status and remove need: they work from a file that no longer has a schedule. */
export type NativeScheduleTarget = Pick<NativeScheduleConfig, 'id' | 'archonHome'>;

/** A validated configuration with the names every backend derives from it. */
export interface ScheduledJob extends NativeScheduleConfig {
  label: string;
  log: string;
  /**
   * A keyed job's launch key: its label and a digest of everything the definition makes the
   * scheduler run. Deterministic, so an identical definition renders identical files and
   * install stays idempotent, while any change to the definition gives it another key.
   */
  key?: string;
}

/**
 * The executable the job runs, from its recorded command; `null` when that file is missing or
 * unreadable. `executableMissing`: it no longer exists, so the scheduler cannot start the job,
 * as when it was installed by a versioned path an upgrade deleted.
 */
export type ScheduledExecutable =
  | { executable: null; executableMissing: false }
  | { executable: string; executableMissing: boolean };

/**
 * What the scheduler knows of the job's last start: the job runs now, its command never ran
 * (`refused`), it ran and ended (`exited`), or it was started and nothing shows how it ended
 * (`unrecorded`). It says nothing of what the job achieved: a job
 * that exits 0 can still have failed at its work, which only its own record tells.
 */
export type LastStart =
  | { state: 'running' }
  | {
      state: 'refused';
      reason: string;
      /** The command that starts the job again, where that alone can help. */
      startAgain?: string;
      at?: string;
    }
  /** `code` is null for a job that was killed or stopped; `reason` then says how. */
  | { state: 'exited'; code: number | null; reason?: string; at?: string }
  | { state: 'unrecorded'; reason: string; at?: string };

/** What the scheduler says about a job it has loaded. */
export interface LoadedJob {
  /** Absent when the scheduler does not know, such as before the first start after a reboot. */
  lastStart?: LastStart;
}

export type NativeScheduleStatus = ScheduledExecutable &
  LoadedJob & {
    /** The job's definition file: the plist, the `.timer` unit, or the task XML. */
    path: string;
    /** The scheduler has the job loaded and will fire it. */
    registered: boolean;
    log: string;
    /** The log's last write; `null` until the job has written to it. */
    lastRunAt: string | null;
    /** The interval the definition file holds; `null` when it is not a file Archon wrote. */
    intervalSeconds: number | null;
  };

/** Runs a scheduler command and returns its stdout; rejects when it exits non-zero. */
export type RunCommand = (executable: string, args: readonly string[]) => Promise<string>;

export interface NativeScheduleOptions {
  platform?: NodeJS.Platform;
  runCommand?: RunCommand;
  /** launchd: the user whose GUI domain loads the job. */
  uid?: number;
  launchAgentsDirectory?: string;
  systemdUserDirectory?: string;
  /** Task Scheduler: the principal the task runs as. */
  windowsUserId?: string;
  /** Task Scheduler: the archon command whose `--internal-schedule-launch` the task runs. */
  windowsLauncher?: readonly [string, ...string[]];
}

export interface OwnedFile {
  path: string;
  contents: string | Buffer;
}

/** What a job's command is, read back from the file a backend rendered it into. */
export interface InstalledJob {
  archonHome: string;
  programArguments: string[];
  /** The PATH the job runs with; absent from a job installed before PATH was recorded. */
  path?: string;
  /** The launch key, on a keyed job. */
  key?: string;
}

/** One installed job, as its files on disk say; `unreadable` when the file is not one a backend wrote. */
export type InstalledSchedule = {
  label: string;
  /** The file the job's command was read from. */
  definition: string;
  /** How to take the job off the scheduler and delete its files by hand. */
  removeByHand: string;
} & (InstalledJob | { unreadable: string });

export interface ScheduleBackend {
  /** The scheduler's name in the unsupported-host answer. */
  scheduler: string;
  /** Every file the job owns; the first is its definition. */
  filePaths(label: string): readonly [string, ...string[]];
  /** The owned file that records the job's command and ARCHON_HOME, and how to read it back. */
  recorded: { path(label: string): string; read(contents: string): InstalledJob | undefined };
  /** The owned file that records the job's interval in seconds, and how to read it back. */
  interval: { path(label: string): string; read(contents: Buffer): number | undefined };
  /** The same paths as `filePaths`, in order. Throws for a job the scheduler cannot express. */
  render(job: ScheduledJob): OwnedFile[];
  /** Install only: throws when the scheduler cannot be reached on this host. */
  probe?(): Promise<void>;
  /** The job as the scheduler reports it; `undefined` when it has not loaded it. */
  loaded(label: string): Promise<LoadedJob | undefined>;
  register(job: ScheduledJob): Promise<void>;
  /** A no-op for a job the scheduler has not loaded. */
  unregister(label: string): Promise<void>;
  /** Remove only, after the files are deleted. */
  afterRemove?(): Promise<void>;
  /**
   * Every job under the Archon prefix whose files are on disk, read back from what `render`
   * wrote. Reads files only; it never asks the scheduler.
   */
  installed(): Promise<InstalledSchedule[]>;
}

/** No backend can install a timer here; the message says what to schedule by hand when it can. */
export class NativeScheduleUnsupportedError extends Error {
  override name = 'NativeScheduleUnsupportedError';
}

const execFileAsync = promisify(execFile);
const OWNED_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function scheduleLabel(id: string): string {
  if (!OWNED_ID.test(id)) {
    throw new Error(
      'Native schedule id must start and end with a letter or digit and contain only letters, digits, dots, underscores, or hyphens'
    );
  }
  return `${LABEL_PREFIX}${id}`;
}

/** The id `scheduleLabel` made `label` from, so a listed job is removed by what was listed. */
export function scheduleId(label: string): string {
  if (!label.startsWith(LABEL_PREFIX))
    throw new Error(`'${label}' is not a native schedule label Archon wrote`);
  return label.slice(LABEL_PREFIX.length);
}

/** Validates against the target platform's path rules, so Windows jobs validate anywhere. */
export function scheduledJob(
  config: NativeScheduleConfig,
  platform: NodeJS.Platform = process.platform
): ScheduledJob {
  const label = scheduleLabel(config.id);
  const { isAbsolute } = platform === 'win32' ? win32 : posix;
  for (const [name, value] of [
    ['executable', config.programArguments[0]],
    ['working directory', config.workingDirectory],
    ['ARCHON_HOME', config.archonHome],
  ] as const) {
    if (!isAbsolute(value)) throw new Error(`Native schedule ${name} must be an absolute path`);
  }
  if (config.path.length === 0) throw new Error('Native schedule PATH must not be empty');
  if (config.programArguments.some(argument => argument.length === 0)) {
    throw new Error('Native schedule program arguments must not be empty');
  }
  if (
    !Number.isSafeInteger(config.schedule.intervalSeconds) ||
    config.schedule.intervalSeconds <= 0
  ) {
    throw new Error('Native schedule intervalSeconds must be a positive integer');
  }
  const key = config.keyed
    ? `${label}:${createHash('sha256')
        .update(
          JSON.stringify([
            config.programArguments,
            config.workingDirectory,
            config.archonHome,
            config.path,
            config.schedule.intervalSeconds,
            config.schedule.runAtLoad,
            config.output,
          ])
        )
        .digest('hex')
        .slice(0, 32)}`
    : undefined;
  return {
    ...config,
    label,
    log: scheduleLogPath(config.archonHome, label, platform),
    ...(key === undefined ? {} : { key }),
  };
}

/**
 * The environment a native schedule starts its job with: `ARCHON_HOME`, the installing shell's
 * `PATH`, and a keyed job's launch key as `SCHEDULE_KEY_ENV`. Each backend renders its
 * scheduler's form of this one map, and the home backup schedule's install check builds the
 * job's environment from it, so what a job runs with is declared once.
 */
export function scheduledJobEnvironment(
  job: Pick<ScheduledJob, 'archonHome' | 'path' | 'key'>
): Record<string, string> {
  return {
    ARCHON_HOME: job.archonHome,
    PATH: job.path,
    ...(job.key === undefined ? {} : { [SCHEDULE_KEY_ENV]: job.key }),
  };
}

function defaultRunCommand(): RunCommand {
  return async (executable, args) => (await execFileAsync(executable, [...args])).stdout;
}

function backendFor(
  platform: NodeJS.Platform,
  archonHome: string,
  options: NativeScheduleOptions
): ScheduleBackend | undefined {
  const run = options.runCommand ?? defaultRunCommand();
  if (platform === 'darwin') return launchdBackend(run, options);
  if (platform === 'linux') return systemdBackend(run, options);
  if (platform === 'win32') return taskSchedulerBackend(run, archonHome, options);
  return undefined;
}

function requireBackend(target: NativeScheduleTarget, options: NativeScheduleOptions) {
  const platform = options.platform ?? process.platform;
  const backend = backendFor(platform, target.archonHome, options);
  if (!backend) {
    throw new NativeScheduleUnsupportedError(
      `This host has no scheduler Archon can manage timers with (platform ${platform}).`
    );
  }
  return backend;
}

/** Only POSIX hosts reach this: every Windows host has Task Scheduler. */
function scheduleByHand(
  job: ScheduledJob,
  platform: NodeJS.Platform,
  reason: string
): NativeScheduleUnsupportedError {
  const word = (text: string) => shellWord(text, platform);
  const command = [
    `cd ${word(job.workingDirectory)} &&`,
    `ARCHON_HOME=${word(job.archonHome)}`,
    `PATH=${word(job.path)}`,
    ...job.programArguments.map(word),
  ].join(' ');
  return new NativeScheduleUnsupportedError(
    `This host has no scheduler Archon can install a timer with (${reason}). ` +
      `Schedule this command to run every ${String(job.schedule.intervalSeconds)} seconds as this user, by hand:\n  ${command}`
  );
}

/** The labels of the Archon jobs in `directory` whose file ends in `suffix`; none when it is missing. */
export async function installedLabels(directory: string, suffix: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter(name => name.startsWith(LABEL_PREFIX) && name.endsWith(suffix))
    .map(name => name.slice(0, -suffix.length))
    .sort();
}

/** Reads each job's definition with `read`; a file `read` cannot parse is kept, as unreadable. */
export async function readInstalled(
  labels: readonly string[],
  definition: (label: string) => string,
  read: (contents: string) => InstalledJob | undefined,
  removeByHand: (label: string) => string
): Promise<InstalledSchedule[]> {
  const installed: InstalledSchedule[] = [];
  for (const label of labels) {
    const path = definition(label);
    const contents = await readExisting(path);
    // Deleted between the listing and the read: nothing is installed under it any more.
    if (contents === undefined) continue;
    const job = read(contents.toString('utf8'));
    installed.push({
      label,
      definition: path,
      removeByHand: removeByHand(label),
      ...(job ?? { unreadable: `${path} is not a job definition Archon wrote` }),
    });
  }
  return installed;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The installed file at `path` differs from the one rendered now; install explains it.
 * `existing` holds the installed files the comparison read, so the refusal can name what the
 * installed job recorded without reading it again.
 */
class DifferentConfiguration extends Error {
  constructor(
    readonly path: string,
    readonly existing: ReadonlyMap<string, Buffer> = new Map()
  ) {
    super(`An existing native schedule file differs: ${path}`);
  }
}

/** A part of a job the refusal of a different one can name, with both values. */
interface DifferingPart {
  part: 'program arguments' | 'interval' | 'PATH' | 'ARCHON_HOME';
  installed: string;
  wanted: string;
}

/**
 * The parts of `job` that differ from what the installed files record, as the backend reads
 * them back. A part a file does not record, or that could not be read, is not compared.
 */
function differingParts(
  job: ScheduledJob,
  installed: InstalledJob | undefined,
  installedInterval: number | undefined
): DifferingPart[] {
  const parts: DifferingPart[] = [];
  const compare = (part: DifferingPart['part'], was: string | undefined, wanted: string): void => {
    if (was !== undefined && was !== wanted) parts.push({ part, installed: was, wanted });
  };
  compare(
    'program arguments',
    installed?.programArguments.join(' '),
    job.programArguments.join(' ')
  );
  compare(
    'interval',
    installedInterval === undefined ? undefined : `${installedInterval}s`,
    `${job.schedule.intervalSeconds}s`
  );
  compare('PATH', installed?.path, job.path);
  compare('ARCHON_HOME', installed?.archonHome, job.archonHome);
  return parts;
}

/** Install found another job under this one's id, and changed nothing. */
export class ScheduleDiffersError extends Error {
  override name = 'ScheduleDiffersError';
}

/**
 * The refusal of a job that differs from the installed one. It names the parts that differ,
 * and explains how PATH and ARCHON_HOME are recorded only when one of them is among them.
 * When no compared part differs (the files could not be read back, or differ elsewhere, such
 * as in a template an upgrade renders differently), it says it cannot tell rather than guess.
 */
function differentConfiguration(
  path: string,
  job: ScheduledJob,
  parts: DifferingPart[]
): ScheduleDiffersError {
  const environment = parts.some(({ part }) => part === 'PATH' || part === 'ARCHON_HOME');
  const cause =
    parts.length === 0
      ? 'Archon cannot tell which part differs: the installed files could not be read back, or they differ in a part it does not compare, such as one an upgrade renders differently. '
      : `It differs in ${parts.map(({ part, installed, wanted }) => `${part} (installed: ${installed}; this install: ${wanted})`).join(', ')}. `;
  const explanation = environment
    ? "The job records the installing shell's PATH and its ARCHON_HOME resolved to an absolute path, so a different PATH or an ARCHON_HOME that resolves to another path (a symlink rather than its target) changes it. So does a job an earlier release installed under a relative, trailing-slash, `//` or `..` spelling of ARCHON_HOME, which it recorded as spelled. "
    : '';
  return new ScheduleDiffersError(
    `Refusing to replace an existing native schedule with different configuration: ${path}. ${cause}${explanation}` +
      `Remove it (\`${job.removeCommand}\`), then install it again (\`${job.installCommand}\`)${environment ? ' from the shell whose PATH and ARCHON_HOME the job should use' : ''}.`
  );
}

async function readExisting(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** Exclusive create; `false` when an identical file got there first. */
async function createOwnedFile(file: OwnedFile): Promise<boolean> {
  const contents = Buffer.from(file.contents);
  const temporaryPath = `${file.path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, { flag: 'wx', mode: 0o600 });
  try {
    await link(temporaryPath, file.path);
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    if (!(await readFile(file.path)).equals(contents)) {
      throw new DifferentConfiguration(file.path);
    }
    return false;
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function unlinkAll(paths: readonly string[]): Promise<void> {
  await Promise.all(paths.map(path => unlink(path).catch(() => undefined)));
}

/**
 * Refuses before writing anything when an existing file differs, then creates the missing
 * ones. Returns the paths this call created, which are the only ones a rollback may delete.
 */
async function writeOwnedFiles(files: OwnedFile[]): Promise<string[]> {
  const missing: OwnedFile[] = [];
  const existing = new Map<string, Buffer>();
  for (const file of files) {
    const contents = await readExisting(file.path);
    if (contents === undefined) missing.push(file);
    else existing.set(file.path, contents);
  }
  const differs = files.find(
    file => existing.get(file.path)?.equals(Buffer.from(file.contents)) === false
  );
  if (differs) throw new DifferentConfiguration(differs.path, existing);
  const created: string[] = [];
  try {
    for (const file of missing) {
      if (await createOwnedFile(file)) created.push(file.path);
    }
  } catch (error) {
    await unlinkAll(created);
    throw error;
  }
  return created;
}

async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    if ((await readExisting(path)) !== undefined) found.push(path);
  }
  return found;
}

/**
 * The job and the files install would write, without touching the host: throws, as install
 * does, for a job this host's scheduler cannot express.
 */
function renderNativeSchedule(config: NativeScheduleConfig, options: NativeScheduleOptions) {
  const platform = options.platform ?? process.platform;
  const job = scheduledJob(config, platform);
  const backend = backendFor(platform, job.archonHome, options);
  if (!backend) throw scheduleByHand(job, platform, `platform ${platform}`);
  return { platform, job, backend, files: backend.render(job) };
}

/** Throws why install would refuse `config` before it reaches the scheduler; changes nothing. */
export function checkNativeSchedule(
  config: NativeScheduleConfig,
  options: NativeScheduleOptions = {}
): void {
  renderNativeSchedule(config, options);
}

/**
 * Idempotent: an identical, loaded job is left alone, an identical job the scheduler has not
 * loaded is loaded, and a different one is refused with the remove command.
 */
export async function installNativeSchedule(
  config: NativeScheduleConfig,
  options: NativeScheduleOptions = {}
): Promise<{ path: string; log: string }> {
  const { platform, job, backend, files } = renderNativeSchedule(config, options);
  if (backend.probe) {
    try {
      await backend.probe();
    } catch (error) {
      throw scheduleByHand(
        job,
        platform,
        `${backend.scheduler} is not reachable: ${errorMessage(error)}`
      );
    }
  }

  // Schedulers append to the log but do not create its directory.
  await mkdir(dirname(job.log), { recursive: true, mode: 0o700 });
  for (const file of files) await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
  let created: string[];
  try {
    created = await writeOwnedFiles(files);
  } catch (error) {
    if (!(error instanceof DifferentConfiguration)) throw error;
    const recorded = error.existing.get(backend.recorded.path(job.label));
    const interval = error.existing.get(backend.interval.path(job.label));
    const parts = differingParts(
      job,
      recorded && backend.recorded.read(recorded.toString('utf8')),
      interval && backend.interval.read(interval)
    );
    throw differentConfiguration(error.path, job, parts);
  }
  const result = { path: files[0].path, log: job.log };
  if (created.length === 0 && (await backend.loaded(job.label)) !== undefined) return result;

  try {
    await backend.register(job);
  } catch (error) {
    await unlinkAll(created);
    throw error;
  }
  return result;
}

/** `undefined` when none of the job's files exists. */
export async function inspectNativeSchedule(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): Promise<NativeScheduleStatus | undefined> {
  return (await inspectInstalledSchedule(target, options))?.status;
}

/**
 * The job as `inspectNativeSchedule` reports it, with what its recorded definition says
 * (`job`, `undefined` when that file is missing or is not one Archon wrote), read once.
 */
export async function inspectInstalledSchedule(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): Promise<{ status: NativeScheduleStatus; job: InstalledJob | undefined } | undefined> {
  const backend = requireBackend(target, options);
  const label = scheduleLabel(target.id);
  const paths = backend.filePaths(label);
  if ((await existingPaths(paths)).length === 0) return undefined;
  const log = scheduleLogPath(target.archonHome, label);
  let lastRunAt: string | null = null;
  try {
    lastRunAt = (await stat(log)).mtime.toISOString();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const job = await recordedJob(backend, label);
  const executable = job?.programArguments[0];
  const loaded = await backend.loaded(label);
  return {
    status: {
      path: paths[0],
      registered: loaded !== undefined,
      ...(loaded?.lastStart ? { lastStart: loaded.lastStart } : {}),
      log,
      lastRunAt,
      intervalSeconds: (await installedScheduleInterval(target, options)) ?? null,
      ...(executable
        ? { executable, executableMissing: !(await pathExists(executable)) }
        : { executable: null, executableMissing: false }),
    },
    job,
  };
}

async function recordedJob(
  backend: ScheduleBackend,
  label: string
): Promise<InstalledJob | undefined> {
  const recorded = await readExisting(backend.recorded.path(label));
  return recorded && backend.recorded.read(recorded.toString('utf8'));
}

/** The launch key the installed definition of `target` carries; undefined when it has none. */
export async function installedScheduleKey(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): Promise<string | undefined> {
  return (await recordedJob(requireBackend(target, options), scheduleLabel(target.id)))?.key;
}

/** ENOENT and ENOTDIR mean the path is gone; any other failure is not an answer. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * The file that defines the job, whether or not it exists, without asking the scheduler;
 * `undefined` on a host Archon has no scheduler for.
 */
export function nativeScheduleDefinition(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): string | undefined {
  const backend = backendFor(options.platform ?? process.platform, target.archonHome, options);
  return backend?.filePaths(scheduleLabel(target.id))[0];
}

/** The interval an installed job fires at, as its scheduler's files record it; undefined when unreadable. */
export async function installedScheduleInterval(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): Promise<number | undefined> {
  const { interval } = requireBackend(target, options);
  const contents = await readExisting(interval.path(scheduleLabel(target.id)));
  return contents === undefined ? undefined : interval.read(contents);
}

/** Removes the job and the files install created; keeps the log. `false` when not installed. */
export async function removeNativeSchedule(
  target: NativeScheduleTarget,
  options: NativeScheduleOptions = {}
): Promise<boolean> {
  const backend = requireBackend(target, options);
  const label = scheduleLabel(target.id);
  const existing = await existingPaths(backend.filePaths(label));
  if (existing.length === 0) return false;
  await backend.unregister(label);
  for (const path of existing) await unlink(path);
  await backend.afterRemove?.();
  return true;
}

/**
 * Replaces the installed job `target` with `config`'s, which may have another id. When the
 * install fails, the old job's files are put back, unloaded, so the job stays listed: a
 * later replace finds it again, rather than a timer that is simply gone.
 */
export async function replaceNativeSchedule(
  target: NativeScheduleTarget,
  config: NativeScheduleConfig,
  options: NativeScheduleOptions = {}
): Promise<void> {
  const backend = requireBackend(target, options);
  const label = scheduleLabel(target.id);
  const old: [string, Buffer][] = [];
  for (const path of backend.filePaths(label)) {
    const contents = await readExisting(path);
    if (contents !== undefined) old.push([path, contents]);
  }
  // The removal and the install are one step to recover from: a failure anywhere after the
  // old job starts going puts its files back.
  try {
    if (old.length > 0) {
      await backend.unregister(label);
      for (const [path] of old) await unlink(path);
    }
    // No `afterRemove`: registering the new job reloads the scheduler itself.
    await installNativeSchedule(config, options);
  } catch (error) {
    for (const [path, contents] of old) await writeFile(path, contents, { mode: 0o600 });
    throw new Error(
      `${errorMessage(error)} The timer it replaces is unloaded and its files are kept, so running the same command again replaces it.`,
      { cause: error }
    );
  }
}

/**
 * The jobs installed for `archonHome`, read from their files, plus any Archon job file that
 * cannot be read, whose home is unknown. None on a platform Archon has no scheduler for:
 * nothing can be installed there.
 */
export async function listNativeSchedules(
  archonHome: string,
  options: NativeScheduleOptions = {}
): Promise<InstalledSchedule[]> {
  const platform = options.platform ?? process.platform;
  const backend = backendFor(platform, archonHome, options);
  if (!backend) return [];
  // A job records ARCHON_HOME as resolved when it was installed (earlier releases recorded it as spelled), so
  // another path to the same home (a symlink) is the same install: compare identities, not text.
  const home = archonHomeIdentity(archonHome);
  const installed: InstalledSchedule[] = [];
  for (const entry of await backend.installed())
    if (!('archonHome' in entry) || archonHomeIdentity(entry.archonHome) === home)
      installed.push(entry);
  return installed;
}

/**
 * What `archon trigger check` reads for the bindings without `on`: each such file in the
 * triggers directory, and the config file of each installed `trigger fire` timer of this
 * ARCHON_HOME, wherever it lives. It reads only, and checks each binding by the validation
 * a start of it runs. A timer whose file has no `schedule` is a problem of its own.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  selectStartedWorkflow,
  startedWorkflowInputProblems,
  type SuppliedAtStart,
} from '@archon/core/workflows/binding-workflow';
import { unregisteredCheckout } from '@archon/core/workflows/attention-rules';
import { fireConfig } from '@archon/core/workflows/fire-binding';
import { getTriggersPath, type OnBindingFile } from '@archon/core/workflows/run-ended';
import { readTriggerJson } from '@archon/core/workflows/trigger-files';
import type { TriggerConfig } from '@archon/workflows/schemas/resource-start';
import { type BindingCheck, missingCheckout } from '@archon/core/workflows/binding-acceptance';
import {
  discoverBindingWorkflows,
  type BindingDefinitionsDeps,
} from '@archon/core/workflows/definition-source';
import { installedTimers } from './installed-timers';
import type { InstalledSchedule, NativeScheduleOptions } from './native-schedule';

/** One binding without `on`, as `trigger check` lists it; null where the file cannot say. */
export interface CheckedFireBinding {
  file: string;
  sourceInstanceId: string | null;
  bindingId: string | null;
  hostId: string | null;
  workflowName: string | null;
  cwd: string | null;
  schedule: TriggerConfig['schedule'] | null;
  clock: TriggerConfig['clock'] | null;
  attention: TriggerConfig['attention'] | null;
  /**
   * The definition file of the installed job that fires this file, or null when none does. A job
   * that fires a file without `schedule` is named in an entry of its own, not in the file's.
   */
  timer: string | null;
  problems: string[];
  /**
   * With problems, what fixes this file: for a file in the triggers directory the command a
   * binding with `on` gets, for a readable timer config elsewhere fixing it or removing its
   * timer, and for a problem with a remedy of its own (an unreadable remote, an unknown run-as
   * user, a timer whose file has no `schedule`) that remedy. A config that is gone or does not
   * read names its fix in its problem.
   */
  fix?: string;
}

/**
 * A file in the triggers directory or a timer's config: its binding, or what is wrong with it or
 * its timer, and its fix. A problem has `config` when the file reads and only its timer is wrong.
 */
type FireBindingFile = { file: string; timer: string | null; fix?: string } & (
  | { config: TriggerConfig }
  | { problem: string; config?: TriggerConfig }
);

function readFireConfig(json: unknown): { config: TriggerConfig } | { problem: string } {
  try {
    return { config: fireConfig(json) };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

/**
 * The files without `on` in the triggers directory, but those of `unread`, which `trigger check`
 * lists by themselves: a file that does not parse or cannot be opened, which may be of any form,
 * and one with `clock` or `attention` that does not read.
 */
async function readDirectoryBindings(unread: ReadonlySet<string>): Promise<FireBindingFile[]> {
  return (await readTriggerJson(getTriggersPath())).flatMap(({ file, value, fix }) =>
    unread.has(file) || (value !== null && typeof value === 'object' && 'on' in value)
      ? []
      : [{ file: resolve(file), timer: null, fix, ...readFireConfig(value) }]
  );
}

/** Why every tick of a timer fails when its config file cannot be read as a binding. */
function brokenTimer(job: InstalledSchedule, configPath: string, why: string): string {
  return `timer ${job.definition} runs trigger fire on ${configPath}, which ${why}; every tick fails. Restore the file, or remove the timer by hand: ${job.removeByHand}`;
}

/** A timer's config file, read as `trigger fire` reads it at each tick. */
async function readTimerConfig(
  job: InstalledSchedule,
  configPath: string
): Promise<FireBindingFile> {
  const broken = (why: string) => ({
    file: configPath,
    timer: job.definition,
    problem: brokenTimer(job, configPath, why),
  });
  let json: unknown;
  try {
    json = JSON.parse(await readFile(configPath, 'utf8')) as unknown;
  } catch (error) {
    return broken(
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'is missing'
        : `is not readable JSON: ${(error as Error).message}`
    );
  }
  const read = readFireConfig(json);
  // A config outside the triggers directory is no registration `trigger remove` reaches: it
  // is fixed in place, or its timer is removed.
  return 'problem' in read
    ? broken(`is invalid: ${read.problem}`)
    : {
        file: configPath,
        timer: job.definition,
        fix: `fix ${configPath}, or remove its timer by hand: ${job.removeByHand}`,
        ...read,
      };
}

/** An installed timer whose file has no `schedule`: it fires the file until it is removed. */
function leftoverTimer(
  job: InstalledSchedule,
  file: string,
  config: TriggerConfig
): FireBindingFile {
  const form = (['clock', 'attention', 'on'] as const).find(key => config[key] !== undefined);
  return {
    file,
    timer: job.definition,
    config,
    problem: `timer ${job.definition} still fires ${file}${form ? ` besides its \`${form}\`` : ''}, but the file has no \`schedule\``,
    fix: `remove the timer by hand: ${job.removeByHand}`,
  };
}

/**
 * The directory's bindings, then each installed timer's config not already among them, then each
 * timer whose file has no `schedule`, apart from that file's own entry.
 */
async function readFireBindingFiles(
  schedules: NativeScheduleOptions,
  unread: ReadonlySet<string>
): Promise<FireBindingFile[]> {
  const files = await readDirectoryBindings(unread);
  // Kept apart, so that a second job on the same file does not find the first one's entry.
  const leftover: FireBindingFile[] = [];
  for (const { job, configPath } of await installedTimers(schedules)) {
    if (configPath === null) {
      files.push({
        file: job.definition,
        timer: job.definition,
        problem: `${job.unreadable}, so check cannot tell what it runs. Fix it, or remove the job by hand: ${job.removeByHand}`,
      });
      continue;
    }
    const listed = files.find(entry => entry.file === configPath);
    const fired = listed ?? (await readTimerConfig(job, configPath));
    if (!('problem' in fired) && fired.config.schedule === undefined)
      leftover.push(leftoverTimer(job, configPath, fired.config));
    else if (!listed) files.push(fired);
    else {
      listed.timer = job.definition;
      if ('problem' in listed)
        listed.problem = brokenTimer(job, configPath, `is invalid: ${listed.problem}`);
    }
  }
  return [...files, ...leftover];
}

async function fireBindingCheck(
  deps: BindingDefinitionsDeps,
  file: OnBindingFile,
  config: TriggerConfig
): Promise<BindingCheck> {
  const { launch } = file.binding;
  const missing = await missingCheckout(file, deps.isKnownUser);
  if (missing !== null) return missing;
  if (config.attention !== undefined && (await deps.projectOf(launch.cwd)) === null) {
    const { problem, fix } = unregisteredCheckout(launch.cwd);
    return { problems: [problem], fix };
  }
  // The definitions a start would read, as the run-ended and asks-settled checks judge them.
  const read = await discoverBindingWorkflows(file, deps);
  if ('refused' in read) return read.refused;
  return {
    problems: startedWorkflowInputProblems(
      selectStartedWorkflow(launch, read.discovered),
      launch.inputs,
      suppliedAtStart(config)
    ),
  };
}

/** What a start of `config` brings beside its own inputs. */
function suppliedAtStart({ clock, attention, schedule }: TriggerConfig): SuppliedAtStart {
  const watched = clock ?? attention;
  if (watched !== undefined) return { mapped: watched.input === undefined ? [] : [watched.input] };
  return schedule !== undefined ? { mapped: [] } : 'at-fire';
}

/**
 * Every binding without `on`, checked as a start of it would be. A timer's job runs
 * `trigger fire` alone, with no `--inputs`, so a file with `schedule` must supply every
 * required input itself, and so must one with `clock` or `attention`, but for the input
 * that receives the scheduled time or the changes; a fire-only file may leave one to `--inputs`.
 * `readable` is each binding that could be read, for the reports that read what it starts.
 */
export async function checkFireBindings(
  deps: BindingDefinitionsDeps,
  schedules: NativeScheduleOptions,
  unread: ReadonlySet<string>
): Promise<{ checked: CheckedFireBinding[]; readable: OnBindingFile[] }> {
  const checked: CheckedFireBinding[] = [];
  const readable: OnBindingFile[] = [];
  for (const entry of await readFireBindingFiles(schedules, unread)) {
    const { config } = entry;
    const listed = {
      file: entry.file,
      sourceInstanceId: config?.sourceInstanceId ?? null,
      bindingId: config?.binding.bindingId ?? null,
      hostId: config?.binding.hostId ?? null,
      workflowName: config?.binding.launch.workflowName ?? null,
      cwd: config?.binding.launch.cwd ?? null,
      schedule: config?.schedule ?? null,
      clock: config?.clock ?? null,
      attention: config?.attention ?? null,
      timer: entry.timer,
    };
    const fixed = ({ problems, fix = entry.fix }: BindingCheck): BindingCheck =>
      problems.length > 0 && fix !== undefined ? { problems, fix } : { problems };
    if ('problem' in entry) {
      checked.push({ ...listed, ...fixed({ problems: [entry.problem] }) });
      continue;
    }
    const { sourceInstanceId, binding, pack } = entry.config;
    const file = { file: entry.file, sourceInstanceId, binding, ...(pack && { pack }) };
    readable.push(file);
    checked.push({
      ...listed,
      ...fixed(await fireBindingCheck(deps, file, entry.config)),
    });
  }
  return { checked, readable };
}

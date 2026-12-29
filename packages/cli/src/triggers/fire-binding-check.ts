/**
 * What `archon trigger check` reads for the bindings without `on`: each such file in the
 * triggers directory, and the config file of each installed `trigger fire` timer of this
 * ARCHON_HOME, wherever it lives. It reads only, and checks each binding by the validation
 * a start of it runs.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getArchonHome } from '@archon/paths';
import {
  selectStartedWorkflow,
  startedWorkflowInputProblems,
  type SuppliedAtStart,
} from '@archon/core/workflows/binding-workflow';
import {
  assertKnownRunAsUser,
  fireConfig,
  FireRefusedError,
} from '@archon/core/workflows/fire-binding';
import { getTriggersPath, type OnBindingFile } from '@archon/core/workflows/run-ended';
import { readTriggerJson } from '@archon/core/workflows/trigger-files';
import type { TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  discoverBindingWorkflows,
  type BindingCheck,
  type BindingDefinitionsDeps,
} from '@archon/core/workflows/definition-source';
import {
  listNativeSchedules,
  type InstalledSchedule,
  type NativeScheduleOptions,
} from './native-schedule';
import { timerConfigPath } from './timer-job';

type UsersReader = Parameters<typeof assertKnownRunAsUser>[0]['records']['users'];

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
  /** The installed job that fires this file: its definition file, or null when none does. */
  timer: string | null;
  problems: string[];
  /**
   * With problems, what fixes this file: for a file in the triggers directory the command a
   * binding with `on` gets, for a readable timer config elsewhere fixing it or removing its
   * timer, and for a base whose remote could not be read what restores the read. A config
   * that is gone or does not read names its fix in its problem.
   */
  fix?: string;
}

/** A file in the triggers directory or a timer's config: its binding or why it has none, and its fix. */
type FireBindingFile = { file: string; timer: string | null; fix?: string } & (
  | { config: TriggerConfig }
  | { problem: string }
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
 * and one with `clock` that does not read.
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

/** The directory's bindings, then each installed timer's config not already among them. */
async function readFireBindingFiles(
  schedules: NativeScheduleOptions,
  unread: ReadonlySet<string>
): Promise<FireBindingFile[]> {
  const files = await readDirectoryBindings(unread);
  for (const job of await listNativeSchedules(getArchonHome(), schedules)) {
    if ('unreadable' in job) {
      files.push({
        file: job.definition,
        timer: job.definition,
        problem: `${job.unreadable}, so check cannot tell what it runs. Fix it, or remove the job by hand: ${job.removeByHand}`,
      });
      continue;
    }
    const configPath = timerConfigPath(job.programArguments);
    // Not a trigger timer: another native job of this install (wake, isolation cleanup, home backup).
    if (configPath === undefined) continue;
    const listed = files.find(entry => entry.file === configPath);
    if (!listed) files.push(await readTimerConfig(job, configPath));
    else {
      listed.timer = job.definition;
      if ('problem' in listed)
        listed.problem = brokenTimer(job, configPath, `is invalid: ${listed.problem}`);
    }
  }
  return files;
}

async function fireBindingCheck(
  deps: BindingDefinitionsDeps,
  config: TriggerConfig,
  supplied: SuppliedAtStart
): Promise<BindingCheck> {
  const { launch } = config.binding;
  if (!existsSync(launch.cwd))
    return {
      problems: [
        `binding.launch.cwd '${launch.cwd}' does not exist, so this binding never starts; fix the path or remove the file`,
      ],
    };
  // The definitions a start would read, as the run-ended and asks-settled checks judge them.
  const read = await discoverBindingWorkflows(config.binding, deps);
  if ('refused' in read) return read.refused;
  return {
    problems: startedWorkflowInputProblems(
      selectStartedWorkflow(launch, read.discovered),
      launch.inputs,
      supplied
    ),
  };
}

/** What a start of `config` brings beside its own inputs, when `installed` says a timer fires it. */
function suppliedAtStart({ clock, schedule }: TriggerConfig, installed: boolean): SuppliedAtStart {
  if (clock !== undefined) return { mapped: clock.input === undefined ? [] : [clock.input] };
  return schedule !== undefined || installed ? { mapped: [] } : 'at-fire';
}

/**
 * Why no clock time of the binding can be recorded: a refusal nobody sees, since no person or job
 * fires it. A start of any other form reports it to whoever fires.
 */
async function clockProblems(users: UsersReader, config: TriggerConfig): Promise<string[]> {
  if (config.clock === undefined) return [];
  return assertKnownRunAsUser({ records: { users } }, config).then(
    () => [],
    (error: unknown) => {
      if (error instanceof FireRefusedError) return [error.message];
      throw error;
    }
  );
}

/**
 * Every binding without `on`, checked as a start of it would be. A timer's job runs
 * `trigger fire` alone, with no `--inputs`, so a timer, or a file with `schedule`,
 * must supply every required input itself, and so must one with `clock`, but for the input that
 * receives the scheduled time; a fire-only file may leave one to `--inputs`.
 * `readable` is each binding that could be read, for the reports that read what it starts.
 */
export async function checkFireBindings(
  deps: BindingDefinitionsDeps,
  schedules: NativeScheduleOptions,
  { unread, users }: { unread: ReadonlySet<string>; users: UsersReader }
): Promise<{ checked: CheckedFireBinding[]; readable: OnBindingFile[] }> {
  const checked: CheckedFireBinding[] = [];
  const readable: OnBindingFile[] = [];
  for (const entry of await readFireBindingFiles(schedules, unread)) {
    const base = { file: entry.file, timer: entry.timer };
    const fixed = ({ problems, fix = entry.fix }: BindingCheck): BindingCheck =>
      problems.length > 0 && fix !== undefined ? { problems, fix } : { problems };
    if ('problem' in entry) {
      checked.push({
        ...base,
        sourceInstanceId: null,
        bindingId: null,
        hostId: null,
        workflowName: null,
        cwd: null,
        schedule: null,
        clock: null,
        ...fixed({ problems: [entry.problem] }),
      });
      continue;
    }
    const { config } = entry;
    const { launch } = config.binding;
    readable.push({
      file: entry.file,
      sourceInstanceId: config.sourceInstanceId,
      binding: config.binding,
    });
    const supplied = suppliedAtStart(config, entry.timer !== null);
    const { problems, fix } = await fireBindingCheck(deps, config, supplied);
    checked.push({
      ...base,
      sourceInstanceId: config.sourceInstanceId,
      bindingId: config.binding.bindingId,
      hostId: config.binding.hostId,
      workflowName: launch.workflowName,
      cwd: launch.cwd,
      schedule: config.schedule ?? null,
      clock: config.clock ?? null,
      ...fixed({ problems: [...(await clockProblems(users, config)), ...problems], fix }),
    });
  }
  return { checked, readable };
}

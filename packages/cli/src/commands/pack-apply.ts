/**
 * `archon pack bindings --apply`: bring every file and timer one pack produces for one
 * repository in step with the pack.
 *
 * - The triggers directory holds exactly the pack's run-ended and asks-settled files.
 * - `--out` loses the files of bindings the pack dropped, whatever their kind.
 * - An installed timer whose binding the pack dropped is unscheduled, one whose interval
 *   changed is rescheduled, and a new one is scheduled under `--schedule`.
 * - An event binding the pack dropped is named with where it sits in the plugin config,
 *   which Archon never writes.
 *
 * A file belongs to the apply only by its `pack` provenance (key and repository), never by
 * its name, and an installed timer only by the provenance of the file its job fires. A file
 * without provenance was written by hand: no apply removes it or unschedules its timer, and
 * one at a path the pack writes in the triggers directory refuses the apply unless `--force`
 * takes it over. Changes go through the same per-file primitives as `trigger add` (rename
 * into place), `trigger remove` (one unlink) and `trigger schedule`, adds and replaces
 * first: a run that ends meanwhile may see an old file beside a new one, never a moment with
 * neither, and a timer's job is gone before its file.
 */
import { readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { getArchonHome } from '@archon/paths';
import { readSourceConfig } from '@archon/core/workflows/source-config-file';
import { readListedFile } from '@archon/core/workflows/trigger-files';
import { triggerConfigSchema, type TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  triggerProvenanceSchema,
  type TriggerProvenance,
} from '@archon/workflows/schemas/trigger-provenance';
import { addTriggerFile } from '../triggers/add-trigger-file';
import {
  type InstalledJob,
  type InstalledSchedule,
  listNativeSchedules,
  type NativeScheduleOptions,
  shellQuote,
} from '../triggers/native-schedule';
import { timerConfigPath } from '../triggers/timer-job';
import { installTimer, unscheduleJob } from './trigger-schedule';
import type { Generated } from './pack-next-steps';
import type { PackBindingsOptions } from './pack-target';

/**
 * A file the apply wants registered: where `pack bindings` writes it, its name there (which
 * `trigger add` keeps in the triggers directory) and its document.
 */
export interface DesiredTriggerFile {
  name: string;
  path: string;
  document: unknown;
}

export function desiredTriggerFile(path: string, document: unknown): DesiredTriggerFile {
  return { name: basename(path), path, document };
}

/** A file in the triggers directory or `--out` as the apply reads it, without the schema. */
export interface RegisteredTriggerFile {
  name: string;
  file: string;
  /** The parsed JSON, or undefined when the file is not JSON. */
  value: unknown;
  pack: TriggerProvenance | undefined;
}

export interface ApplyScope {
  key: string;
  repository: string;
}

export interface ApplyPlan {
  add: DesiredTriggerFile[];
  replace: DesiredTriggerFile[];
  /** Hand-written files at a path the pack writes, replaced because of `--force`. */
  takeOver: DesiredTriggerFile[];
  unchanged: DesiredTriggerFile[];
  /** This pack's files for the repository that it no longer produces. */
  remove: RegisteredTriggerFile[];
  /** Why the apply cannot run; it writes nothing while any is present. */
  refused: string[];
}

/** Every `*.json` file in `directory`, with its `pack` provenance when it has a valid one. */
export async function readRegisteredTriggerFiles(
  directory: string
): Promise<RegisteredTriggerFile[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: RegisteredTriggerFile[] = [];
  for (const name of names) {
    const file = await readRegisteredTriggerFile(join(directory, name));
    if (file !== undefined) files.push(file);
  }
  return files;
}

/** One file as the apply reads it; undefined when nothing is there. */
async function readRegisteredTriggerFile(file: string): Promise<RegisteredTriggerFile | undefined> {
  const text = await readListedFile(file);
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    value = undefined;
  }
  // Read apart from the rest of the file, so an own file that no longer validates is
  // still replaced or removed.
  const raw = (value as { pack?: unknown } | null | undefined)?.pack;
  const parsed = triggerProvenanceSchema.safeParse(raw);
  return { name: basename(file), file, value, pack: parsed.success ? parsed.data : undefined };
}

function ownedBy(pack: TriggerProvenance | undefined, scope: ApplyScope): boolean {
  return pack?.key === scope.key && pack.repository === scope.repository;
}

/**
 * A document as compared for "unchanged": keys sorted, and without `pack.version`, so a pack
 * update that leaves a file's binding as it was does not rewrite it.
 */
function comparable(value: unknown): string {
  const strip = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map(entry => strip(entry, ''));
    if (node === null || typeof node !== 'object') return node;
    const entries = Object.entries(node)
      .filter(([key]) => !(path === 'pack' && key === 'version'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, strip(entry, path === '' ? key : `${path}.${key}`)]);
    return Object.fromEntries(entries);
  };
  return JSON.stringify(strip(value, ''));
}

/** What an apply of `desired` changes in a directory holding `registered`. */
export function planApply(
  desired: readonly DesiredTriggerFile[],
  registered: readonly RegisteredTriggerFile[],
  scope: ApplyScope,
  force: boolean
): ApplyPlan {
  const plan: ApplyPlan = {
    add: [],
    replace: [],
    takeOver: [],
    unchanged: [],
    remove: [],
    refused: [],
  };
  const byName = new Map(registered.map(file => [file.name, file]));
  const wanted = new Set(desired.map(file => file.name));
  for (const item of desired) {
    const present = byName.get(item.name);
    if (present === undefined) plan.add.push(item);
    else if (ownedBy(present.pack, scope))
      (comparable(present.value) === comparable(item.document)
        ? plan.unchanged
        : plan.replace
      ).push(item);
    else if (present.pack !== undefined)
      plan.refused.push(
        `${present.file} belongs to pack '${present.pack.key}' for ${present.pack.repository}, not to this apply; move it out or apply that pack.`
      );
    else if (force) plan.takeOver.push(item);
    else
      plan.refused.push(
        `${present.file} has no pack provenance, so it counts as written by hand. Pass --force to replace it with the pack's file.`
      );
  }
  for (const file of registered)
    if (ownedBy(file.pack, scope) && !wanted.has(file.name)) plan.remove.push(file);
  return plan;
}

/** Carries out a plan without refusals: adds, replaces and take-overs first, then removes. */
async function executeApply(plan: ApplyPlan, directory: string): Promise<void> {
  for (const item of [...plan.add, ...plan.replace, ...plan.takeOver])
    await addTriggerFile(item.path, directory);
  // Gone already means nothing is left to remove.
  for (const file of plan.remove) await rm(file.file, { force: true });
}

/** An installed timer job, readable, and the file it fires. */
export interface TimerJob {
  job: InstalledSchedule & InstalledJob;
  configPath: string;
}

/** A timer binding the pack produces: its file and the binding `trigger fire` reads there. */
export interface PackTimer {
  configPath: string;
  config: TriggerConfig;
}

export interface TimerPlan {
  /** Jobs firing a file of this pack and repository that is no longer one of its timers. */
  unschedule: TimerJob[];
  /** Jobs firing one of the pack's timers whose schedule changed, with the old one. */
  reschedule: (TimerJob & PackTimer & { from: TriggerConfig['schedule'] })[];
  /** The pack's timers no installed job fires. */
  schedule: PackTimer[];
}

/** An event binding the pack dropped: its removed file, and where the plugin config has it. */
export interface DroppedEvent {
  bindingId: string;
  file: string;
  location: string;
}

/** Everything one `pack bindings --apply` changes, planned before anything is written. */
export interface PackApplyPlan {
  triggers: { directory: string; plan: ApplyPlan };
  /** This pack's files in `--out` for bindings it no longer produces. */
  out: { directory: string; remove: RegisteredTriggerFile[] };
  timers: TimerPlan;
  events: DroppedEvent[];
  /** `--schedule`: install the new timers, not only report them. */
  scheduleNew: boolean;
}

/** The flags `--apply` and `--dry-run` refuse together with others. */
export function assertApplyFlags(options: PackBindingsOptions): void {
  if (options.dryRun && !options.apply)
    throw new Error('--dry-run previews an apply; pass it with --apply.');
  if (options.schedule && !options.apply)
    throw new Error('--schedule installs the timers an apply adds; pass it with --apply.');
  // A partial set would read as the rest of the pack's bindings having been dropped.
  if (options.apply && options.only !== undefined)
    throw new Error(
      "--apply registers the pack's whole set for the repository, so it cannot take --only."
    );
}

/**
 * The plan for the triggers directory, which holds the run-ended and asks-settled files among
 * `generated`. A plan with refusals throws, naming each, before anything is written.
 */
async function planTriggers(
  generated: readonly Generated[],
  scope: ApplyScope,
  force: boolean,
  directory: string
): Promise<ApplyPlan> {
  const plan = planApply(
    generated
      .filter(item => item.kind === 'run_ended' || item.kind === 'asks_settled')
      .map(item => desiredTriggerFile(item.path, item.document)),
    await readRegisteredTriggerFiles(directory),
    scope,
    force
  );
  if (plan.refused.length > 0)
    throw new Error(
      [
        `Cannot apply pack '${scope.key}' for ${scope.repository} to ${directory}:`,
        ...plan.refused.map(line => `  ${line}`),
        'Nothing was written.',
      ].join('\n')
    );
  return plan;
}

/**
 * The timers to change: an installed job is found the way `trigger check` finds it, from the
 * scheduler's job definitions, and belongs to the apply only when the file it fires carries
 * this pack's and repository's provenance, wherever that file lives. `outBefore` is `--out`
 * as it was before this apply rewrites it, the record of each timer's installed schedule.
 * Reads files only; it never asks the scheduler.
 */
async function planTimers(
  generated: readonly Generated[],
  outBefore: readonly RegisteredTriggerFile[],
  scope: ApplyScope,
  schedules: NativeScheduleOptions
): Promise<TimerPlan> {
  const timers = new Map(
    generated
      .filter(item => item.kind === 'timer')
      .map(item => [resolve(item.path), triggerConfigSchema.parse(item.document)])
  );
  const before = new Map(outBefore.map(file => [resolve(file.file), file]));
  const plan: TimerPlan = { unschedule: [], reschedule: [], schedule: [] };
  const fired = new Set<string>();
  for (const job of await listNativeSchedules(getArchonHome(), schedules)) {
    // `trigger check` reports an unreadable job; what it fires cannot be told here.
    if ('unreadable' in job) continue;
    const configPath = timerConfigPath(job.programArguments);
    // Not a trigger timer: a workflow wake or isolation cleanup job.
    if (configPath === undefined) continue;
    fired.add(configPath);
    const file = before.get(configPath) ?? (await readRegisteredTriggerFile(configPath));
    if (file === undefined || !ownedBy(file.pack, scope)) continue;
    const config = timers.get(configPath);
    if (config === undefined) {
      plan.unschedule.push({ job, configPath });
      continue;
    }
    const from = (file.value as { schedule?: TriggerConfig['schedule'] } | undefined)?.schedule;
    if (comparable(from) !== comparable(config.schedule))
      plan.reschedule.push({ job, configPath, config, from });
  }
  for (const [configPath, config] of timers)
    if (!fired.has(configPath)) plan.schedule.push({ configPath, config });
  return plan;
}

/**
 * The bindings of `removed` files that are event bindings, with where each sits in the
 * sources file ARCHON_WEBHOOK_SOURCES names. A trigger file always has `sourceInstanceId`
 * (`triggerConfigSchema`); an event file is `{ version, pack, binding }`.
 */
async function locateEventBindings(
  removed: readonly RegisteredTriggerFile[]
): Promise<DroppedEvent[]> {
  const dropped = removed.flatMap(file => {
    const value = file.value as
      | { sourceInstanceId?: unknown; binding?: { bindingId?: unknown } }
      | undefined;
    const bindingId = value?.binding?.bindingId;
    return value?.sourceInstanceId === undefined && typeof bindingId === 'string'
      ? [{ bindingId, file: file.file }]
      : [];
  });
  if (dropped.length === 0) return [];
  const sourcesPath = process.env.ARCHON_WEBHOOK_SOURCES;
  let where: (bindingId: string) => string;
  if (!sourcesPath) where = () => 'ARCHON_WEBHOOK_SOURCES is unset';
  else {
    try {
      const { sources } = await readSourceConfig(sourcesPath);
      where = bindingId => {
        const places = sources.flatMap((source, i) => {
          // Read without the plugin's schema, so a binding it would refuse is still found.
          const bindings = (source.config as { bindings?: unknown } | null)?.bindings;
          return (Array.isArray(bindings) ? bindings : []).flatMap((binding: unknown, j) =>
            (binding as { bindingId?: unknown } | null)?.bindingId === bindingId
              ? [
                  `${sourcesPath} sources[${i}] ('${source.sourceInstanceId}') config.bindings[${j}]`,
                ]
              : []
          );
        });
        return places.length > 0 ? places.join(', ') : `not in ${sourcesPath}`;
      };
    } catch (error) {
      // Only a report of where to look: an unreadable sources file does not fail the apply,
      // whose changes are Archon's own files and timers.
      const message = (error as Error).message;
      where = () => message;
    }
  }
  return dropped.map(event => ({ ...event, location: where(event.bindingId) }));
}

/** Everything the apply will change, read before anything is written. */
export async function planPackApply(
  generated: readonly Generated[],
  scope: ApplyScope,
  options: { force: boolean; scheduleNew: boolean },
  directories: { triggers: string; out: string },
  schedules: NativeScheduleOptions
): Promise<PackApplyPlan> {
  const triggers = await planTriggers(generated, scope, options.force, directories.triggers);
  const outBefore = await readRegisteredTriggerFiles(directories.out);
  // Every kind is written to `--out`, so the pack's whole set is what it keeps. Only the
  // removals are used: writing `--out` stays with `pack bindings` itself.
  const { remove } = planApply(
    generated.map(item => desiredTriggerFile(item.path, item.document)),
    outBefore,
    scope,
    true
  );
  return {
    triggers: { directory: directories.triggers, plan: triggers },
    out: { directory: directories.out, remove },
    timers: await planTimers(generated, outBefore, scope, schedules),
    events: await locateEventBindings(remove),
    scheduleNew: options.scheduleNew,
  };
}

/**
 * Carries out a plan after `--out` is written. A timer's job is removed before its file, so
 * no tick fires a file that is gone. A reschedule removes and installs, since an install
 * refuses a job whose definition differs from the installed one.
 */
export async function executePackApply(
  plan: PackApplyPlan,
  schedules: NativeScheduleOptions,
  assertKnownRunAsUser: (config: TriggerConfig) => Promise<void>
): Promise<void> {
  await executeApply(plan.triggers.plan, plan.triggers.directory);
  const install = (timer: PackTimer) =>
    installTimer({
      ...timer,
      schedules,
      assertKnownRunAsUser: () => assertKnownRunAsUser(timer.config),
    });
  for (const { job } of plan.timers.unschedule) await unscheduleJob(job, schedules);
  for (const timer of plan.timers.reschedule) {
    await unscheduleJob(timer.job, schedules);
    await install(timer);
  }
  if (plan.scheduleNew) for (const timer of plan.timers.schedule) await install(timer);
  for (const file of plan.out.remove) await rm(file.file, { force: true });
}

/** The plan as lines, one per change, then one counting each kind. */
export function planLines(plan: PackApplyPlan): string[] {
  const { plan: triggers } = plan.triggers;
  const { timers } = plan;
  const interval = (schedule: TriggerConfig['schedule']) =>
    schedule === undefined ? 'none' : `${String(schedule.intervalSeconds)}s`;
  return [
    ...triggers.add.map(item => `  add       ${item.name}`),
    ...triggers.replace.map(item => `  replace   ${item.name}`),
    ...triggers.takeOver.map(item => `  take over ${item.name} (written by hand; --force)`),
    ...triggers.remove.map(file => `  remove    ${file.name}`),
    `${String(triggers.add.length)} to add, ${String(triggers.replace.length)} to replace, ${String(triggers.takeOver.length)} to take over, ${String(triggers.remove.length)} to remove, ${String(triggers.unchanged.length)} unchanged.`,
    ...plan.out.remove.map(file => `  remove (out) ${file.name}`),
    ...timers.unschedule.map(
      ({ job, configPath }) => `  unschedule ${job.definition} (${configPath})`
    ),
    ...timers.reschedule.map(
      timer =>
        `  reschedule ${timer.configPath} (interval ${interval(timer.from)} -> ${interval(timer.config.schedule)})`
    ),
    ...timers.schedule.map(({ configPath }) =>
      plan.scheduleNew
        ? `  schedule   ${configPath}`
        : `  new timer, not scheduled: archon trigger schedule install --config ${shellQuote(configPath)}`
    ),
    ...plan.events.map(
      event => `  event binding dropped: ${event.bindingId} (${event.file}) at ${event.location}`
    ),
    `${String(plan.out.remove.length)} to remove from ${plan.out.directory}, ${String(timers.unschedule.length)} to unschedule, ${String(timers.reschedule.length)} to reschedule, ${String(plan.scheduleNew ? timers.schedule.length : 0)} to schedule, ${String(plan.events.length)} event binding${plan.events.length === 1 ? '' : 's'} to delete from the plugin config.`,
  ];
}

/** `applied` in `pack bindings --apply --json`: what each change touched. */
export function appliedJson(plan: PackApplyPlan, dryRun: boolean) {
  const { plan: triggers, directory } = plan.triggers;
  const configPaths = (timers: readonly { configPath: string }[]) =>
    timers.map(timer => timer.configPath);
  return {
    dryRun,
    directory,
    added: triggers.add.map(item => item.name),
    replaced: triggers.replace.map(item => item.name),
    takenOver: triggers.takeOver.map(item => item.name),
    removed: triggers.remove.map(file => file.name),
    unchanged: triggers.unchanged.map(item => item.name),
    out: { directory: plan.out.directory, removed: plan.out.remove.map(file => file.name) },
    timers: {
      unscheduled: configPaths(plan.timers.unschedule),
      rescheduled: configPaths(plan.timers.reschedule),
      scheduled: plan.scheduleNew ? configPaths(plan.timers.schedule) : [],
      notScheduled: plan.scheduleNew ? [] : configPaths(plan.timers.schedule),
    },
    events: { removed: plan.events },
  };
}

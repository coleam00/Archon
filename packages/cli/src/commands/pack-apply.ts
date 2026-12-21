/**
 * `archon pack bindings --apply`: bring every file and timer one pack produces for one
 * repository in step with the pack.
 *
 * - The triggers directory holds exactly the pack's run-ended and asks-settled files.
 * - `--out` holds the pack's files of every kind and loses those of bindings it dropped.
 * - An installed timer whose binding the pack dropped is unscheduled, one whose job records
 *   another interval is rescheduled, and a new one is scheduled under `--schedule`.
 * - An event binding the pack dropped is named with where it sits in the plugin config,
 *   which Archon never writes.
 *
 * A file belongs to the apply only by its `pack` provenance (key and repository), never by
 * its name, and an installed timer only by the provenance of the file its job fires. A file
 * without provenance was written by hand: no apply removes it or unschedules its timer, and
 * one at a path the pack writes, in the triggers directory or `--out`, refuses the apply
 * unless `--force` takes it over. The exception is the pack's own file in a format before
 * `pack`: an event binding that equals the plugin binding the pack writes there, or a
 * trigger file that equals the pack's trigger document without its top-level `pack`, is
 * rewritten in the current format, as long as the file still holds what the apply compared
 * when it planned the rewrite, or what this apply wrote there itself when `--out` is the
 * triggers directory.
 * Changes go through the same per-file primitives as `trigger add` (rename into place),
 * `trigger remove` (one unlink) and `trigger schedule`, adds and replaces first: a run that
 * ends meanwhile may see an old file beside a new one, never a moment with neither, and a
 * timer's job is gone before its file.
 */
import { shellWord } from '@archon/workflows/shell-word';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { getArchonHome } from '@archon/paths';
import { readSourceConfig } from '@archon/core/workflows/source-config-file';
import { isTriggerFileName, readListedFile } from '@archon/core/workflows/trigger-files';
import { triggerConfigSchema, type TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  triggerProvenanceSchema,
  type TriggerProvenance,
} from '@archon/workflows/schemas/trigger-provenance';
import { z } from 'zod';
import { addTriggerFile, writeTriggerFile } from '../triggers/add-trigger-file';
import { type CliReaders, createCliCommandHost } from '../utils/command-host';
import { checkReplacedFiles } from './pack-replaced-files';
import {
  type InstalledJob,
  type InstalledSchedule,
  installedScheduleInterval,
  listNativeSchedules,
  type NativeScheduleOptions,
  scheduleId,
} from '../triggers/native-schedule';
import { timerConfigPath } from '../triggers/timer-job';
import {
  assertKnownRunAsUser,
  checkTimer,
  installTimer,
  replaceTimer,
  unscheduleJob,
} from './trigger-schedule';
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
  /**
   * The pack's own files in a format before `pack` (an event binding, or a trigger document
   * without its top-level `pack`) whose content equals the pack's; written again in the
   * current format, each carrying what the plan compared.
   */
  rewrite: RewriteFile[];
  unchanged: DesiredTriggerFile[];
  /** This pack's files for the repository that it no longer produces. */
  remove: RegisteredTriggerFile[];
  /** Why the apply cannot run; it writes nothing while any is present. */
  refused: string[];
}

/** A file the apply rewrites in the current format, with the content that authorised it. */
export interface RewriteFile extends DesiredTriggerFile {
  /**
   * The destination's parsed JSON as the plan read it, which the rewrite was compared
   * with. The write reads the destination again and refuses without `--force` when it no
   * longer holds this: an edit made between the plan and the write was never compared.
   */
  compared: unknown;
}

/** Every `*.json` file in `directory`, with its `pack` provenance when it has a valid one. */
export async function readRegisteredTriggerFiles(
  directory: string
): Promise<RegisteredTriggerFile[]> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter(isTriggerFileName).sort();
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
 * A document as compared for "unchanged": keys sorted, and without the `version` of its own
 * top-level `pack`, so a pack update that leaves a file's binding as it was does not rewrite
 * it. `path` is where the value sits in the document, so that exemption reaches the
 * document's own `pack` alone: a `pack` nested in an object or in an array entry is a value
 * like any other, and a file that differs there is not the file the pack writes.
 */
function comparable(value: unknown, path = ''): string {
  const strip = (node: unknown, at: string): unknown => {
    // An array entry is never the document's own top-level `pack`, whatever the path of the
    // array, so it keeps that path and cannot read as `pack`.
    if (Array.isArray(node)) return node.map(entry => strip(entry, `${at}[]`));
    if (node === null || typeof node !== 'object') return node;
    const entries = Object.entries(node)
      .filter(([key]) => !(at === 'pack' && key === 'version'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, strip(entry, at === '' ? key : `${at}.${key}`)]);
    return Object.fromEntries(entries);
  };
  return JSON.stringify(strip(value, path));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The dotted paths at which two objects differ, ignoring key order as `comparable` does:
 * objects are walked key by key, and anything else (arrays, values, a type mismatch) is
 * compared whole at its own path. Empty when they are equal.
 *
 * A key is read only where the object owns it. `node[key]` answers for any name the
 * prototype chain carries, so a file holding an own `__proto__` key would be compared
 * against `Object.prototype`, a plain object with no enumerable keys, and the extra key
 * would read as no difference at all.
 *
 * A value that is not walked is compared at its own path, so an array's entries are compared
 * as the array's own value and a `pack.version` inside one counts as a difference.
 */
function differingFields(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  path = ''
): string[] {
  const own = (node: Record<string, unknown>, key: string): unknown =>
    Object.prototype.hasOwnProperty.call(node, key) ? node[key] : undefined;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap(key => {
    const at = path === '' ? key : `${path}.${key}`;
    const [left, right] = [own(a, key), own(b, key)];
    if (isPlainObject(left) && isPlainObject(right)) return differingFields(left, right, at);
    return comparable(left, at) === comparable(right, at) ? [] : [at];
  });
}

type FileAction =
  | { action: 'add' | 'replace' | 'unchanged' | 'rewrite' | 'takeOver' }
  | { action: 'refuse'; reason: string };

/** What the apply does at the path of one file it wants, given what is there now. */
function fileAction(
  item: DesiredTriggerFile,
  present: RegisteredTriggerFile | undefined,
  scope: ApplyScope,
  force: boolean
): FileAction {
  if (present === undefined) return { action: 'add' };
  if (ownedBy(present.pack, scope))
    return {
      action: comparable(present.value) === comparable(item.document) ? 'unchanged' : 'replace',
    };
  if (present.pack !== undefined)
    return {
      action: 'refuse',
      reason: `${present.file} belongs to pack '${present.pack.key}' for ${present.pack.repository}, not to this apply; move it out or apply that pack.`,
    };
  return withoutProvenance(item, present, force);
}

/**
 * What the apply does with a file without provenance at a path the pack writes. Only the
 * content tells the pack's own file in the format before `pack` from a hand-written one; the
 * name never does.
 */
function withoutProvenance(
  item: DesiredTriggerFile,
  present: RegisteredTriggerFile,
  force: boolean
): FileAction {
  const previous = previousFormat(item.document);
  const fields =
    isPlainObject(previous) && isPlainObject(present.value)
      ? differingFields(present.value, previous)
      : undefined;
  if (fields?.length === 0) return { action: 'rewrite' };
  if (force) return { action: 'takeOver' };
  return {
    action: 'refuse',
    reason:
      fields === undefined
        ? `${present.file} has no pack provenance, so it counts as written by hand. Pass --force to replace it with the pack's file.`
        : `${present.file} has no pack provenance, and differs from the binding the pack writes there in ${fields.join(', ')}. If it is the pack's own file from before files carried 'pack', bring those back to the pack's values and it is rewritten; otherwise pass --force to replace it with the pack's file.`,
  };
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
    rewrite: [],
    unchanged: [],
    remove: [],
    refused: [],
  };
  const byName = new Map(registered.map(file => [file.name, file]));
  const wanted = new Set(desired.map(file => file.name));
  for (const item of desired) {
    const present = byName.get(item.name);
    const verdict = fileAction(item, present, scope, force);
    if (verdict.action === 'refuse') plan.refused.push(verdict.reason);
    else if (verdict.action === 'rewrite') plan.rewrite.push({ ...item, compared: present?.value });
    else plan[verdict.action].push(item);
  }
  for (const file of registered)
    if (ownedBy(file.pack, scope) && !wanted.has(file.name)) plan.remove.push(file);
  return plan;
}

/**
 * A rewrite without `--force` stands on what the plan compared, so the destination is read
 * again right before the write. A file edited since the plan was never compared and is
 * refused rather than overwritten; one that is gone is a mismatch too, since recreating it
 * would write where the plan found nothing to rewrite.
 *
 * A destination that already holds what this rewrite writes loses nothing, so it is no
 * mismatch: with `--out` set to the triggers directory itself, the `--out` pass wrote the
 * file the triggers pass is about to write again. An edit made in between still differs from
 * both and is refused.
 */
async function assertStillCompared(
  path: string,
  compared: unknown,
  force: boolean,
  writes: unknown
): Promise<void> {
  if (force) return;
  const now = await readRegisteredTriggerFile(path);
  const held = now === undefined ? undefined : comparable(now.value);
  if (held !== undefined && (held === comparable(compared) || held === comparable(writes))) return;
  throw new Error(
    `${path} is not the file the apply compared when it planned the rewrite: it changed after the apply read it. The apply stopped before writing it; run the apply again, or pass --force to replace it with the pack's file.`
  );
}

/** Carries out a plan without refusals: every file it writes first, then removes. */
async function executeApply(plan: ApplyPlan, directory: string, force: boolean): Promise<void> {
  for (const item of [...plan.add, ...plan.replace, ...plan.takeOver])
    await addTriggerFile(item.path, directory);
  for (const item of plan.rewrite) {
    await assertStillCompared(join(directory, item.name), item.compared, force, item.document);
    await addTriggerFile(item.path, directory);
  }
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
  /**
   * Jobs of a timer binding the pack keeps that fire another interval than it declares, or
   * another file than its own, replaced by the binding's timer; `from` is the interval the
   * job's definition records (undefined when it cannot be read).
   */
  reschedule: { job: TimerJob; timer: PackTimer; from: number | undefined }[];
  /** The pack's timers no installed job fires. */
  schedule: PackTimer[];
}

/** An event binding the pack dropped: its file in `--out`, and where the plugin config has it. */
export interface DroppedEvent {
  bindingId: string;
  file: string;
  location: string;
}

/** Everything one `pack bindings --apply` changes, planned before anything is written. */
export interface PackApplyPlan {
  triggers: { directory: string; plan: ApplyPlan };
  /** `--out`, where every file is written; its `remove` is this pack's dropped files. */
  out: { directory: string; plan: ApplyPlan };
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
 * The timers to change: an installed job is found the way `trigger check` finds it, from the
 * scheduler's job definitions, and belongs to the apply only when the file it fires carries
 * this pack's and repository's provenance, wherever that file lives and whatever it is
 * named. That provenance's binding id says whether the pack keeps the timer. A kept timer's
 * job is replaced when it fires another file than the binding's own, or when its definition
 * records another interval: the job reads its file at each tick, so any other change to the
 * file needs no reschedule. Reads files only; it never asks the scheduler.
 */
async function planTimers(
  generated: readonly Generated[],
  scope: ApplyScope,
  schedules: NativeScheduleOptions
): Promise<TimerPlan> {
  const timers = new Map(
    generated
      .filter(item => item.kind === 'timer')
      .map(item => [
        item.id,
        { configPath: resolve(item.path), config: triggerConfigSchema.parse(item.document) },
      ])
  );
  const { owned, fired } = await ownedTimerJobs(scope, schedules);
  // A binding whose own file a job already fires needs no other job moved onto it.
  const placed = new Set(
    owned
      .filter(entry => timers.get(entry.binding)?.configPath === entry.configPath)
      .map(entry => entry.binding)
  );
  const plan: TimerPlan = { unschedule: [], reschedule: [], schedule: [] };
  for (const { binding, ...job } of owned) {
    const timer = timers.get(binding);
    const moved = timer !== undefined && job.configPath !== timer.configPath;
    // Dropped, or a second job for a binding whose own file is already fired.
    if (timer === undefined || (moved && placed.has(binding))) {
      plan.unschedule.push(job);
      continue;
    }
    placed.add(binding);
    const from = await installedScheduleInterval(
      { id: scheduleId(job.job.label), archonHome: job.job.archonHome },
      schedules
    );
    if (moved || from !== timer.config.schedule?.intervalSeconds)
      plan.reschedule.push({ job, timer, from });
  }
  for (const [binding, timer] of timers)
    if (!placed.has(binding) && !fired.has(timer.configPath)) plan.schedule.push(timer);
  return plan;
}

/**
 * Every installed timer job of this home, read as `trigger check` reads it: the config files
 * they fire, and those of this pack and repository with the binding id their provenance names.
 */
async function ownedTimerJobs(
  scope: ApplyScope,
  schedules: NativeScheduleOptions
): Promise<{ owned: (TimerJob & { binding: string })[]; fired: Set<string> }> {
  const owned: (TimerJob & { binding: string })[] = [];
  const fired = new Set<string>();
  for (const job of await listNativeSchedules(getArchonHome(), schedules)) {
    // `trigger check` reports an unreadable job; what it fires cannot be told here.
    if ('unreadable' in job) continue;
    const configPath = timerConfigPath(job.programArguments);
    // Not a trigger timer: another native job of this install (wake, isolation cleanup, home backup).
    if (configPath === undefined) continue;
    fired.add(configPath);
    const file = await readRegisteredTriggerFile(configPath);
    if (file?.pack !== undefined && ownedBy(file.pack, scope))
      owned.push({ job, configPath, binding: file.pack.binding });
  }
  return { owned, fired };
}

/**
 * The plugin binding id of an event file, `{ version, pack, binding }`; undefined for any
 * other file. A trigger file always has `sourceInstanceId` (`triggerConfigSchema`).
 */
function eventBindingId(value: unknown): string | undefined {
  const file = value as { sourceInstanceId?: unknown; binding?: { bindingId?: unknown } } | null;
  const id = file?.binding?.bindingId;
  return file?.sourceInstanceId === undefined && typeof id === 'string' ? id : undefined;
}

/**
 * A trigger file (run-ended, asks-settled, fire-only or timer) as an engine before 0.19
 * wrote it: the pack's trigger document without its top-level `pack`. One definition for both
 * halves of the path: a document that parses is in that format, and what it parses to is what
 * the pack wrote there then, which the apply compares with the file that is there now. No
 * shipped release rewrites such a file, 0.20.2 included: the rewrite first ships in a
 * release after 0.20.2. It ends in 0.22, which removes it: an install that applied its
 * packs on a release after 0.20.2 and before 0.22 has each such file rewritten or refused,
 * and from 0.22 a file without `pack` counts as written by hand.
 */
const preProvenanceTriggerFileSchema = z
  .looseObject({
    version: z.literal(1),
    sourceInstanceId: z.string(),
    binding: z.record(z.string(), z.unknown()),
  })
  .transform(({ pack: _pack, ...previous }) => previous);

/**
 * What the pack wrote at a file's path before files carried `pack`: an event file held the
 * plugin binding alone, with no `version`, `pack` or `binding` envelope; a trigger file was
 * what `preProvenanceTriggerFileSchema` parses to. Undefined for a document the pack writes
 * in no older format.
 */
function previousFormat(document: unknown): unknown {
  if (eventBindingId(document) !== undefined) return (document as { binding: unknown }).binding;
  const parsed = preProvenanceTriggerFileSchema.safeParse(document);
  return parsed.success ? parsed.data : undefined;
}

/**
 * This pack's event bindings in `--out` that the pack no longer produces, by binding id: an
 * event the update turned into a timer under the same id is still a dropped event, though
 * its path is written again. Each is named with where it sits in the sources file
 * ARCHON_WEBHOOK_SOURCES names, which Archon only reads.
 */
async function droppedEvents(
  outBefore: readonly RegisteredTriggerFile[],
  generated: readonly Generated[],
  scope: ApplyScope
): Promise<DroppedEvent[]> {
  const kept = new Set(
    generated.filter(item => item.kind === 'event').map(item => eventBindingId(item.document))
  );
  const dropped = outBefore.flatMap(file => {
    const bindingId = eventBindingId(file.value);
    return ownedBy(file.pack, scope) && bindingId !== undefined && !kept.has(bindingId)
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

/**
 * Everything the apply will change, read before anything is written. The triggers directory
 * holds the run-ended and asks-settled files; `--out` holds every kind. Both follow one rule
 * (`planApply`), and a refusal in either throws, naming each and the rewrites it holds back,
 * before anything is written.
 * Every timer the apply installs is checked as its install would check it, so a timer is
 * never removed for a replacement that would be refused. Without `assertKnownRunAsUser`, as
 * in a dry run, which opens no user store, the run-as user is left unchecked.
 */
async function planPackApply(
  generated: readonly Generated[],
  scope: ApplyScope,
  options: { force: boolean; scheduleNew: boolean },
  directories: { triggers: string; out: string },
  schedules: NativeScheduleOptions,
  assertKnownRunAsUser: ((config: TriggerConfig) => Promise<void>) | undefined
): Promise<PackApplyPlan> {
  const desired = (items: readonly Generated[]) =>
    items.map(item => desiredTriggerFile(item.path, item.document));
  const triggers = planApply(
    desired(generated.filter(item => item.kind === 'run_ended' || item.kind === 'asks_settled')),
    await readRegisteredTriggerFiles(directories.triggers),
    scope,
    options.force
  );
  const outBefore = await readRegisteredTriggerFiles(directories.out);
  const out = planApply(desired(generated), outBefore, scope, options.force);
  const refused = [...triggers.refused, ...out.refused];
  if (refused.length > 0) {
    // Named so an operator previewing an update sees which files are safe in the same pass.
    const blocked = [...rewriteLines(triggers, ''), ...rewriteLines(out, 'out')];
    throw new Error(
      [
        `Cannot apply pack '${scope.key}' for ${scope.repository}:`,
        ...refused.map(line => `  ${line}`),
        ...(blocked.length > 0
          ? ['Rewrites that wait until the refusals above are resolved:', ...blocked]
          : []),
        'Nothing was written.',
      ].join('\n')
    );
  }
  const timers = await planTimers(generated, scope, schedules);
  const installs = [
    ...timers.reschedule.map(({ timer }) => timer),
    ...(options.scheduleNew ? timers.schedule : []),
  ];
  for (const timer of installs)
    await checkTimer({
      ...timer,
      schedules,
      assertKnownRunAsUser: async () => assertKnownRunAsUser?.(timer.config),
    });
  return {
    triggers: { directory: directories.triggers, plan: triggers },
    out: { directory: directories.out, plan: out },
    timers,
    events: await droppedEvents(outBefore, generated, scope),
    scheduleNew: options.scheduleNew,
  };
}

/**
 * Carries out a plan after `--out` is written. A timer's job is removed before its file, so
 * no tick fires a file that is gone. A reschedule replaces the job, which keeps the old one
 * listed when the install fails, so running the apply again finds it to replace.
 */
async function executePackApply(
  plan: PackApplyPlan,
  schedules: NativeScheduleOptions,
  assertKnownRunAsUser: (config: TriggerConfig) => Promise<void>,
  force: boolean
): Promise<void> {
  await executeApply(plan.triggers.plan, plan.triggers.directory, force);
  const request = (timer: PackTimer) => ({
    ...timer,
    schedules,
    assertKnownRunAsUser: () => assertKnownRunAsUser(timer.config),
  });
  for (const { job } of plan.timers.unschedule) await unscheduleJob(job, schedules);
  for (const { job, timer } of plan.timers.reschedule) await replaceTimer(job.job, request(timer));
  if (plan.scheduleNew)
    for (const timer of plan.timers.schedule) await installTimer(request(timer));
  for (const file of plan.out.plan.remove) await rm(file.file, { force: true });
}

/** A generated document as `pack bindings` writes it to a file. */
export function fileText(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Plans the apply and, unless `dryRun`, carries it out: writes only the `--out` files it
 * adds, replaces, takes over or rewrites, each renamed into place, since a timer may read
 * its file at any tick, then the triggers directory, the timers and the removals. The user store, which
 * checks a timer's run-as user, is opened only when a timer is installed, and never in a
 * dry run: opening it can create the install's database.
 */
export async function applyPack(
  generated: readonly Generated[],
  scope: ApplyScope,
  options: { force: boolean; scheduleNew: boolean; dryRun: boolean },
  directories: { triggers: string; out: string },
  schedules: NativeScheduleOptions
): Promise<PackApplyPlan> {
  let host: Promise<CliReaders> | undefined;
  const knownRunAsUser = async (config: TriggerConfig) =>
    assertKnownRunAsUser(await (host ??= createCliCommandHost()), config);
  const plan = await planPackApply(
    generated,
    scope,
    options,
    directories,
    schedules,
    options.dryRun ? undefined : knownRunAsUser
  );
  if (options.dryRun) return plan;
  const { add, replace, takeOver, rewrite } = plan.out.plan;
  // A rewrite writes the pack's file again over a file that already holds the pack's binding
  // (an old event file holds it alone, an old trigger file lacks only `pack`), so no run
  // config changes and the replaced-file check has nothing to report.
  await checkReplacedFiles([...add, ...replace, ...takeOver], true);
  await mkdir(plan.out.directory, { recursive: true });
  for (const item of [...add, ...replace, ...takeOver])
    await writeTriggerFile(item.path, fileText(item.document));
  for (const item of rewrite) {
    await assertStillCompared(item.path, item.compared, options.force, item.document);
    await writeTriggerFile(item.path, fileText(item.document));
  }
  await executePackApply(plan, schedules, knownRunAsUser, options.force);
  return plan;
}

/** One plan line: the verb, tagged with the directory unless it is the triggers directory. */
function planLine(verb: string, name: string, where: string): string {
  const tag = where === '' ? '' : ` (${where})`;
  return `  ${`${verb}${tag}`.padEnd('take over'.length + tag.length)} ${name}`;
}

function rewriteLines(plan: ApplyPlan, where: string): string[] {
  return plan.rewrite.map(
    item => `${planLine('rewrite', item.name, where)} (old format, same binding)`
  );
}

/** One directory's plan as lines, one per file it changes, then a count of each kind. */
function fileLines(plan: ApplyPlan, where: string): string[] {
  const tag = where === '' ? '' : ` (${where})`;
  const line = (verb: string, name: string) => planLine(verb, name, where);
  return [
    ...plan.add.map(item => line('add', item.name)),
    ...plan.replace.map(item => line('replace', item.name)),
    ...plan.takeOver.map(item => `${line('take over', item.name)} (written by hand; --force)`),
    ...rewriteLines(plan, where),
    ...plan.remove.map(file => line('remove', file.name)),
    `${String(plan.add.length)} to add, ${String(plan.replace.length)} to replace, ${String(plan.takeOver.length)} to take over, ${String(plan.rewrite.length)} to rewrite, ${String(plan.remove.length)} to remove, ${String(plan.unchanged.length)} unchanged${tag}.`,
  ];
}

/**
 * The plan as lines: the triggers directory, `--out`, the timers and the event bindings. A
 * dry run says it left the run-as user of the timers it would install unchecked.
 */
export function planLines(plan: PackApplyPlan, dryRun: boolean): string[] {
  const { timers } = plan;
  const interval = (seconds: number | undefined) =>
    seconds === undefined ? 'unknown' : `${String(seconds)}s`;
  return [
    ...fileLines(plan.triggers.plan, ''),
    ...fileLines(plan.out.plan, 'out'),
    ...timers.unschedule.map(
      ({ job, configPath }) => `  unschedule ${job.definition} (${configPath})`
    ),
    ...timers.reschedule.map(
      ({ job, timer, from }) =>
        `  reschedule ${timer.configPath} (interval ${interval(from)} -> ${interval(timer.config.schedule?.intervalSeconds)}${job.configPath === timer.configPath ? '' : `; its job fired ${job.configPath}`})`
    ),
    ...timers.schedule.map(({ configPath }) =>
      plan.scheduleNew
        ? `  schedule ${configPath}`
        : `  new timer, not scheduled: archon trigger schedule install --config ${shellWord(configPath)}`
    ),
    ...plan.events.map(
      event => `  event binding dropped: ${event.bindingId} (${event.file}) at ${event.location}`
    ),
    ...(dryRun && timers.reschedule.length + (plan.scheduleNew ? timers.schedule.length : 0) > 0
      ? [
          '  run-as user not checked: a dry run opens no user store. The apply checks it before it changes any timer.',
        ]
      : []),
    ...(dryRun && fileChangeCount(plan.triggers.plan) > 0
      ? [
          '  run-ended and asks-settled checks skipped: they read the install database, which a dry run does not open. The apply runs them before it writes anything.',
        ]
      : []),
    `${String(timers.unschedule.length)} to unschedule, ${String(timers.reschedule.length)} to reschedule, ${String(plan.scheduleNew ? timers.schedule.length : 0)} to schedule, ${String(plan.events.length)} event binding${plan.events.length === 1 ? '' : 's'} to delete from the plugin config.`,
  ];
}

/** How many files the pack writes to a directory, changed or not. */
function fileChangeCount(plan: ApplyPlan): number {
  return (
    plan.add.length +
    plan.replace.length +
    plan.takeOver.length +
    plan.rewrite.length +
    plan.unchanged.length
  );
}

/** One directory's changes in `--json`: the file names of each kind. */
function fileChanges(plan: ApplyPlan) {
  return {
    added: plan.add.map(item => item.name),
    replaced: plan.replace.map(item => item.name),
    takenOver: plan.takeOver.map(item => item.name),
    rewritten: plan.rewrite.map(item => item.name),
    removed: plan.remove.map(file => file.name),
    unchanged: plan.unchanged.map(item => item.name),
  };
}

/** `applied` in `pack bindings --apply --json`: what each change touched. */
export function appliedJson(plan: PackApplyPlan, dryRun: boolean) {
  const configPaths = (timers: readonly { configPath: string }[]) =>
    timers.map(timer => timer.configPath);
  return {
    dryRun,
    directory: plan.triggers.directory,
    ...fileChanges(plan.triggers.plan),
    out: { directory: plan.out.directory, ...fileChanges(plan.out.plan) },
    timers: {
      unscheduled: configPaths(plan.timers.unschedule),
      rescheduled: configPaths(plan.timers.reschedule.map(({ timer }) => timer)),
      scheduled: plan.scheduleNew ? configPaths(plan.timers.schedule) : [],
      notScheduled: plan.scheduleNew ? [] : configPaths(plan.timers.schedule),
    },
    events: { removed: plan.events },
  };
}

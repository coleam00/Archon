/**
 * `archon pack bindings --apply`: bring every file and timer one pack produces for one
 * repository in step with the pack.
 *
 * - The triggers directory holds the pack's clock, run-ended, asks-settled and fire-only files
 *   (`registeredAs`), and the owned event files its event bindings (`pack-apply-events`).
 * - `--out` holds the pack's files of every kind and loses those of bindings it dropped.
 * - An installed timer whose binding the pack dropped is unscheduled, one whose job records
 *   another interval is rescheduled, and a new one is scheduled under `--schedule`.
 * - A binding of any kind the operator removed stays out, and is named (`pack-apply-standing`).
 *
 * After the repository was renamed or transferred, the files and timers of its old name are
 * replaced with those of the new one (`pack-apply-former`), and the starts still waiting under an
 * old rule are named (`pack-apply-waiting`).
 *
 * One rule says what happens to each file of the three sets (`pack-apply-plan`); an installed
 * timer belongs to the apply by the provenance of the file its job fires.
 * The triggers directory changes through `changeTriggerFiles`, as `trigger add` and `trigger
 * remove` change it, event files as `archon event` changes them, and timers through the
 * primitives of `trigger schedule`. Adds and replaces come first: a run that ends meanwhile may
 * see an old file beside a new one, never a moment with neither, and a timer's job is gone
 * before its file. Event bindings come after the triggers and timers, so what starts work is
 * registered after what carries it on.
 */
import { shellWord } from '@archon/paths/shell-word';
import { mkdir, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { isRecord } from '@archon/paths/record';
import { replaceFileAsync } from '@archon/paths/replace-file';
import { problemsText } from '@archon/core/workflows/config-problems';
import { type EventSourceEntry, eventFileIds } from '@archon/core/workflows/event-files';
import { getTriggersPath } from '@archon/core/workflows/trigger-files';
import { assertKnownRunAsUser } from '@archon/core/workflows/fire-binding';
import {
  bindingRefusal,
  knownUserIn,
  refusalText,
} from '@archon/core/workflows/binding-acceptance';
import { rememberFileHosts, type RecordedHostsStore } from '@archon/core/workflows/trigger-host';
import { triggerConfigSchema, type TriggerConfig } from '@archon/workflows/schemas/resource-start';
import { changeTriggerFiles } from '../triggers/add-trigger-file';
import { type CliReaders, createCliCommandHost, createCliStoreReader } from '../utils/command-host';
import { checkReplacedFiles } from './pack-replaced-files';
import type { TimerJob } from '../triggers/installed-timers';
import {
  installedScheduleInterval,
  type NativeScheduleOptions,
  scheduleId,
} from '../triggers/native-schedule';
import { checkTimer, installTimer, replaceTimer, unscheduleJob } from './trigger-schedule';
import {
  executeEvents,
  type EventsPlan,
  type LeftBinding,
  planEvents,
  removeCommand,
} from './pack-apply-events';
import {
  clockLine,
  movedEditRefusals,
  type RegisteredClock,
  registeredClocks,
  withHeldSettings,
  zoneRefusals,
} from './pack-apply-clocks';
import { readInstalled, type TimerJobs } from './pack-apply-installed';
import { editedFormerRefusals } from './pack-apply-former';
import { formerRules, type WaitingUnderOldRule, waitingUnder } from './pack-apply-waiting';
import {
  type ApplyPlan,
  type ApplyScope,
  type DesiredFile,
  filesByName,
  ownName,
  planApply,
  type RegisteredFile,
  removals,
  writes,
} from './pack-apply-plan';
import { type LeftOut, markOf, withMark } from './pack-apply-standing';
import { eventBindingId, fileText } from './pack-generated';
import { type Generated, registeredAs } from './pack-next-steps';
import type { PackBindingsOptions } from './pack-target';

/** A generated file as the triggers directory and `--out` hold it, under one name in both. */
function desiredFile({ kind, path, document }: Generated, settings?: object): DesiredFile {
  return {
    name: basename(path),
    file: path,
    kind: kind === 'event' ? 'event' : 'trigger',
    document: settings === undefined ? document : { ...document, settings },
  };
}

/** Opened only to create a missing trigger-host.json. */
const recordedHosts: RecordedHostsStore = {
  listQueuedStartsOffHosts: async hosts =>
    (await createCliStoreReader()).listQueuedStartsOffHosts(hosts),
};

/** Carries out the triggers directory's plan, without refusals. */
async function executeApply(plan: ApplyPlan): Promise<void> {
  await changeTriggerFiles(recordedHosts, {
    place: writes(plan).map(({ name, document }) => ({ name, text: fileText(document) })),
    remove: removals(plan).map(ownName),
  });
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
  /** The pack's timers the operator unscheduled. */
  left: LeftOut[];
}

/** A file of the pack's that someone edited, which the apply keeps, and both ways on. */
export interface Edit {
  name: string;
  file: string;
  /** The pack no longer has the binding. */
  dropped: boolean;
  keep: string;
  drop: string;
}

const KEEP_EDIT = 'do nothing: no apply changes the file';

/** One set of files the apply brings in step. */
interface SetPlan {
  directory: string;
  plan: ApplyPlan;
  edits: Edit[];
}

/**
 * A check a dry run leaves out, so its plan may show what the apply refuses: the run-as user
 * of the bindings, which needs the user store, and the run-ended and asks-settled checks and
 * the starts waiting under a rule it replaces, which read the install database.
 */
export type PackApplyUnchecked = 'runAsUser' | 'runChecks' | 'waitingStarts';

/** How the text plan says each check was left out. */
const UNCHECKED_LINES: Record<PackApplyUnchecked, string> = {
  runAsUser:
    'run-as user not checked: a dry run opens no user store. The apply checks it before it writes bindings.',
  runChecks:
    'run-ended and asks-settled checks skipped: they read the install database, which a dry run does not open. The apply runs them before it writes anything.',
  waitingStarts:
    'waiting starts not checked: a dry run does not open the install database. A start that still waits under a rule of the old name is refused once the rule is replaced, and the apply names it. To let it start first, look for it with archon trigger list.',
};

/** Everything one `pack bindings --apply` changes, planned before anything is written. */
export interface PackApplyPlan {
  triggers: SetPlan & { left: LeftOut[]; clocks: readonly RegisteredClock[] };
  /**
   * `--out`, where every file is written; its `remove` is this pack's dropped files. `turnedOn`
   * names those of trigger bindings this apply registers.
   */
  out: SetPlan & { turnedOn: ReadonlySet<string> };
  timers: TimerPlan;
  events: SetPlan & Pick<EventsPlan, 'sources' | 'left' | 'open' | 'leftSettings'>;
  /** `--schedule`: install the new timers, not only report them. */
  scheduleNew: boolean;
  /** What the plan says about the repository's former names. */
  notes: readonly string[];
  /** The starts that wait under a rule of a former name, which their next drain refuses. */
  waiting: readonly WaitingUnderOldRule[];
  /** What this plan did not check; the apply checks each before it writes. */
  unchecked: readonly PackApplyUnchecked[];
}

/** Every binding the apply leaves off, of any kind. */
export function leftOut({
  triggers,
  timers,
  events,
}: {
  triggers: { left: LeftOut[] };
  timers: { left: LeftOut[] };
  events: { left: LeftBinding[] };
}): LeftOut[] {
  const offEvents = events.left.flatMap(binding => ('register' in binding ? [binding] : []));
  return [...triggers.left, ...timers.left, ...offEvents];
}

/** The flags `--apply` and `--dry-run` refuse together with others. */
export function assertApplyFlags(options: PackBindingsOptions): void {
  if (options.dryRun && !options.apply)
    throw new Error('--dry-run previews an apply; pass it with --apply.');
  if (options.schedule && !options.apply)
    throw new Error('--schedule installs the timers an apply adds; pass it with --apply.');
  if (options.source !== undefined && !options.apply)
    throw new Error(
      '--source names the event source an apply adds new event bindings to; pass it with --apply.'
    );
  // A partial set would read as the rest of the pack's bindings having been dropped.
  if (options.apply && options.only !== undefined)
    throw new Error(
      "--apply registers the pack's whole set for the repository, so it cannot take --only."
    );
}

/**
 * The pack's timers, each with the file its job reads: the pack's, or the edited one the apply
 * keeps in `--out`. An edited file that does not read refuses the apply, naming it.
 */
function packTimers(
  generated: readonly Generated[],
  { edited }: ApplyPlan
): { timers: Map<string, PackTimer>; refused: string[] } {
  const kept = new Map(edited.map(({ present }) => [present.file, present]));
  const timers = new Map<string, PackTimer>();
  const refused: string[] = [];
  for (const item of generated) {
    const edit = kept.get(item.path);
    const config = triggerConfigSchema.safeParse(edit?.value ?? item.document);
    if (config.success)
      timers.set(item.id, { configPath: resolve(item.path), config: config.data });
    else
      refused.push(
        `${item.path} was edited by hand and does not read as a timer: ${problemsText(config.error)}. Fix it, or delete it and apply again.`
      );
  }
  return { timers, refused };
}

/**
 * The timers to change: an installed job is found the way `trigger check` finds it, from the
 * scheduler's job definitions, and belongs to the apply only when the file it fires carries
 * this pack's and repository's provenance, wherever that file lives and whatever it is
 * named. That provenance's binding id says whether the pack keeps the timer. A kept timer's
 * job is replaced when it fires another file than the binding's own, or when its definition
 * records another interval: the job reads its file at each tick, so any other change to the
 * file needs no reschedule. The job of a dropped timer whose edited file is kept, one of
 * `keptFiles`, is kept with it. Reads files only; it never asks the scheduler.
 */
async function planTimers(
  timers: ReadonlyMap<string, PackTimer>,
  keptFiles: ReadonlySet<string>,
  { owned: found, fired }: TimerJobs,
  schedules: NativeScheduleOptions
): Promise<Omit<TimerPlan, 'left'>> {
  const owned = found.filter(
    ({ binding, configPath }) => timers.has(binding) || !keptFiles.has(configPath)
  );
  // A binding whose own file a job already fires needs no other job moved onto it.
  const placed = new Set(
    owned
      .filter(entry => timers.get(entry.binding)?.configPath === entry.configPath)
      .map(entry => entry.binding)
  );
  const plan: Omit<TimerPlan, 'left'> = { unschedule: [], reschedule: [], schedule: [] };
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

/** The files `plan` keeps although the pack has them otherwise, each with the way to drop it. */
function editsOf(
  { edited }: ApplyPlan,
  drop: (present: RegisteredFile, desired: DesiredFile | undefined) => string
): Edit[] {
  return edited.map(({ present, desired }) => ({
    name: ownName(present),
    file: present.file,
    dropped: desired === undefined,
    // A former file that is in use refuses the apply (`editedFormerRefusals`).
    keep:
      present.former !== undefined && desired !== undefined
        ? `make it again in ${desired.file}: nothing uses this file any more`
        : KEEP_EDIT,
    drop: drop(present, desired),
  }));
}

/** How to drop the edit of a file in `--out`, which nothing registers but a timer's job. */
function dropOutEdit({ file, value }: RegisteredFile, desired: DesiredFile | undefined): string {
  if (desired !== undefined) return `delete ${file} and apply again`;
  return isRecord(value) && value.schedule !== undefined
    ? `archon trigger schedule remove --config ${shellWord(file)}, then delete ${file}`
    : `delete ${file}`;
}

/** The kept files of the three sets. Dropping a registered one's edit registers its `--out` copy. */
function planEdits(
  triggers: ApplyPlan,
  out: ApplyPlan,
  { plan: events }: EventsPlan,
  left: readonly LeftOut[],
  { generated }: ApplyRequest
): Record<'triggers' | 'out' | 'events', Edit[]> {
  const outPaths = new Map(
    generated.map(({ path, document }) => [eventBindingId(document) ?? basename(path), path])
  );
  const editedOut = new Set(out.edited.map(({ present }) => present.file));
  const fromOut = (name: string, command: (path: string) => string): string => {
    const path = outPaths.get(name) ?? name;
    return editedOut.has(path)
      ? `delete ${path}, which was edited too, and apply again; then ${command(path)}`
      : command(path);
  };
  return {
    triggers: editsOf(triggers, ({ name, file, value }, desired) => {
      if (desired !== undefined)
        return fromOut(name, path => `archon trigger add ${shellWord(path)}`);
      const { bindingId } = eventFileIds(value);
      return bindingId === undefined
        ? `delete ${file}`
        : `archon trigger remove ${shellWord(bindingId)}`;
    }),
    out: editsOf(out, (present, desired) => {
      // Deleting the copy would make a binding the user left out look new to the next apply.
      const kept = left.find(({ file }) => file === present.file);
      if (kept === undefined) return dropOutEdit(present, desired);
      const labellers =
        kept.labellers === undefined ? '' : ', and --labellers when you want them kept';
      // One no apply has marked can be new to the next apply once its edit is gone.
      const registers = markOf(present) === undefined ? ', which can register it' : '';
      return `run this command without --apply and with --only ${present.pack?.binding ?? kept.name} --force${labellers}, then apply again${registers}`;
    }),
    events: editsOf(events, ({ name, value }, desired) => {
      const { sourceInstanceId } = eventFileIds(value);
      if (desired === undefined) return removeCommand(name, sourceInstanceId);
      const source =
        sourceInstanceId === undefined ? '' : ` --source ${shellWord(sourceInstanceId)}`;
      return fromOut(name, path => `archon event add ${shellWord(path)}${source}`);
    }),
  };
}

/** What `pack bindings --apply` was asked to do, beside the files it generated. */
export interface ApplyRequest {
  generated: readonly Generated[];
  runAsUserId: string;
  scope: ApplyScope;
  /** The checkout the bindings launch in. */
  cwd: string;
  outDir: string;
  force: boolean;
  scheduleNew: boolean;
  dryRun: boolean;
  /** The caller left the run-ended and asks-settled checks out, which the plan reports. */
  runChecksSkipped: boolean;
  /** `--labellers`, `--source` and the source a first event binding brings (`planEvents`). */
  labellers: string[] | undefined;
  /** `--time-zone`, for every clock binding; without it each keeps the zone its file has. */
  timeZone: string | undefined;
  source: string | undefined;
  defaultSource: EventSourceEntry;
}

/** One of the pack's trigger or timer files the apply leaves off; `command` turns it on. */
function leftFile({ path }: Generated, command: string): LeftOut {
  return { name: basename(path), file: path, register: `archon ${command} ${shellWord(path)}` };
}

/**
 * Everything the apply will change, read before anything is written. The triggers directory
 * holds the files the engine reads there (`registeredAs`), the owned event files the event
 * bindings, and `--out` every kind. All follow one rule (`planApply`), and the refusals of all
 * are thrown together, with the rewrites they hold back, before anything is written.
 * Every timer the apply installs is checked as its install would check it, so a timer is
 * never removed for a replacement that would be refused. Without `assertKnownRunAsUser`, as
 * in a dry run, which opens no user store, the run-as user is left unchecked, and `unchecked`
 * says so, beside the `runChecksSkipped` the caller reports.
 */
async function planPackApply(
  request: ApplyRequest,
  schedules: NativeScheduleOptions,
  assertKnownRunAsUser: ((config: TriggerConfig) => Promise<void>) | undefined
): Promise<PackApplyPlan> {
  const { scope, outDir, force, scheduleNew, timeZone } = request;
  const triggersDirectory = getTriggersPath();
  const { outBefore, copies, triggersBefore, jobs, eventsRequest, eventsRead, standing, notes } =
    await readInstalled(request, triggersDirectory, schedules);
  const held = new Map([...filesByName(outBefore), ...filesByName(triggersBefore)]);
  const generated = request.generated.map(item =>
    withHeldSettings(item, held.get(basename(item.path)), timeZone)
  );
  const isLeft = (item: Generated) => standing(item) === 'left';
  const triggerItems = generated.filter(item => registeredAs(item) !== null);
  const timerItems = generated.filter(({ kind }) => kind === 'timer');
  const triggers = planApply(
    triggerItems
      .filter(item => !isLeft(item))
      .map(item => ({ ...desiredFile(item), ...(standing(item) === 'new' && { isNew: true }) })),
    triggersBefore,
    scope,
    force
  );
  const { events, refused } = await planEvents(eventsRead, eventsRequest, standing, schedules);
  const off = {
    triggers: { left: triggerItems.filter(isLeft).map(item => leftFile(item, 'trigger add')) },
    timers: {
      left: timerItems
        .filter(isLeft)
        .map(item => leftFile(item, 'trigger schedule install --config')),
    },
    events,
  };
  const out = planApply(
    generated.map(item => {
      // An apply does not mark a timer; one that is off keeps saying who turned it off.
      const timerMark = isLeft(item) ? 'byHand' : undefined;
      const mark = item.kind === 'timer' ? timerMark : 'applied';
      return desiredFile(
        { ...item, document: withMark(item.document, mark) },
        events.leftSettings.get(eventBindingId(item.document) ?? '')
      );
    }),
    outBefore,
    scope,
    force
  );
  const turnedOn = new Set(
    triggerItems
      .filter(item => ['new', 'add'].includes(standing(item)))
      .map(({ path }) => basename(path))
  );
  const { timers: ownTimers, refused: badTimers } = packTimers(
    timerItems.filter(item => !isLeft(item)),
    out
  );
  assertNoRefusals(
    scope,
    [
      ...triggers.refused,
      ...zoneRefusals(triggers, timeZone),
      ...editedFormerRefusals(
        triggers,
        present => `archon trigger remove ${shellWord(basename(ownName(present), '.json'))}`,
        { files: copies, add: ({ file }) => `archon trigger add ${shellWord(file)}` }
      ),
      ...editedFormerRefusals(
        planApply(
          generated.map(item => desiredFile(item)),
          jobs.files,
          scope,
          force
        ),
        ({ file }) => `archon trigger schedule remove --config ${shellWord(file)}`
      ),
      ...out.refused,
      ...movedEditRefusals(generated, triggers, out),
      ...badTimers,
      ...refused,
    ],
    [
      ...rewriteLines(triggers, ''),
      ...rewriteLines(out, 'out'),
      ...rewriteLines(events.plan, 'events'),
    ]
  );
  const keptFiles = new Set(out.edited.map(({ present }) => resolve(present.file)));
  const timers = await planTimers(ownTimers, keptFiles, jobs, schedules);
  const installs = [
    ...timers.reschedule.map(({ timer }) => timer),
    ...(scheduleNew ? timers.schedule : []),
  ];
  for (const timer of installs)
    await checkTimer({
      ...timer,
      schedules,
      assertKnownRunAsUser: async () => assertKnownRunAsUser?.(timer.config),
    });
  const edits = planEdits(triggers, out, events, leftOut(off), request);
  return {
    triggers: {
      directory: triggersDirectory,
      plan: triggers,
      edits: edits.triggers,
      clocks: registeredClocks(triggers, new Date()),
      ...off.triggers,
    },
    out: { directory: outDir, plan: out, edits: edits.out, turnedOn },
    timers: { ...timers, ...off.timers },
    events: { ...events, edits: edits.events },
    scheduleNew,
    notes,
    waiting: [],
    unchecked: [
      ...(assertKnownRunAsUser === undefined && generated.length > 0 ? ['runAsUser' as const] : []),
      ...(request.runChecksSkipped ? ['runChecks' as const] : []),
      ...(request.dryRun && formerRules(triggers).length > 0 ? ['waitingStarts' as const] : []),
    ],
  };
}

/** Throws every reason the apply cannot run, and what it would have rewritten. */
function assertNoRefusals(
  scope: ApplyScope,
  refused: readonly string[],
  blocked: readonly string[]
): void {
  if (refused.length === 0) return;
  throw new Error(
    [
      `Cannot apply pack '${scope.key}' for ${scope.repository}:`,
      ...refused.map(line => `  ${line}`),
      // Named so an operator previewing an update sees which files are safe in the same pass.
      ...(blocked.length > 0
        ? ['Rewrites that wait until the refusals above are resolved:', ...blocked]
        : []),
      'Nothing was written.',
    ].join('\n')
  );
}

/** Writes the `--out` files the plan changes, each renamed into place. */
async function writeOut(files: readonly DesiredFile[]): Promise<void> {
  for (const { file, document } of files) await replaceFileAsync(file, fileText(document));
}

/**
 * Carries out a plan. `--out` is written first, since a timer's job reads its file there, but
 * for the event files: until a binding is registered, its copy is what holds the labellers it
 * was written with, so an apply that fails before that leaves it for the next one. The mark of a
 * trigger this apply registers (`pack-apply-standing`) is written last too: marked and not
 * running, it would read as removed. A timer's job is removed before its file, so no tick fires
 * a file that is gone. A reschedule replaces the job, which keeps the old one listed when the
 * install fails, so running the apply again finds it to replace. The hosts the new event
 * bindings name are recorded last: `changeTriggerFiles` ran before they were written.
 */
async function executePackApply(
  plan: PackApplyPlan,
  schedules: NativeScheduleOptions,
  assertKnownRunAsUser: (config: TriggerConfig) => Promise<void>
): Promise<void> {
  const out = writes(plan.out.plan);
  await mkdir(plan.out.directory, { recursive: true });
  const { turnedOn } = plan.out;
  await writeOut(
    out
      .filter(({ kind }) => kind !== 'event')
      .map(file =>
        turnedOn.has(file.name) ? { ...file, document: withMark(file.document, undefined) } : file
      )
  );
  await executeApply(plan.triggers.plan);
  const request = (timer: PackTimer) => ({
    ...timer,
    schedules,
    assertKnownRunAsUser: () => assertKnownRunAsUser(timer.config),
  });
  for (const { job } of plan.timers.unschedule) await unscheduleJob(job, schedules);
  for (const { job, timer } of plan.timers.reschedule) await replaceTimer(job.job, request(timer));
  if (plan.scheduleNew)
    for (const timer of plan.timers.schedule) await installTimer(request(timer));
  await executeEvents(plan.events);
  await writeOut(out.filter(({ kind, name }) => kind === 'event' || turnedOn.has(name)));
  for (const file of removals(plan.out.plan)) await rm(file.file, { force: true });
  await rememberFileHosts(recordedHosts);
}

/**
 * Plans the apply and, unless `dryRun`, carries it out (`executePackApply`). The user store,
 * which checks the run-as user, is never opened in a dry run: opening it can create the
 * install's database.
 */
export async function applyPack(
  request: ApplyRequest,
  schedules: NativeScheduleOptions
): Promise<PackApplyPlan> {
  let host: Promise<CliReaders> | undefined;
  const knownRunAsUser = async (config: TriggerConfig) =>
    assertKnownRunAsUser(await (host ??= createCliCommandHost()), config);
  const plan = await planPackApply(request, schedules, request.dryRun ? undefined : knownRunAsUser);
  if (request.dryRun) return plan;
  if (request.generated.length > 0) {
    const users = (await (host ??= createCliCommandHost())).records.users;
    const refusal = await bindingRefusal({ runAsUserId: request.runAsUserId }, knownUserIn(users));
    // Nothing is written yet, so the fix is the flag, not the binding's `runAsUserId`.
    if (refusal !== null) {
      const fix = 'pass --run-as <user-id>; `archon trigger whoami` prints yours';
      throw new Error(refusalText({ ...refusal, fix }));
    }
  }
  // A rewrite changes no binding, and an old-format file has no `binding.launch` to compare with.
  const changed = writes({ ...plan.out.plan, rewrite: [] });
  await checkReplacedFiles(
    // The run config a file of the old name had is read there.
    changed.map(({ file, present, document }) => ({ path: present?.file ?? file, document })),
    true
  );
  const rules = formerRules(plan.triggers.plan);
  const waiting = rules.length > 0 ? await waitingUnder(rules, await createCliStoreReader()) : [];
  await executePackApply(plan, schedules, knownRunAsUser);
  return { ...plan, waiting };
}

/** One plan line: the verb, tagged with the directory unless it is the triggers directory. */
function planLine(verb: string, name: string, where: string): string {
  const tag = where === '' ? '' : ` (${where})`;
  return `  ${`${verb}${tag}`.padEnd('take over'.length + tag.length)} ${name}`;
}

function rewriteLines(plan: ApplyPlan, where: string): string[] {
  return plan.rewrite.map(item => `${planLine('rewrite', item.name, where)} (same binding)`);
}

/** Beside a change to an `--out` file from before a pack's files recorded their digest. */
const unrecorded = (file: RegisteredFile | undefined, where: string): string =>
  where === 'out' && file?.pack !== undefined && file.pack.digest === undefined
    ? ' (no record of whether it was edited)'
    : '';

/** One set's plan as lines, one per file it changes or keeps, then a count of each kind. */
function fileLines({ plan, edits }: SetPlan, where: string): string[] {
  const tag = where === '' ? '' : ` (${where})`;
  const line = (verb: string, name: string) => planLine(verb, name, where);
  const count = (files: readonly unknown[], verb: string) => `${String(files.length)} ${verb}`;
  return [
    ...plan.add.map(item => `${line('add', item.name)}${item.isNew ? ' (new in the pack)' : ''}`),
    ...plan.replace.map(
      item =>
        `${line('replace', item.name)}${item.present?.former === undefined ? '' : ` (was ${item.present.former})`}${unrecorded(item.present, where)}`
    ),
    ...plan.takeOver.map(item => `${line('take over', item.name)} (written by hand; --force)`),
    ...rewriteLines(plan, where),
    ...plan.remove.map(file => `${line('remove', ownName(file))}${unrecorded(file, where)}`),
    ...edits.flatMap(edit => [
      `${line('keep', edit.name)} (edited by hand; the pack ${edit.dropped ? 'dropped it' : 'has it otherwise'}): ${edit.file}`,
      `    to keep the edit: ${edit.keep}`,
      `    to drop the edit: ${edit.drop}`,
    ]),
    `${[
      count(plan.add, 'to add'),
      count(plan.replace, 'to replace'),
      count(plan.takeOver, 'to take over'),
      count(plan.rewrite, 'to rewrite'),
      count(plan.remove, 'to remove'),
      count(edits, 'edited and kept'),
      count(plan.unchanged, 'unchanged'),
    ].join(', ')}${tag}.`,
  ];
}

/** A binding the apply leaves as it is, and the command that changes that. */
function leftLine(binding: LeftBinding): string {
  if ('remove' in binding)
    return `  the pack dropped ${binding.name}, but ${binding.file} was written by hand, so it stays registered. To remove it: ${binding.remove}`;
  const { labellers } = binding;
  const who =
    labellers === undefined
      ? ''
      : labellers === null
        ? ' (anyone the pack itself does not rule out can then start it by adding its label; to limit it, add --labellers <login,...>)'
        : ` (only ${labellers.join(', ')} can then start it by adding its label)`;
  return `  left out: ${binding.name} is off here, and no apply turns it back on. After the apply, this does: ${binding.register}${who}`;
}

/** The event bindings' plan as lines, with the sources they are with. */
function eventLines(events: PackApplyPlan['events']): string[] {
  const { plan, sources, left, open } = events;
  const used = Object.values(plan).some(files => files.length > 0);
  if (!used && left.length === 0) return [];
  return [
    ...sources.map(({ entry: { sourceInstanceId: id, module, observe }, created }) => {
      const reads =
        observe === undefined
          ? `does not observe; to poll it: archon event source set ${shellWord(id)} --every <seconds>`
          : `polled every ${String(observe.everySeconds)}s`;
      return `  ${created ? 'add source' : 'event source'} ${id} (${module}, ${reads})`;
    }),
    ...fileLines(events, 'events'),
    ...open.map(
      name =>
        `  no labellers are set on ${name}: anyone the pack itself does not rule out can start it by adding its label. To limit it: archon event set ${shellWord(name)} --labellers <login,...>`
    ),
    ...left.map(leftLine),
  ];
}

/**
 * The plan as lines: the triggers directory, `--out`, the event bindings, the timers and what
 * the plan left unchecked.
 */
export function planLines(plan: PackApplyPlan): string[] {
  const { timers } = plan;
  const interval = (seconds: number | undefined) =>
    seconds === undefined ? 'unknown' : `${String(seconds)}s`;
  return [
    ...plan.notes.map(note => `  ${note}`),
    ...fileLines(plan.triggers, ''),
    ...plan.triggers.clocks.map(clockLine),
    ...plan.triggers.left.map(leftLine),
    ...fileLines(plan.out, 'out'),
    ...eventLines(plan.events),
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
    ...timers.left.map(leftLine),
    ...plan.waiting.map(
      ({ startId, workflow, item, rule }) =>
        `  waiting start ${startId ?? '(no id)'} of ${workflow ?? 'an unknown workflow'}${item === null ? '' : ` on ${item}`} was made by ${rule}, which is replaced, so it will be refused. If its work is still wanted, start it by hand${startId === null ? '' : ` with the inputs archon start inspect ${startId} shows`}.`
    ),
    ...plan.unchecked.map(item => `  ${UNCHECKED_LINES[item]}`),
    `${String(timers.unschedule.length)} to unschedule, ${String(timers.reschedule.length)} to reschedule, ${String(plan.scheduleNew ? timers.schedule.length : 0)} to schedule.`,
  ];
}

/** Of the bindings a plan adds, those the pack gained since an earlier apply. */
const newNames = ({ add }: ApplyPlan): string[] =>
  add.flatMap(({ name, isNew }) => (isNew ? [name] : []));

/** One set's changes in `--json`: the names of each kind. */
function fileChanges({ plan, edits }: SetPlan) {
  return {
    added: plan.add.map(item => item.name),
    replaced: plan.replace.map(item => item.name),
    /** Of `replaced`, those that took the place of a file of the repository's old name. */
    renamed: plan.replace.flatMap(({ name, present }) =>
      present?.former === undefined ? [] : [{ from: present.former, to: name }]
    ),
    takenOver: plan.takeOver.map(item => item.name),
    rewritten: plan.rewrite.map(item => item.name),
    removed: plan.remove.map(ownName),
    unchanged: plan.unchanged.map(item => item.name),
    edited: edits,
  };
}

/** `applied` in `pack bindings --apply --json`: what each change touched. */
export function appliedJson(plan: PackApplyPlan, dryRun: boolean) {
  const configPaths = (timers: readonly { configPath: string }[]) =>
    timers.map(timer => timer.configPath);
  return {
    dryRun,
    directory: plan.triggers.directory,
    ...fileChanges(plan.triggers),
    new: newNames(plan.triggers.plan),
    clocks: plan.triggers.clocks,
    left: plan.triggers.left,
    out: { directory: plan.out.directory, ...fileChanges(plan.out) },
    timers: {
      unscheduled: configPaths(plan.timers.unschedule),
      rescheduled: configPaths(plan.timers.reschedule.map(({ timer }) => timer)),
      scheduled: plan.scheduleNew ? configPaths(plan.timers.schedule) : [],
      notScheduled: plan.scheduleNew ? [] : configPaths(plan.timers.schedule),
      left: plan.timers.left,
    },
    events: {
      directory: plan.events.directory,
      sources: plan.events.sources.map(({ entry, file, created }) => ({
        id: entry.sourceInstanceId,
        file,
        created,
        everySeconds: entry.observe?.everySeconds ?? null,
      })),
      ...fileChanges(plan.events),
      new: newNames(plan.events.plan),
      left: plan.events.left,
      open: plan.events.open,
    },
    notes: plan.notes,
    waiting: plan.waiting,
    unchecked: plan.unchecked,
  };
}

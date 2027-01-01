/**
 * The event bindings of `archon pack bindings --apply`: what the apply changes in the owned
 * event files (`event-files`), by the rule every other set of files follows (`planApply`).
 *
 * A binding is matched by its id. It stays with the source that has it and keeps its settings.
 * Which of the pack's bindings run is the user's choice too (`pack-apply-standing`). Only a
 * binding being added needs a source chosen, and the install's first one gets the default source.
 * No apply widens who may start work: a new label binding takes the labellers the pack's
 * others have.
 */
import {
  eventBindingFileSchema,
  type EventFiles,
  eventFileIds,
  type EventSourceEntry,
  newEventFilePath,
  placeEventFile,
  removeEventFile,
} from '@archon/core/workflows/event-files';
import { problemsText } from '@archon/core/workflows/config-problems';
import { basename } from 'node:path';
import { EVENT_MOVE_COMMAND } from '@archon/core/workflows/old-event-sources';
import { sameForgeLogin } from '@archon/forge';
import { isRecord } from '@archon/paths/record';
import { shellWord } from '@archon/paths/shell-word';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { unmovedFiles } from './event-move';
import {
  type Document,
  type HeldBinding,
  loadProblem,
  oneSource,
  type PlannedSource,
  plannedSource,
  registeredDocument,
  sourceIds,
} from './event-registration';
import { editedFormerRefusals, type FormerFiles } from './pack-apply-former';
import {
  type ApplyPlan,
  type ApplyScope,
  type DesiredFile,
  filesByName,
  ownedBy,
  ownName,
  type PackFile,
  planApply,
  provenanceOf,
  type RegisteredFile,
  removals,
  withEdits,
  writes,
} from './pack-apply-plan';
import { type LeftOut, type Standing, withMark } from './pack-apply-standing';
import { eventBindingId, generatedPart, isLabelBinding, sortedJson } from './pack-generated';
import type { Generated } from './pack-next-steps';

/** A binding the pack dropped whose registered file, written by hand, differs from its copy. */
interface LeftRegistered {
  name: string;
  file: string;
  remove: string;
}
export type LeftBinding = LeftOut | LeftRegistered;

export interface EventsPlan {
  directory: string;
  /** Named by binding id. */
  plan: ApplyPlan;
  sources: PlannedSource[];
  /** Bindings the apply leaves as they are, each with the command that changes that. */
  left: LeftBinding[];
  /** New label bindings no list of labellers limits. */
  open: string[];
  /** The settings the user chose for bindings left out, by id: only their `--out` copies keep them. */
  leftSettings: ReadonlyMap<string, Document>;
}

export interface EventsRequest {
  generated: readonly Generated[];
  /** The install's event files. */
  files: EventFiles;
  /** The pack's files for the repository in `--out`, before the apply writes there. */
  copies: readonly RegisteredFile[];
  /** Names a file from before the repository was renamed (`pack-apply-former`). */
  renamed: FormerFiles['renamed'];
  scope: ApplyScope;
  force: boolean;
  /** `--labellers`: set on every label binding the pack has. */
  labellers: string[] | undefined;
  /** `--source`: where a binding the install does not have yet goes. */
  source: string | undefined;
  /** What the install gets when no source can take the pack's bindings. */
  defaultSource: EventSourceEntry;
}

type HeldEvent = RegisteredFile & HeldBinding;
type Copies = ReadonlyMap<string, PackFile & RegisteredFile>;

export const removeCommand = (id: string, source: string | undefined): string =>
  `archon event remove ${shellWord(id)}${source === undefined ? '' : ` --source ${shellWord(source)}`}`;

/**
 * The registered bindings. One without `pack` that equals the pack's own `--out` copy was
 * registered from it, by hand or by `event move`, so it counts as the pack's. So does one that
 * differs from a copy from before a rename: the pack writes no file of that name any more, so
 * nothing else would say that it runs beside its successor.
 */
function heldEvents({
  files,
  copies,
  renamed,
}: Pick<EventsRequest, 'files' | 'copies' | 'renamed'>): HeldEvent[] {
  const byOwnId = new Map(copies.map(copy => [basename(ownName(copy), '.json'), copy]));
  const held = files.bindings.flatMap(({ file, value }) => {
    const { bindingId: name, sourceInstanceId } = eventFileIds(value);
    if (name === undefined) return [];
    const part = generatedPart(value, 'event');
    const copy = byOwnId.get(name);
    const registeredFrom =
      copy && (copy.former !== undefined || sortedJson(copy.part) === sortedJson(part))
        ? copy
        : undefined;
    const pack = provenanceOf(value) ?? registeredFrom?.pack;
    return [
      renamed({ name, file, value, part, pack, sourceInstanceId }, ({ path }) =>
        basename(path, '.json')
      ),
    ];
  });
  return withEdits(held, file => byOwnId.get(ownName(file)));
}

const settingsOf = ({ value }: PackFile): Record<string, unknown> | undefined =>
  isRecord(value) && isRecord(value.settings) ? value.settings : undefined;

function labellersOf(settings: Record<string, unknown> | undefined): string[] | undefined {
  const logins = settings?.labellers;
  return Array.isArray(logins) && logins.length > 0 ? logins.map(String) : undefined;
}

function sameLogins(a: readonly string[], b: readonly string[]): boolean {
  const within = (some: readonly string[], all: readonly string[]) =>
    some.every(login => all.some(other => sameForgeLogin(other, login)));
  return within(a, b) && within(b, a);
}

/** Each list of labellers the pack's label bindings for the repository have, once. */
function packLabellers(files: readonly PackFile[]): string[][] {
  const lists: string[][] = [];
  for (const file of files) {
    const logins = isLabelBinding(file.part) ? labellersOf(settingsOf(file)) : undefined;
    if (logins && !lists.some(list => sameLogins(list, logins))) lists.push(logins);
  }
  return lists;
}

/**
 * The source for a binding the install does not have: the one named, the one with the pack's
 * other bindings, the only one that can take it, or, when none can, the default. A source of a
 * plugin named by path may serve the same events and hold bindings Archon cannot list, so it
 * is never chosen, and never passed over, without being named.
 */
function sourceForNew(
  { sources }: EventFiles,
  held: readonly HeldEvent[],
  { scope, source: named, defaultSource }: EventsRequest
): { id: string } | { refused: string } {
  const known = named ?? oneSource(held.filter(file => ownedBy(file, scope)));
  if (known !== undefined) return { id: known };
  const { module, sourceInstanceId: id } = defaultSource;
  const able = sources.filter(({ value }) => {
    const other = isRecord(value) ? value.module : undefined;
    return typeof other !== 'string' || !other.startsWith('archon:') || other === module;
  });
  const [only, ...more] = able;
  if (only === undefined) {
    const taken = sources.some(({ value }) => eventFileIds(value).sourceInstanceId === id);
    return taken
      ? {
          refused: `Event source '${id}' is not ${module}, so it cannot take the pack's event bindings, and its id is the one a new source would get. Add a ${module} source under another id with archon event source add <file>, then pass --source <id>.`,
        }
      : { id };
  }
  if (more.length === 0 && only.entry?.module === module)
    return { id: only.entry.sourceInstanceId };
  return {
    refused: `The new event bindings could belong to more than one event source. Name theirs with --source <id>: ${sourceIds(able)}${sources.some(({ value }) => eventFileIds(value).sourceInstanceId === id) ? '' : `, or ${id} for a new ${module} source`}.`,
  };
}

/** Why a source does not load with the bindings the plan writes to it. */
async function sourceProblems(
  { entry }: PlannedSource,
  written: readonly DesiredFile[]
): Promise<string[]> {
  const bindings = [];
  for (const { file, document } of written) {
    if (document.sourceInstanceId !== entry.sourceInstanceId) continue;
    const read = eventBindingFileSchema.safeParse(document);
    if (!read.success) return [`${file}: ${problemsText(read.error)}`];
    const { binding, settings } = read.data;
    bindings.push({ binding, ...(settings && { settings }) });
  }
  const problem = bindings.length === 0 ? undefined : await loadProblem(entry, bindings);
  return problem === undefined ? [] : [problem];
}

/** What the plan is made from: the install's event files, and the pack's bindings by id. */
export interface EventsRead {
  files: EventFiles;
  held: HeldEvent[];
  copies: Copies;
  wanted: ReadonlyMap<string, Generated>;
  /** The registered bindings that are the pack's for the repository, now or before. */
  siblings: HeldEvent[];
}

export function readEvents(
  request: Pick<EventsRequest, 'generated' | 'files' | 'copies' | 'renamed' | 'scope'>
): EventsRead {
  const { generated, files, scope } = request;
  const copies = new Map(
    [...filesByName(request.copies)].flatMap(([name, file]) =>
      eventBindingId(file.value) === undefined ? [] : [[basename(name, '.json'), file] as const]
    )
  );
  const wanted = new Map(
    generated.flatMap(item => {
      const id = item.kind === 'event' ? eventBindingId(item.document) : undefined;
      return id === undefined ? [] : [[id, item] as const];
    })
  );
  const held = heldEvents(request);
  // An id names the pack and repository too, so a file of one without `pack` is a sibling.
  const siblings = held.filter(
    file => ownedBy(file, scope) || wanted.has(file.name) || copies.has(file.name)
  );
  return { files, held, copies, wanted, siblings };
}

/**
 * The settings each of the pack's bindings is registered with: what `--labellers` sets now, or
 * what it has. A label binding the install does not have, or has under another event, takes
 * the labellers its `--out` copy was written with, or the one list the pack's others have; when
 * they differ, the user says. `inherited` settings have that one list, which each apply reads
 * again.
 */
function chooseSettings(
  { copies, siblings }: EventsRead,
  { labellers }: EventsRequest
): (
  id: string,
  item: Generated,
  before: HeldEvent | undefined
) => { settings: Document | undefined; inherited?: true; refused?: string } {
  const unregistered = [...copies].flatMap(([id, copy]) =>
    siblings.some(({ name }) => name === id) ? [] : [copy]
  );
  const registered = packLabellers(siblings);
  const lists = registered.length > 0 ? registered : packLabellers(unregistered);
  return (id, item, before) => {
    const from = before ?? copies.get(id);
    const settings = from && settingsOf(from);
    if (!isLabelBinding(item.document.binding)) return { settings };
    if (labellers !== undefined) return { settings: { ...settings, labellers } };
    if (isLabelBinding(before?.part) || labellersOf(settings) !== undefined) return { settings };
    const [list, ...others] = lists;
    if (others.length > 0)
      return {
        settings,
        refused: `New label binding '${item.id}' has no labellers yet, and the pack's others differ (${lists.map(logins => logins.join(', ')).join('; ')}). Say who may start it: run this command without --apply and with --only ${item.id} --force --labellers <login,...>, then apply again. Or pass --labellers here to set one list on all of them.`,
      };
    return list === undefined
      ? { settings }
      : { settings: { ...settings, labellers: list }, inherited: true };
  };
}

/**
 * A binding the apply leaves out. The labellers planned for it are both what its line says and
 * what its command sets: its `--out` copy may lack them, since an apply keeps an edited one. When
 * several sources could take it, `event add` asks which.
 */
function leftOut(
  name: string,
  { path, document }: Generated,
  { settings, inherited }: ReturnType<ReturnType<typeof chooseSettings>>,
  source: ReturnType<typeof sourceForNew>
): LeftOut & { settings?: Document } {
  const labellers = isLabelBinding(document.binding) ? (labellersOf(settings) ?? null) : undefined;
  const limit = labellers ? ` --labellers ${shellWord(labellers.join(','))}` : '';
  const named = 'refused' in source ? '' : ` --source ${shellWord(source.id)}`;
  return {
    name,
    file: path,
    register: `archon event add ${shellWord(path)}${named}${limit}`,
    ...(labellers !== undefined && { labellers }),
    ...(settings && !inherited && { settings }),
  };
}

/** One of the pack's bindings as its owned file will hold it, or why it cannot be planned. */
function desiredEvent(
  id: string,
  item: Generated,
  before: HeldEvent | undefined,
  source: ReturnType<typeof sourceForNew>,
  { settings, refused }: ReturnType<ReturnType<typeof chooseSettings>>,
  newPath: (ids: { sourceInstanceId: string; bindingId: string }) => string
): DesiredFile | { refused: string[] } {
  if ('refused' in source || refused !== undefined)
    return {
      refused: [...('refused' in source ? [source.refused] : []), ...(refused ? [refused] : [])],
    };
  return {
    name: id,
    file:
      before === undefined || before.former !== undefined
        ? newPath({ sourceInstanceId: source.id, bindingId: id })
        : before.file,
    kind: 'event',
    document: registeredDocument(
      before?.value,
      withMark(item.document, 'applied'),
      source.id,
      settings
    ),
    ...(isLabelBinding(item.document.binding) && {
      beforeForce: `--force replaces its binding and keeps its settings, so first set a label or labellers you wrote into the binding: archon event set ${shellWord(id)} --source ${shellWord(source.id)} --label <name> --labellers <login,...>.`,
    }),
  };
}

/** The files that register binding `id`: those from before a rename only when it has no other. */
function registrationsOf(held: readonly HeldEvent[], id: string): HeldEvent[] {
  const named = held.filter(({ name }) => name === id);
  const own = named.filter(({ former }) => former === undefined);
  return own.length > 0 ? own : named;
}

/** What the apply does with each of the pack's bindings: write it, leave it out, or refuse. */
function desiredEvents(
  read: EventsRead,
  request: EventsRequest,
  standingOf: (item: Generated) => Standing
): { desired: DesiredFile[]; left: (LeftOut & { settings?: Document })[]; refused: string[] } {
  const { files, held, wanted } = read;
  const left: (LeftOut & { settings?: Document })[] = [];
  const refused: string[] = [];
  const desired: DesiredFile[] = [];
  const forNew = sourceForNew(files, held, request);
  const settingsFor = chooseSettings(read, request);
  // Two new bindings must not be given one path.
  const bindings: { file: string }[] = [...files.bindings];
  for (const [id, item] of wanted) {
    const [before, ...others] = registrationsOf(held, id);
    if (before !== undefined && others.length > 0) {
      refused.push(
        `Event binding ${ownName(before)} is registered with more than one source, so one event can start it twice. Keep one: ${[before, ...others].map(file => removeCommand(ownName(file), file.sourceInstanceId)).join(', or ')}.`
      );
      continue;
    }
    const chosen = settingsFor(id, item, before);
    const standing = standingOf(item);
    if (standing === 'left') {
      left.push(leftOut(id, item, chosen, forNew));
      continue;
    }
    const known = before?.sourceInstanceId;
    const source = known === undefined ? forNew : { id: known };
    const event = desiredEvent(id, item, before, source, chosen, ids =>
      newEventFilePath({ ...files, bindings }, 'binding', ids)
    );
    if ('refused' in event) refused.push(...event.refused);
    else {
      bindings.push({ file: event.file });
      desired.push(standing === 'new' ? { ...event, isNew: true } : event);
    }
  }
  return { desired, left, refused };
}

/** Why the plan cannot run although its files allow it. */
function planRefusals(
  plan: ApplyPlan,
  { files, held, wanted }: EventsRead,
  { copies, labellers }: EventsRequest
): string[] {
  const missing = [...wanted.keys()].some(id => !held.some(({ name }) => name === id));
  const unread = files.bindings.filter(
    ({ value }) => missing && eventFileIds(value).bindingId === undefined
  );
  const unset = plan.edited.filter(
    ({ present, desired }) =>
      labellers !== undefined &&
      desired !== undefined &&
      present.former === undefined &&
      isLabelBinding(present.part) &&
      !sameLogins(labellersOf(settingsOf(present)) ?? [], labellers)
  );
  const sourceOf = ({ value }: RegisteredFile) => eventFileIds(value).sourceInstanceId;
  return [
    ...editedFormerRefusals(plan, present => removeCommand(ownName(present), sourceOf(present)), {
      files: copies,
      add: (copy, present) => {
        const source = sourceOf(present);
        return `archon event add ${shellWord(copy.file)}${source === undefined ? '' : ` --source ${shellWord(source)}`}`;
      },
    }),
    ...unread.map(
      ({ file, fault }) =>
        `${fault?.reason ?? file}. It may hold one of the pack's bindings, which would then be registered twice: ${fault?.fix ?? 'fix it'}.`
    ),
    ...unset.map(
      ({ present }) =>
        `${present.file} was edited by hand, so this apply keeps it and does not set its labellers. Set them first: archon event set ${shellWord(present.name)} --labellers ${shellWord((labellers ?? []).join(','))}`
    ),
  ];
}

/** Everything the apply changes in the owned event files, and why it cannot run. */
export async function planEvents(
  read: EventsRead,
  request: EventsRequest,
  standingOf: (item: Generated) => Standing,
  schedules: NativeScheduleOptions
): Promise<{ events: EventsPlan; refused: string[] }> {
  const { files, held, copies, wanted } = read;
  const { desired, left, refused } = desiredEvents(read, request, standingOf);
  if (wanted.size > 0 || copies.size > 0)
    for (const file of await unmovedFiles(schedules))
      refused.push(
        `This install still names ${file}, which Archon no longer reads and which may hold the pack's event bindings. Move them in first, so none is registered twice: ${EVENT_MOVE_COMMAND}`
      );
  const plan = planApply(desired, held, request.scope, request.force);
  refused.push(...plan.refused, ...planRefusals(plan, read, request));

  const sources: PlannedSource[] = [];
  for (const id of new Set(desired.map(({ document }) => String(document.sourceInstanceId)))) {
    const source = plannedSource(files, id, request.defaultSource);
    if ('refused' in source) refused.push(source.refused);
    else {
      sources.push(source);
      refused.push(...(await sourceProblems(source, writes(plan))));
    }
  }
  const events: EventsPlan = {
    directory: files.directory,
    plan,
    sources,
    left: [
      ...left.map(({ settings: _settings, ...binding }) => binding),
      ...held.flatMap(({ name, file, pack, sourceInstanceId }) =>
        pack === undefined && copies.has(name) && !wanted.has(name)
          ? [{ name, file, remove: removeCommand(name, sourceInstanceId) }]
          : []
      ),
    ],
    leftSettings: new Map(
      left.flatMap(({ name, settings }) => (settings === undefined ? [] : [[name, settings]]))
    ),
    open: writes(plan).flatMap(({ name, document, present }) =>
      isLabelBinding(document.binding) &&
      !isLabelBinding(present?.part) &&
      labellersOf(isRecord(document.settings) ? document.settings : undefined) === undefined
        ? [name]
        : []
    ),
  };
  return { events, refused: [...new Set(refused)] };
}

/**
 * Carries out the plan: the source a new binding needs before the binding, and removals last,
 * so no pass of a watcher finds a binding without its source or a replaced one gone.
 */
export async function executeEvents({ directory, plan, sources }: EventsPlan): Promise<void> {
  for (const { created, file, entry } of sources)
    if (created) await placeEventFile(directory, file, entry);
  for (const { file, document } of writes(plan)) await placeEventFile(directory, file, document);
  for (const { file } of removals(plan)) await removeEventFile(file);
}

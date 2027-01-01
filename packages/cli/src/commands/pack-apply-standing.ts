/**
 * Which of a pack's bindings run on an install is the operator's choice. This is the one rule by
 * which `archon pack bindings --apply` keeps to it, for every kind of binding: the first apply
 * offers all of them, a later one adds those the pack has gained, and one the operator removed
 * stays out, whatever the pack changes in it, until they turn it on again.
 *
 * The record is a mark on the binding's own copy in `--out`: `applied` on each trigger and event
 * binding an apply offered, `byHand` on one the operator registered with `trigger add` or `event
 * add`, or a timer they turned off with `trigger schedule remove` (`recordByHand`). A marked copy
 * that runs nowhere was turned off. Only `applied` says that an apply ran. The mark is found by
 * the pack's binding id, so a removed binding also stays out under a renamed or added outcome, or
 * as another kind.
 *
 * A copy without the mark can still have been offered, since an apply keeps an edited copy as it
 * is, and releases that marked only event copies applied triggers too (`offeredUnmarked`).
 */
import { basename, resolve } from 'node:path';
import { isRecord } from '@archon/paths/record';
import { replaceFileAsync } from '@archon/paths/replace-file';
import type { TriggerProvenance } from '@archon/workflows/schemas/trigger-provenance';
import { type PackFile, readPackFile, type RegisteredFile } from './pack-apply-plan';
import { eventBindingId, fileText } from './pack-generated';
import type { Generated } from './pack-next-steps';

/** One of the pack's bindings that is off on this install, which the apply does not turn on. */
export interface LeftOut {
  /** The binding id of an event binding, the file name of any other. */
  name: string;
  /** Its copy in `--out`, which is there once the apply has run. */
  file: string;
  /** Registers or schedules `file`; for a label binding with `labellers`, whatever the file has. */
  register: string;
  /** Of a label binding: who alone may start it once registered; null for anyone. */
  labellers?: string[] | null;
}

/**
 * `registered`: it runs. When it does not: `left` stays out, `new` is one the pack gained since an
 * earlier apply, and `add` is one of an install no apply is known to have offered any.
 * A timer is never `new`: only `--schedule` installs one.
 */
export type Standing = 'registered' | 'left' | 'new' | 'add';

/** The install before the apply. */
export interface Installed {
  /** The pack's files for the repository in `--out`, and those from before it was renamed. */
  copies: readonly RegisteredFile[];
  /** The names (`PackFile.name`) of the pack's registered event bindings. */
  events: ReadonlySet<string>;
  /** The name (`PackFile.name`) of every file in the triggers directory. */
  triggers: ReadonlySet<string>;
  /** The binding ids the pack's installed timer jobs name, and every file a job fires. */
  timers: { owned: readonly { binding: string }[]; fired: ReadonlySet<string> };
  /** Rules from before a rename run here, and no copy says which others the operator turned off. */
  choicesUnknown: boolean;
}

/** One of the pack's files: its binding, its name in `--out` and where it is. */
interface Placed {
  id: string;
  name: string;
  path: string;
}
type Kind = 'event' | 'trigger' | 'timer';

function kindOf(document: unknown): Kind {
  if (eventBindingId(document) !== undefined) return 'event';
  return isRecord(document) && document.schedule !== undefined ? 'timer' : 'trigger';
}

type Mark = 'applied' | 'byHand';

/** The mark a pack's file has: at most one. */
export function markOf({ pack }: Pick<PackFile, 'pack'>): Mark | undefined {
  if (pack?.applied === true) return 'applied';
  return pack?.byHand === true ? 'byHand' : undefined;
}

const applied = (copy: PackFile): boolean => markOf(copy) === 'applied';

/**
 * Whether an apply offered the binding of a copy it did not mark. An edited event copy: yes. A
 * trigger copy, only where an apply marked another copy: when it was edited, or when no trigger
 * copy is marked, so the last apply was by a release that marked only event copies. That
 * release's predecessors wrote fire-only files without registering them, so one of those (no
 * `on`) says nothing.
 */
function offeredUnmarked(
  copies: readonly RegisteredFile[],
  applyRan: boolean
): (copy: RegisteredFile) => boolean {
  const triggersMarked = copies.some(copy => applied(copy) && kindOf(copy.value) === 'trigger');
  return ({ value, edited }) => {
    const kind = kindOf(value);
    if (kind === 'event') return edited;
    if (kind === 'timer' || !applyRan) return false;
    return edited || (!triggersMarked && isRecord(value) && value.on !== undefined);
  };
}

/** How each file the pack generates stands on the install, by the rule above. */
export function standingOf({
  copies,
  events,
  triggers,
  timers,
  choicesUnknown,
}: Installed): (item: Generated) => Standing {
  const timerIds = new Set(timers.owned.map(({ binding }) => binding));
  const runsAs: Record<Kind, (file: Placed) => boolean> = {
    event: ({ name }) => events.has(basename(name, '.json')),
    trigger: ({ name }) => triggers.has(name),
    timer: ({ id, path }) => timerIds.has(id) || timers.fired.has(resolve(path)),
  };
  // Of any kind: a binding still runs as what it was until the apply that changes its kind.
  const runs = (file: Placed) => Object.values(runsAs).some(running => running(file));
  const applyRan = copies.some(applied);
  const offered = offeredUnmarked(copies, applyRan);
  const removed = new Set(
    copies.flatMap(copy => {
      const { file: path, name, pack } = copy;
      if (pack === undefined || (markOf(copy) === undefined && !offered(copy))) return [];
      return runs({ id: pack.binding, name, path }) ? [] : [pack.binding];
    })
  );
  const eventsMarked = copies.some(copy => applied(copy) && kindOf(copy.value) === 'event');
  return item => {
    const kind = kindOf(item.document);
    if (runsAs[kind]({ ...item, name: basename(item.path) })) return 'registered';
    // Turning on a rule that was off spends money nobody asked for, so the operator does it.
    if (removed.has(item.id) || choicesUnknown) return 'left';
    if (kind === 'timer') return 'add';
    if (kind === 'trigger') return applyRan ? 'new' : 'add';
    if (eventsMarked) return 'new';
    // With some registered and nothing marked, the rest may have been left out.
    return events.size === 0 ? 'add' : 'left';
  };
}

/** The document with `mark` as the only one its `pack` has, or with none. */
export function withMark(
  document: Record<string, unknown>,
  mark: Mark | undefined
): Record<string, unknown> {
  const { applied: _applied, byHand: _byHand, ...pack } = document.pack as TriggerProvenance;
  return { ...document, pack: { ...pack, ...(mark && { [mark]: true }) } };
}

/**
 * Marks the file a command was given, after it registered the binding or removed its timer, so
 * the next apply tells one the operator turned off from one they never had. A file no pack wrote,
 * or one already marked, is left as it is.
 */
export async function recordByHand(path: string): Promise<void> {
  const file = await readPackFile(path);
  if (file?.pack === undefined || !isRecord(file.value) || markOf(file) !== undefined) return;
  await replaceFileAsync(path, fileText(withMark(file.value, 'byHand')));
}

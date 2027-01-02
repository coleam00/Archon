/**
 * The refs of the attention queue items no run holds, such as an ask a completed run left, the
 * waits it left, and the item it stopped. Each is built and read back only here. A run id is a
 * UUID, so no run ref takes any of these forms.
 */
import type { AttentionQueueItemWithoutRun } from './attention-queue';
import type { RunTimer } from './schemas/item-role';

type ItemWithoutRunKind = AttentionQueueItemWithoutRun['kind'];

type RefForm =
  | { readonly kind: 'prefix'; readonly prefix: string }
  | { readonly kind: 'exact'; readonly ref: string };

/**
 * Single declaration of every item-without-run ref form, keyed by `AttentionQueueItemWithoutRun['kind']`.
 * Both the ref builders/constants and `isItemWithoutRunRef` derive from this table, so a new
 * item-without-run kind cannot be added without declaring a ref form that is also recognised.
 */
const ITEM_WITHOUT_RUN_REF_FORMS = {
  ask: { kind: 'prefix', prefix: 'ask:' },
  overdue_wait: { kind: 'prefix', prefix: 'wait:' },
  stopped: { kind: 'prefix', prefix: 'stopped:' },
  run_failed: { kind: 'prefix', prefix: 'run-failed:' },
  refused_start: { kind: 'prefix', prefix: 'refused:' },
  preparation_lost: { kind: 'prefix', prefix: 'preparing:' },
  unreadable_start: { kind: 'prefix', prefix: 'unreadable-start:' },
  undrained_start: { kind: 'prefix', prefix: 'undrained-start:' },
  unmet_hold: { kind: 'prefix', prefix: 'unmet-hold:' },
  drain_failed: { kind: 'prefix', prefix: 'drain-failed:' },
  usage_limited_start: { kind: 'prefix', prefix: 'usage-limited-start:' },
  container_leaked: { kind: 'prefix', prefix: 'container-leaked:' },
  processes_left: { kind: 'prefix', prefix: 'processes-left:' },
  no_waker: { kind: 'exact', ref: 'no-waker' },
  unread_trigger_files: { kind: 'exact', ref: 'unread-trigger-files' },
  overdue_clock: { kind: 'exact', ref: 'overdue-clock' },
  wake_job_failing: { kind: 'exact', ref: 'wake-job-failing' },
  event_sources: { kind: 'exact', ref: 'event-sources' },
} as const satisfies Record<ItemWithoutRunKind, RefForm>;

const SECONDARY_ITEM_WITHOUT_RUN_REF_FORMS = {
  refused_messages: { kind: 'prefix', prefix: 'refused-messages:' },
} as const satisfies Record<string, RefForm>;

const ALL_REF_FORMS: readonly RefForm[] = [
  ...Object.values(ITEM_WITHOUT_RUN_REF_FORMS),
  ...Object.values(SECONDARY_ITEM_WITHOUT_RUN_REF_FORMS),
];

function stripPrefix(ref: string, prefix: string): string | undefined {
  return ref.startsWith(prefix) && ref.length > prefix.length
    ? ref.slice(prefix.length)
    : undefined;
}

/**
 * The ref of an ask a completed run left. `askIdOfRef` reads it back; nothing else builds
 * or parses one. A run id is a UUID, so no run ref takes this form.
 */
export function askItemRef(askId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.ask.prefix}${askId}`;
}

/** The ask id an ask ref names, or undefined when the ref is not an ask's. */
export function askIdOfRef(ref: string): string | undefined {
  return stripPrefix(ref, ITEM_WITHOUT_RUN_REF_FORMS.ask.prefix);
}

/**
 * The ref of the waits a completed run left, as one item: the set is met, replaced or
 * withdrawn together. `waitRunIdOfRef` reads it back.
 */
export function waitItemRef(runId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.overdue_wait.prefix}${runId}`;
}

/** The run a wait ref names, or undefined when the ref is not a wait's. */
export function waitRunIdOfRef(ref: string): string | undefined {
  return stripPrefix(ref, ITEM_WITHOUT_RUN_REF_FORMS.overdue_wait.prefix);
}

/** The ref of the item a completed run stopped. `stoppedRunIdOfRef` reads it back. */
export function stoppedItemRef(runId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.stopped.prefix}${runId}`;
}

/** The run a stopped item's ref names, or undefined when the ref is not a stopped item's. */
export function stoppedRunIdOfRef(ref: string): string | undefined {
  return stripPrefix(ref, ITEM_WITHOUT_RUN_REF_FORMS.stopped.prefix);
}

/** The ref of a failed run no stop shows; nothing reads it back. */
export function runFailedRef(runId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.run_failed.prefix}${runId}`;
}

/**
 * The ref of a timer's failures on no item, the same however many there are; nothing reads it
 * back. Each part is encoded, so no two timers share one.
 */
export function timerFailedRef({ sourceInstanceId, bindingId }: RunTimer): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.run_failed.prefix}timer:${encodeURIComponent(sourceInstanceId)}:${encodeURIComponent(bindingId)}`;
}

/** The ref of a refused start no run caused; nothing reads it back. */
export function refusedStartRef(receiptId: string, bindingId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.refused_start.prefix}${receiptId}:${bindingId}`;
}

/**
 * The ref of the messages one rule refused for one fault, by the store's key for them. It stays
 * the same while messages come and go; nothing reads it back.
 */
export function refusedMessagesRef(key: string): string {
  return `${SECONDARY_ITEM_WITHOUT_RUN_REF_FORMS.refused_messages.prefix}${key}`;
}

/** The ref of a binding preparation whose preparer is gone; nothing reads it back. */
export function preparingItemRef(receiptId: string, bindingId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.preparation_lost.prefix}${receiptId}:${bindingId}`;
}

/** The ref of a queued request whose launch does not read; nothing reads it back. */
export function unreadableStartRef(requestId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.unreadable_start.prefix}${requestId}`;
}

/** The ref of a queued request on a host this install does not drain; nothing reads it back. */
export function undrainedStartRef(requestId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.undrained_start.prefix}${requestId}`;
}

/** The ref of a condition that waits for good unless someone acts, by its hold's id; nothing reads it back. */
export function unmetHoldRef(holdId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.unmet_hold.prefix}${holdId}`;
}

/** The ref of a host's failed drain; nothing reads it back. */
export function drainFailedRef(hostId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.drain_failed.prefix}${hostId}`;
}

/** The ref of a queued start a provider's usage limit holds; nothing reads it back. */
export function usageLimitedStartRef(requestId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.usage_limited_start.prefix}${requestId}`;
}

/** The ref of a managed container whose removal failed, by its environment; nothing reads it back. */
export function containerLeakedRef(envId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.container_leaked.prefix}${envId}`;
}

/** The ref of the processes an ended run left; nothing reads it back. */
export function processesLeftRef(runId: string): string {
  return `${ITEM_WITHOUT_RUN_REF_FORMS.processes_left.prefix}${runId}`;
}

/** The ref of the install's one item of a failing search for such processes. */
export const PROCESSES_LEFT_SEARCH_REF = processesLeftRef('search');

/** The ref of the install's one item of work that waits for a waker while none passes. */
export const NO_WAKER_REF = ITEM_WITHOUT_RUN_REF_FORMS.no_waker.ref;

/** The ref of the install's one item of trigger files that do not read. */
export const UNREAD_TRIGGER_FILES_REF = ITEM_WITHOUT_RUN_REF_FORMS.unread_trigger_files.ref;

/** The ref of the install's one item of clock times that passed without a start. */
export const OVERDUE_CLOCK_REF = ITEM_WITHOUT_RUN_REF_FORMS.overdue_clock.ref;

/** The ref of the install's one item of a wake job that keeps failing. */
export const WAKE_JOB_FAILING_REF = ITEM_WITHOUT_RUN_REF_FORMS.wake_job_failing.ref;

/** The ref of the install's one item of event sources and bindings that do not load. */
export const EVENT_SOURCES_REF = ITEM_WITHOUT_RUN_REF_FORMS.event_sources.ref;

/** True when `ref` has the form of an item no run holds, open or closed. */
export function isItemWithoutRunRef(ref: string): boolean {
  return ALL_REF_FORMS.some(form =>
    form.kind === 'exact' ? ref === form.ref : stripPrefix(ref, form.prefix) !== undefined
  );
}

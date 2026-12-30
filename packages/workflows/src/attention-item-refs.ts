/**
 * The refs of the attention queue items no run holds, such as an ask a completed run left, the
 * waits it left, and the item it stopped. Each is built and read back only here. A run id is a
 * UUID, so no run ref takes any of these forms.
 */
import type { RunTimer } from './schemas/item-role';

const ASK_REF_PREFIX = 'ask:';

/**
 * The ref of an ask a completed run left. `askIdOfRef` reads it back; nothing else builds
 * or parses one. A run id is a UUID, so no run ref takes this form.
 */
export function askItemRef(askId: string): string {
  return `${ASK_REF_PREFIX}${askId}`;
}

/** The ask id an ask ref names, or undefined when the ref is not an ask's. */
export function askIdOfRef(ref: string): string | undefined {
  return ref.startsWith(ASK_REF_PREFIX) && ref.length > ASK_REF_PREFIX.length
    ? ref.slice(ASK_REF_PREFIX.length)
    : undefined;
}

const WAIT_REF_PREFIX = 'wait:';

/**
 * The ref of the waits a completed run left, as one item: the set is met, replaced or
 * withdrawn together. `waitRunIdOfRef` reads it back.
 */
export function waitItemRef(runId: string): string {
  return `${WAIT_REF_PREFIX}${runId}`;
}

/** The run a wait ref names, or undefined when the ref is not a wait's. */
export function waitRunIdOfRef(ref: string): string | undefined {
  return ref.startsWith(WAIT_REF_PREFIX) && ref.length > WAIT_REF_PREFIX.length
    ? ref.slice(WAIT_REF_PREFIX.length)
    : undefined;
}

const STOPPED_REF_PREFIX = 'stopped:';

/** The ref of the item a completed run stopped. `stoppedRunIdOfRef` reads it back. */
export function stoppedItemRef(runId: string): string {
  return `${STOPPED_REF_PREFIX}${runId}`;
}

/** The run a stopped item's ref names, or undefined when the ref is not a stopped item's. */
export function stoppedRunIdOfRef(ref: string): string | undefined {
  return ref.startsWith(STOPPED_REF_PREFIX) && ref.length > STOPPED_REF_PREFIX.length
    ? ref.slice(STOPPED_REF_PREFIX.length)
    : undefined;
}

const RUN_FAILED_REF_PREFIX = 'run-failed:';

/** The ref of a failed run no stop shows; nothing reads it back. */
export function runFailedRef(runId: string): string {
  return `${RUN_FAILED_REF_PREFIX}${runId}`;
}

/**
 * The ref of a timer's failures on no item, the same however many there are; nothing reads it
 * back. Each part is encoded, so no two timers share one.
 */
export function timerFailedRef({ sourceInstanceId, bindingId }: RunTimer): string {
  return `${RUN_FAILED_REF_PREFIX}timer:${encodeURIComponent(sourceInstanceId)}:${encodeURIComponent(bindingId)}`;
}

const REFUSED_REF_PREFIX = 'refused:';

/** The ref of a refused start no run caused; nothing reads it back. */
export function refusedStartRef(receiptId: string, bindingId: string): string {
  return `${REFUSED_REF_PREFIX}${receiptId}:${bindingId}`;
}

const REFUSED_MESSAGES_REF_PREFIX = 'refused-messages:';

/**
 * The ref of the messages one rule refused for one fault, by the store's key for them. It stays
 * the same while messages come and go; nothing reads it back.
 */
export function refusedMessagesRef(key: string): string {
  return `${REFUSED_MESSAGES_REF_PREFIX}${key}`;
}

const PREPARING_REF_PREFIX = 'preparing:';

/** The ref of a binding preparation whose preparer is gone; nothing reads it back. */
export function preparingItemRef(receiptId: string, bindingId: string): string {
  return `${PREPARING_REF_PREFIX}${receiptId}:${bindingId}`;
}

const UNREADABLE_START_REF_PREFIX = 'unreadable-start:';

/** The ref of a queued request whose launch does not read; nothing reads it back. */
export function unreadableStartRef(requestId: string): string {
  return `${UNREADABLE_START_REF_PREFIX}${requestId}`;
}

const UNDRAINED_START_REF_PREFIX = 'undrained-start:';

/** The ref of a queued request on a host this install does not drain; nothing reads it back. */
export function undrainedStartRef(requestId: string): string {
  return `${UNDRAINED_START_REF_PREFIX}${requestId}`;
}

const UNMET_HOLD_REF_PREFIX = 'unmet-hold:';

/** The ref of a condition that waits for good unless someone acts, by its hold's id; nothing reads it back. */
export function unmetHoldRef(holdId: string): string {
  return `${UNMET_HOLD_REF_PREFIX}${holdId}`;
}

const DRAIN_FAILED_REF_PREFIX = 'drain-failed:';

/** The ref of a host's failed drain; nothing reads it back. */
export function drainFailedRef(hostId: string): string {
  return `${DRAIN_FAILED_REF_PREFIX}${hostId}`;
}

const USAGE_LIMITED_START_REF_PREFIX = 'usage-limited-start:';

/** The ref of a queued start a provider's usage limit holds; nothing reads it back. */
export function usageLimitedStartRef(requestId: string): string {
  return `${USAGE_LIMITED_START_REF_PREFIX}${requestId}`;
}

const CONTAINER_LEAKED_REF_PREFIX = 'container-leaked:';

/** The ref of a managed container whose removal failed, by its environment; nothing reads it back. */
export function containerLeakedRef(envId: string): string {
  return `${CONTAINER_LEAKED_REF_PREFIX}${envId}`;
}

/** The ref of the install's one item of work that waits for a waker while none passes. */
export const NO_WAKER_REF = 'no-waker';

/** The ref of the install's one item of trigger files that do not read. */
export const UNREAD_TRIGGER_FILES_REF = 'unread-trigger-files';

/** The ref of the install's one item of clock times that passed without a start. */
export const OVERDUE_CLOCK_REF = 'overdue-clock';

/** The ref of the install's one item of event sources and bindings that do not load. */
export const EVENT_SOURCES_REF = 'event-sources';

/** True when `ref` has the form of an item no run holds, open or closed. */
export function isItemWithoutRunRef(ref: string): boolean {
  return (
    askIdOfRef(ref) !== undefined ||
    waitRunIdOfRef(ref) !== undefined ||
    stoppedRunIdOfRef(ref) !== undefined ||
    (ref.startsWith(RUN_FAILED_REF_PREFIX) && ref.length > RUN_FAILED_REF_PREFIX.length) ||
    (ref.startsWith(REFUSED_REF_PREFIX) && ref.length > REFUSED_REF_PREFIX.length) ||
    (ref.startsWith(REFUSED_MESSAGES_REF_PREFIX) &&
      ref.length > REFUSED_MESSAGES_REF_PREFIX.length) ||
    (ref.startsWith(PREPARING_REF_PREFIX) && ref.length > PREPARING_REF_PREFIX.length) ||
    (ref.startsWith(UNREADABLE_START_REF_PREFIX) &&
      ref.length > UNREADABLE_START_REF_PREFIX.length) ||
    (ref.startsWith(USAGE_LIMITED_START_REF_PREFIX) &&
      ref.length > USAGE_LIMITED_START_REF_PREFIX.length) ||
    (ref.startsWith(CONTAINER_LEAKED_REF_PREFIX) &&
      ref.length > CONTAINER_LEAKED_REF_PREFIX.length) ||
    (ref.startsWith(UNMET_HOLD_REF_PREFIX) && ref.length > UNMET_HOLD_REF_PREFIX.length) ||
    (ref.startsWith(DRAIN_FAILED_REF_PREFIX) && ref.length > DRAIN_FAILED_REF_PREFIX.length) ||
    ref === NO_WAKER_REF ||
    ref === UNREAD_TRIGGER_FILES_REF ||
    ref === OVERDUE_CLOCK_REF ||
    ref === EVENT_SOURCES_REF
  );
}

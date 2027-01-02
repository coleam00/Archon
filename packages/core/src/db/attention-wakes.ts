/**
 * How each attention kind wakes whoever waits on attention when an entry opens, closes or is free
 * to claim again. A kind added to `AttentionQueueItem` does not compile until it is placed here
 * with every way that applies:
 *
 * - `write`: a write to a counted table (`ATTENTION_SEQUENCE_TABLES`);
 * - `deadline`: the clock alone, at a moment `nextAttentionDeadline` (`attention-deadlines.ts`)
 *   can name;
 * - `probe`: something that no write announces and no deadline covers, such as a process that
 *   ended or a file that changed. The host's observer finds it (`observeHostAttention` in
 *   `services/attention-observer.ts`).
 *
 * The type-check holds the last two to the code that wakes: each probed kind must have a field in
 * the observer's digest, each kind with a deadline a source in `nextAttentionDeadline`, and
 * neither may have another. It cannot prove `write`: the read-tables conformance test
 * (`attention-sequence.conformance.ts`) checks that the tables attention reads are counted.
 */
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';

type Wake = 'write' | 'deadline' | 'probe';

const ATTENTION_WAKES = {
  // A claim on it lapses by the clock.
  ask: ['write', 'deadline'],
  usage_limit: ['write'],
  stalled: ['write'],
  unreadable: ['write'],
  owner_lost: ['probe', 'write'],
  owner_elsewhere: ['probe', 'write'],
  stopping: ['write'],
  overdue_wait: ['deadline', 'write'],
  stopped: ['write'],
  run_failed: ['write'],
  refused_start: ['write'],
  preparation_lost: ['probe', 'write'],
  unreadable_start: ['write'],
  // The hosts this install drains are kept in files and the environment.
  undrained_start: ['write', 'probe'],
  unmet_hold: ['write'],
  // A start that is prepared again by itself is listed once nobody did so in time.
  drain_failed: ['write', 'deadline'],
  // Not covered: a resource's capacity changed in `config.yaml` can open or close it too, which
  // wakes nobody until something else moves attention.
  usage_limited_start: ['write', 'deadline'],
  no_waker: ['probe', 'write'],
  unread_trigger_files: ['probe'],
  overdue_clock: ['probe', 'write'],
  // The job's record is a file, and a watcher that is gone writes nothing.
  wake_job_failing: ['probe'],
  event_sources: ['probe'],
  container_leaked: ['write'],
  processes_left: ['probe', 'write'],
} as const satisfies Record<AttentionQueueItem['kind'], readonly [Wake, ...Wake[]]>;

type KindWokenBy<W extends Wake> = {
  [Kind in keyof typeof ATTENTION_WAKES]: W extends (typeof ATTENTION_WAKES)[Kind][number]
    ? Kind
    : never;
}[keyof typeof ATTENTION_WAKES];

/** The kinds the host's observer probes. */
export type ProbedKind = KindWokenBy<'probe'>;
/** Whether only the machine that probes can tell that an entry of `kind` opened or closed. */
export function isProbedKind(kind: AttentionQueueItem['kind']): kind is ProbedKind {
  const wakes: readonly Wake[] = ATTENTION_WAKES[kind];
  return wakes.includes('probe');
}
/** The kinds `nextAttentionDeadline` has a deadline for. */
export type DeadlineKind = KindWokenBy<'deadline'>;

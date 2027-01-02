/**
 * The bulk reads behind what is shown beside a stop (`../stop-facts.ts`): which runs failed and
 * which starts were refused in some time windows, and what is recorded of some starts. Each is one
 * statement however many windows or starts it is asked for.
 */
import type { JsonValue } from '../output-ref';
import type { BindingRefusal } from '../schemas/binding-refusal';
import type {
  ResourceStartBindingIntent,
  ResourceStartRunMetadata,
  StartCause,
} from '../schemas/resource-start';

/** A start as a key: its receipt and binding. */
export const startKey = ({ receiptId, bindingId }: ResourceStartRunMetadata): string =>
  JSON.stringify([receiptId, bindingId]);

/** A time window, both ends in it, in one project or, without `codebaseId`, in every one. */
export interface StopSpan {
  codebaseId?: string;
  from: Date;
  to: Date;
}

/** That run `runId` failed (`runSaysFailed`), and when it ended. */
export interface FailedRunMark {
  runId: string;
  codebaseId: string | null;
  at: string;
}

/** That a start was refused, and when, whatever became of it since. */
export interface RefusedStartMark extends ResourceStartRunMetadata {
  /** The project the start is in; null when none is known. */
  codebaseId: string | null;
  at: string;
}

/** What is recorded of one start. A part that does not read is null, and the rest still reads. */
export interface StartRecord extends ResourceStartRunMetadata {
  /** Null for a start an older binary recorded without an id. */
  startId: string | null;
  workflow: string | null;
  itemKey: string | null;
  cause: StartCause | null;
  /** What its cause handed over (`handedOverInputs`); null when the stored start does not read. */
  inputs: Record<string, JsonValue> | null;
  refusal: BindingRefusal | null;
}

export interface IStartRecordStore {
  /**
   * The starts refused in any of `spans`, each once: those still open, and those retried,
   * withdrawn or replaced since. The file store lists none, as it lists no refused start.
   */
  listRefusedStartMarks(spans: readonly StopSpan[]): Promise<RefusedStartMark[]>;
  /** The record of each of `starts` that there is, in no particular order. */
  readStartRecords(starts: readonly ResourceStartRunMetadata[]): Promise<StartRecord[]>;
}

/**
 * The inputs the cause of a start handed over: those its event filled, which the start keeps apart
 * from the ones its trigger file fixes. A restart hands over every input of the run it restarts.
 */
export function handedOverInputs(
  cause: StartCause | null,
  { launch, eventInputs = {} }: Pick<ResourceStartBindingIntent, 'launch' | 'eventInputs'>
): Record<string, JsonValue> {
  return cause?.kind === 'restart' ? { ...launch.inputs, ...eventInputs } : eventInputs;
}

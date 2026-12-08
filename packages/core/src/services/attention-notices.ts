import { runAttention, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type {
  AttentionNoticeData,
  AttentionNoticeKind,
} from '@archon/workflows/schemas/attention-notice';
import { stalledStreams, type StalledStream } from '@archon/workflows/stalled-streams';
import { undeliveredNoticeKey, type AttentionNoticeRecord } from '../db/workflow-events';

interface RunNotice {
  run: WorkflowRun;
  destination: string;
  kind: Exclude<AttentionNoticeKind, 'stalled'>;
  key: string;
  previous?: AttentionNoticeData;
}

/** A stall as it was selected. What its notice says is read right before it is sent. */
export interface StallCandidate {
  run: WorkflowRun;
  destination: string;
  kind: 'stalled';
  /** The ledger key of each of the stream's overdue calls. */
  keys: string[];
}

interface StallNotice extends StallCandidate {
  /** Tool names, never a call's title or command line. */
  stall: { nodeId: string; quietSince: string; tools: string[] };
}

export type SelectedNotice = RunNotice | StallCandidate;
export type AttentionNotice = RunNotice | StallNotice;

export interface NoticeDestination {
  readonly id: string;
  /** False for a receiver that does not know stall notices: none is selected or recorded for it. */
  readonly takesStalls: boolean;
}

interface AttentionNoticeInput {
  runs: readonly WorkflowRun[];
  terminalRuns: readonly WorkflowRun[];
  ledger: readonly AttentionNoticeRecord[];
  destinations: readonly NoticeDestination[];
  initialized: ReadonlySet<string>;
  conversationPlatforms: ReadonlyMap<string, string>;
  inlinePlatforms: ReadonlySet<string>;
  /** `undeliveredNoticeKey`s of pauses whose inline chat notice failed to post. */
  undeliveredNotices: ReadonlySet<string>;
}

export function selectAttentionNotices(input: AttentionNoticeInput): {
  pushes: SelectedNotice[];
  baselines: AttentionNoticeRecord[];
} {
  const pushes: SelectedNotice[] = [];
  const baselines: AttentionNoticeRecord[] = [];
  for (const { id: destination, takesStalls } of input.destinations) {
    const initialized = input.initialized.has(destination);
    for (const notice of input.runs.flatMap(run => pauseNotice(input, run, destination) ?? [])) {
      if (initialized) pushes.push(notice);
      else
        baselines.push({
          runId: notice.run.id,
          data: { destination, key: notice.key, baseline: true },
        });
    }
    if (takesStalls)
      for (const run of input.runs) {
        const stalls = stallNotices(input.ledger, run, destination, initialized);
        pushes.push(...stalls.pushes);
        baselines.push(...stalls.baselines);
      }
    pushes.push(
      ...input.terminalRuns.flatMap(run => terminalNotice(input.ledger, run, destination) ?? [])
    );
  }
  return { pushes, baselines };
}

/** The notice a paused run owes a destination that has not recorded its pause yet. */
function pauseNotice(
  input: AttentionNoticeInput,
  run: WorkflowRun,
  destination: string
): RunNotice | undefined {
  const attention = runAttention(run);
  if (attention?.kind !== 'awaiting_response' && attention?.kind !== 'attention') return undefined;
  if (toldInline(input, run.id, attention.occurrence)) return undefined;
  const nodeId =
    attention.kind === 'awaiting_response' ? attention.respondTo.nodeId : attention.nodeId;
  const key = `${nodeId}:${attention.occurrence}`;
  if (
    input.ledger.some(
      row => row.runId === run.id && row.data.destination === destination && row.data.key === key
    )
  )
    return undefined;
  return {
    run,
    kind: attention.kind === 'awaiting_response' ? 'gate' : 'attention',
    destination,
    key,
  };
}

// An inline platform tells its own users about a pause, so a push would duplicate it.
// When that notice failed, nobody was told, and the pause is pushed like any other.
function toldInline(input: AttentionNoticeInput, runId: string, occurrence: string): boolean {
  const platform = input.conversationPlatforms.get(runId);
  return (
    platform !== undefined &&
    input.inlinePlatforms.has(platform) &&
    !input.undeliveredNotices.has(undeliveredNoticeKey(runId, occurrence))
  );
}

/**
 * One key per moment the stream's calls were raised. Two reads of a stream that share a key
 * show the same stall, whichever of its calls finished or joined in between.
 */
const stallKeys = ({ streamId, calls }: StalledStream): string[] => [
  ...new Set(calls.map(call => `:stalled:${streamId}:${call.raisedAt}`)),
];

/** The ledger rows of a stall: none of them earns a finish notice, so all are baselines. */
export const stallRows = ({ run, destination, keys }: StallCandidate): AttentionNoticeRecord[] =>
  keys.map(key => ({ runId: run.id, data: { destination, key, baseline: true } }));

function runStalls(run: WorkflowRun): StalledStream[] {
  const attention = runAttention(run);
  return attention?.kind === 'stalled_tool_calls' ? stalledStreams(attention) : [];
}

/**
 * The stalls of a running run a destination has not recorded yet. A call that becomes overdue
 * while its stream's stall is already recorded belongs to that stall, so it is recorded without
 * sending. Chat platforms do not show a stall in the run's conversation, so an inline platform's
 * runs are not excluded.
 */
function stallNotices(
  ledger: readonly AttentionNoticeRecord[],
  run: WorkflowRun,
  destination: string,
  initialized: boolean
): { pushes: StallCandidate[]; baselines: AttentionNoticeRecord[] } {
  const pushes: StallCandidate[] = [];
  const baselines: AttentionNoticeRecord[] = [];
  const recorded = new Set(
    ledger
      .filter(row => row.runId === run.id && row.data.destination === destination)
      .map(row => row.data.key)
  );
  for (const stream of runStalls(run)) {
    const keys = stallKeys(stream);
    const unrecorded = keys.filter(key => !recorded.has(key));
    const candidate: StallCandidate = { run, destination, kind: 'stalled', keys: unrecorded };
    if (initialized && unrecorded.length === keys.length) pushes.push(candidate);
    else baselines.push(...stallRows(candidate));
  }
  return { pushes, baselines };
}

/** The notice for `candidate` on its run as read now; undefined once that stall cleared. */
export function stallNotice(candidate: StallCandidate, run: WorkflowRun): StallNotice | undefined {
  const stream = runStalls(run).find(open =>
    stallKeys(open).some(key => candidate.keys.includes(key))
  );
  if (stream === undefined) return undefined;
  const { nodeId, quietSince, calls } = stream;
  const tools = [...new Set(calls.map(call => call.name))];
  return { ...candidate, run, keys: stallKeys(stream), stall: { nodeId, quietSince, tools } };
}

/**
 * A finished run's terminal notice, owed to a destination once it was told about a pause of
 * the run (a baseline does not count) and has not recorded the terminal notice yet.
 */
function terminalNotice(
  ledger: readonly AttentionNoticeRecord[],
  run: WorkflowRun,
  destination: string
): RunNotice | undefined {
  const records = ledger.filter(
    row => row.runId === run.id && row.data.destination === destination
  );
  if (records.some(row => row.data.key === 'terminal')) return undefined;
  const previous = [...records].reverse().find(row => row.data.baseline !== true);
  if (previous === undefined) return undefined;
  return { run, kind: 'terminal', destination, key: 'terminal', previous: previous.data };
}

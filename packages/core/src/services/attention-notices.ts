import { runAttention, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  STALL_NOTICE_KEY_PREFIX,
  type AttentionNoticeData,
  type AttentionNoticeKind,
} from '@archon/workflows/schemas/attention-notice';
import { stalledStreams, type StalledStream } from '@archon/workflows/stalled-streams';
import { undeliveredNoticeKey, type AttentionNoticeRecord } from '../db/workflow-events';

/** What a stall notice says about the open calls: tool names, never a title or command line. */
export interface StallNoticeFacts {
  nodeId: string;
  quietSince: string;
  tools: string[];
}

export type AttentionNotice = {
  run: WorkflowRun;
  destination: string;
  key: string;
  previous?: AttentionNoticeData;
} & (
  | { kind: Exclude<AttentionNoticeKind, 'stalled'> }
  | { kind: 'stalled'; stall: StallNoticeFacts }
);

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
  pushes: AttentionNotice[];
  baselines: AttentionNoticeRecord[];
} {
  const pushes: AttentionNotice[] = [];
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
): AttentionNotice | undefined {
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

/** One key per moment the stream's calls were raised, the earliest first. */
function stallKeys(stream: StalledStream): string[] {
  return [...new Set(stream.calls.map(call => call.raisedAt))]
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .map(raisedAt => `${STALL_NOTICE_KEY_PREFIX}${stream.streamId}:${raisedAt}`);
}

function runStalls(run: WorkflowRun): StalledStream[] {
  const attention = runAttention(run);
  return attention?.kind === 'stalled_tool_calls' ? stalledStreams(attention) : [];
}

const stallFacts = ({ nodeId, quietSince, calls }: StalledStream): StallNoticeFacts => ({
  nodeId,
  quietSince,
  tools: [...new Set(calls.map(call => call.name))],
});

/**
 * The stalls of a running run a destination has not recorded yet. A call that becomes overdue
 * while its stream's stall is already recorded belongs to that stall, so it is recorded as a
 * baseline: the stall stays one when the call that raised it finishes first. Chat platforms do
 * not show a stall in the run's conversation, so an inline platform's runs are not excluded.
 */
function stallNotices(
  ledger: readonly AttentionNoticeRecord[],
  run: WorkflowRun,
  destination: string,
  initialized: boolean
): { pushes: AttentionNotice[]; baselines: AttentionNoticeRecord[] } {
  const pushes: AttentionNotice[] = [];
  const baselines: AttentionNoticeRecord[] = [];
  const recorded = new Set(
    ledger
      .filter(row => row.runId === run.id && row.data.destination === destination)
      .map(row => row.data.key)
  );
  for (const stream of runStalls(run)) {
    const keys = stallKeys(stream);
    const [key] = keys;
    if (initialized && key !== undefined && !keys.some(known => recorded.has(known)))
      pushes.push({ run, kind: 'stalled', destination, key, stall: stallFacts(stream) });
    else
      baselines.push(
        ...keys
          .filter(unknown => !recorded.has(unknown))
          .map(unknown => ({
            runId: run.id,
            data: { destination, key: unknown, baseline: true as const },
          }))
      );
  }
  return { pushes, baselines };
}

/** What the stall recorded as `key` says on `run` as read now; undefined once it cleared. */
export function currentStall(run: WorkflowRun, key: string): StallNoticeFacts | undefined {
  const stream = runStalls(run).find(candidate => stallKeys(candidate).includes(key));
  return stream && stallFacts(stream);
}

/**
 * A finished run's terminal notice, owed to a destination once it was told about a pause of
 * the run (a baseline or a stall does not count) and has not recorded the terminal notice yet.
 */
function terminalNotice(
  ledger: readonly AttentionNoticeRecord[],
  run: WorkflowRun,
  destination: string
): AttentionNotice | undefined {
  const records = ledger.filter(
    row => row.runId === run.id && row.data.destination === destination
  );
  if (records.some(row => row.data.key === 'terminal')) return undefined;
  const previous = [...records]
    .reverse()
    .find(row => row.data.baseline !== true && !row.data.key.startsWith(STALL_NOTICE_KEY_PREFIX));
  if (previous === undefined) return undefined;
  return { run, kind: 'terminal', destination, key: 'terminal', previous: previous.data };
}

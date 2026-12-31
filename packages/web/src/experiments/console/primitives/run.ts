import type { QueryParams } from '../lib/api-types';
import type { RunStatus } from '../lib/run-status';
import type { components } from '@/lib/api.generated';

/** How a run completed: `succeeded` or `failed` for the boolean form, or a named outcome. */
export type RunOutcome = components['schemas']['WorkflowRun']['completed_outcome'];
type WorkflowRunMetadata = components['schemas']['WorkflowRunMetadata'];
type WorkflowWait = NonNullable<WorkflowRunMetadata['wait']>;
type WorkflowRunStopReason = NonNullable<WorkflowRunMetadata['stop_reason']>;
type CancelledByNodeMetadata = components['schemas']['CancelledByNodeMetadata'];
type WorkflowWaitOwnerField =
  'owner' | 'nodeId' | 'bodyWaitId' | 'iteration' | 'sessionId' | 'sessionProvider';
type NormalizedWorkflowWait<T extends WorkflowWait = WorkflowWait> = T extends WorkflowWait
  ? Omit<T, WorkflowWaitOwnerField> & { nodeId: string }
  : never;

/** A run's cost, and whether it may still grow (`not_final`) or lack a step (`may_be_partial`). */
export interface RunCost {
  usd: number;
  certainty: 'complete' | 'may_be_partial' | 'not_final';
}

export interface Run {
  id: WorkflowRun['id'];
  projectId: WorkflowRun['codebase_id'];
  projectName: components['schemas']['DashboardWorkflowRun']['codebase_name'];
  /**
   * The item this run is on, as its key reads in that item's project
   * (`owner/repo#123`). Null or absent for a run on none, including a `workflow:`
   * sub-run, which belongs to its item through its parent, and for a run this
   * client assembled rather than read from a dashboard payload.
   */
  itemKey?: components['schemas']['DashboardWorkflowRun']['item_key'];
  /** What that item is called, as recorded. Null or absent when nobody titled it. */
  itemTitle?: components['schemas']['DashboardWorkflowRun']['item_title'];
  /**
   * Why a binding started this run, from its start receipt. Null or absent for a run no
   * binding started, and for one this client did not read from a dashboard list. Display
   * only: never written into `userMessage`, which rerun reads.
   */
  startOrigin?: components['schemas']['ListedWorkflowRun']['start_origin'];
  /**
   * What an active run is doing, as the dashboard list serves it. Null or absent for a run
   * that is not running or paused, one whose node records the server could not read, and
   * one this client did not read from a dashboard list.
   */
  progress?: components['schemas']['DashboardWorkflowRun']['progress'];
  /**
   * What the run has cost: the server's usage report on a run detail, the stored total on a
   * list row. Null when no cost is known, which is not a cost of zero.
   */
  cost: RunCost | null;
  /** DB id of the conversation this run belongs to. */
  conversationId: WorkflowRun['conversation_id'];
  /**
   * Platform-level conversation id (e.g. `cli-1776237248436-9f86d081884c7d659a2feaa0c55ad015`). This is
   * the id the `/api/conversations/:id/messages` route accepts in its URL
   * path — the server looks conversations up by platform id, not DB id, on
   * that endpoint. Use this when fetching the run's messages.
   */
  conversationPlatformId: DetailRun['conversation_platform_id'];
  /**
   * Platform id of the WORKER conversation for chat-dispatched (web) runs —
   * where a chat-dispatched run's messages actually live. See
   * runMessageConversationId() for how CLI vs. web runs are picked (#2048).
   */
  workerPlatformId: components['schemas']['DashboardWorkflowRun']['worker_platform_id'];
  workflow: WorkflowRun['workflow_name'];
  /**
   * The platform the run was started from, as the server recorded it (`web`, `cli`, a chat
   * plugin's own id). Null when none was recorded.
   */
  origin: string | null;
  status: RunStatus;
  /**
   * The server reports the run `pending`: created, and not yet claimed by a process. Its
   * `status` reads `running`, so every list that shows active runs keeps it; its label and
   * tone say it waits to start. Absent for a run this client assembled.
   */
  waitingToStart?: boolean;
  /**
   * What a run waiting to start records it waits for (`metadata.start_wait`). Null for a run
   * that is not pending, as a cancelled or failed start may keep the record, and for a pending
   * one that has recorded none; absent for a run this client assembled.
   */
  startWait?: components['schemas']['StartWait'] | null;
  /**
   * What the server observes about the execution owner of a run that needs one. Null or absent
   * when it makes no claim: the run needs no owner now, or the payload carries no observation.
   */
  ownerObservation?: components['schemas']['DashboardWorkflowRun']['owner_observation'];
  /**
   * The attention list's text when the run's process, on another machine, was not seen for a
   * while. The run's own row does not say it: `useWithQuietElsewhere` adds it from the list.
   */
  quietElsewhere?: readonly string[];
  attention: components['schemas']['WorkflowRun']['attention'];
  /** An operator's pause, requested or in effect; null or absent otherwise. */
  operatorPause?: components['schemas']['WorkflowRun']['operator_pause'];
  /** The run was asked to stop, and its executor has not recorded it cancelled yet. */
  stopping?: boolean;
  outcome: RunOutcome;
  terminalRecord: components['schemas']['WorkflowRunDetail']['run']['terminal_record'];
  startedAt: WorkflowRun['started_at'];
  /** When the run last recorded any event, used to put a silent tool call in context. */
  lastActivityAt?: WorkflowRun['last_activity_at'];
  /**
   * When the run's current execution phase began: set each time a resume or an answer
   * continues the run, null for a run that has only its first phase.
   */
  activePhaseStartedAt?: WorkflowRun['active_phase_started_at'];
  finishedAt: WorkflowRun['completed_at'];
  /** workflow_runs.working_path — used to join against worktrees. */
  workingPath: WorkflowRun['working_path'];
  userMessage: NonNullable<WorkflowRun['user_message']>;
  /**
   * The inputs the run was invoked with, by name; a re-run restores these. A list row carries
   * none, so a re-run reads the run detail first.
   */
  suppliedInputs?: Readonly<WorkflowRun['supplied_inputs']>;
  activeNodes: NonNullable<components['schemas']['DashboardWorkflowRun']['active_nodes']>;
  /** The active nodes waiting for a provider slot, and whose (`provider_slot_wait`). */
  queuedNodes: NonNullable<components['schemas']['DashboardWorkflowRun']['queued_nodes']>;
  toolCallAttention?: NonNullable<WorkflowRunMetadata['tool_call_attention']>;
  /** Active durable wait cursor. */
  wait?: NormalizedWorkflowWait | null;
  /**
   * Why the run stopped, as the owning process recorded it (#3479). Null when it
   * stopped without one, or has not stopped. The run's `status` is unaffected: a
   * run interrupted by a signal is still `failed`, and still resumable.
   */
  stopReason?: WorkflowRunStopReason | null;
  /**
   * Why the run's record alone refuses a resume, as the server derives it
   * (`resume_refusal`); null when the record allows one.
   */
  resumeRefusal: WorkflowRun['resume_refusal'];
  /** The run's own `cancel:` node that ended it, and why (#6669); null for any other ending. */
  cancelledByNode?: {
    nodeId: CancelledByNodeMetadata['node_id'];
    reason: CancelledByNodeMetadata['reason'];
  } | null;
  /**
   * Run-tree parent (#2121 Phase 2). Set when this run is a `workflow:` sub-run
   * spawned by a parent run's node; null for top-level runs. Drives the "child of"
   * affordance in the console so a sub-run isn't mistaken for an orphan top-level run.
   */
  parentRunId?: WorkflowRun['parent_run_id'];
  /** Same-project predecessor this run explicitly adopted, projected by the detail API. */
  continuedFromRunId?: DetailRun['continued_from_run_id'];
  /** Ids of later same-project runs that adopted this run, oldest first. */
  adoptedBy?: DetailRun['adopted_by'];
  /** The item's live asks and waits; undefined only on an older detail response. */
  currentItem?: DetailRun['current_item'];
  /**
   * The run's restart that waits or runs now, which an abandon leaves alone, as of this read of
   * the run detail: on a list row its absence says nothing. While a failed run has one, the
   * console offers and sends no resume of that run (`restartReplacing`).
   */
  openRestart?: DetailRun['open_restart'];
  /** The run this one continues or supersedes; null for a run that began fresh. */
  adoptedFromRunId?: WorkflowRun['adopted_from_run_id'];
}

/**
 * When the run last began executing: its latest phase start, or its creation when it
 * has had only one phase. A resumed run keeps its creation time as `startedAt`, so
 * measuring a duration from there would count the time it sat failed or paused.
 */
export function runPhaseStart(run: Pick<Run, 'startedAt' | 'activePhaseStartedAt'>): string {
  return run.activePhaseStartedAt ?? run.startedAt;
}

/** The views a project has, each a route under the project; `runs` is the project root. */
export type ProjectView =
  'runs' | 'overview' | 'board' | 'needs-you' | 'chat' | 'metrics' | 'forge';

/** A project's view. The one place a project URL is built and its id encoded. */
export function projectPath(projectId: string, view: ProjectView = 'runs'): string {
  const root = `/console/p/${encodeURIComponent(projectId)}`;
  return view === 'runs' ? root : `${root}/${view}`;
}

/** A run's page: under its project, or at `/console/r/` for a run with none. */
export function runDetailPath(run: Pick<Run, 'id' | 'projectId'>): string {
  const runId = encodeURIComponent(run.id);
  return run.projectId === null
    ? `/console/r/${runId}`
    : `${projectPath(run.projectId)}/r/${runId}`;
}

type WorkflowRun = components['schemas']['WorkflowRun'];
type DashboardWorkflowRun = components['schemas']['DashboardWorkflowRun'];
type DetailRun = components['schemas']['WorkflowRunDetail']['run'];
type RawWorkflowRun = Pick<
  WorkflowRun,
  'id' | 'workflow_name' | 'codebase_id' | 'status' | 'started_at'
> &
  Partial<
    Pick<
      WorkflowRun,
      | 'conversation_id'
      | 'outcome'
      | 'completed_outcome'
      | 'completed_at'
      | 'active_phase_started_at'
      | 'working_path'
      | 'user_message'
      | 'metadata'
      | 'supplied_inputs'
      | 'attention'
      | 'operator_pause'
      | 'stop_request'
      | 'parent_run_id'
      | 'last_activity_at'
      | 'adopted_from_run_id'
      | 'resume_refusal'
    >
  > &
  Partial<
    Pick<
      DashboardWorkflowRun,
      | 'codebase_name'
      | 'item_key'
      | 'item_title'
      | 'platform_type'
      | 'active_nodes'
      | 'queued_nodes'
      | 'worker_platform_id'
      | 'owner_observation'
      | 'progress'
    >
  > &
  Partial<Pick<components['schemas']['ListedWorkflowRun'], 'start_origin'>> &
  Partial<
    Pick<
      DetailRun,
      | 'conversation_platform_id'
      | 'terminal_record'
      | 'continued_from_run_id'
      | 'adopted_by'
      | 'current_item'
      | 'open_restart'
      | 'usage'
    >
  >;

/** The status the console shows for each one the server stores: a `pending` run reads as running. */
const SHOWN_STATUS: Record<WorkflowRun['status'], RunStatus> = {
  pending: 'running',
  running: 'running',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};

/** The stored statuses the console shows as `shown`. */
export function storedStatuses(shown: RunStatus): WorkflowRun['status'][] {
  return (Object.keys(SHOWN_STATUS) as WorkflowRun['status'][]).filter(
    stored => SHOWN_STATUS[stored] === shown
  );
}

/** The statuses of a run that has not ended. */
export const ACTIVE_STATUSES: readonly RunStatus[] = ['running', 'paused'];

/** Whether the feed draws the run with its actions; an ended one is a plain row. */
export const isActive = (run: Pick<Run, 'status'>): boolean => ACTIVE_STATUSES.includes(run.status);

function normalizeWorkflowWait(wait: WorkflowWait): NormalizedWorkflowWait {
  if (wait.owner === 'node') {
    const { owner, ...normalized } = wait;
    void owner;
    return normalized;
  }
  const { owner, nodeId, bodyWaitId, iteration, sessionId, sessionProvider, ...normalized } = wait;
  void owner;
  void iteration;
  void sessionId;
  void sessionProvider;
  return { ...normalized, nodeId: `${nodeId}.${bodyWaitId}` };
}

function readCost(raw: Pick<RawWorkflowRun, 'status' | 'metadata' | 'usage'>): RunCost | null {
  if (raw.usage !== undefined) {
    const { usd } = raw.usage.totals;
    return usd === null ? null : { usd, certainty: reportCertainty(raw.usage.coverage.usd) };
  }
  // A resume does not clear the stored total, so a running run's is from an earlier stop.
  if (SHOWN_STATUS[raw.status] === 'running') return null;
  const usd: number | undefined = raw.metadata?.total_cost_usd;
  // A list row does not say which steps the total covers.
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0
    ? { usd, certainty: 'may_be_partial' }
    : null;
}

function reportCertainty(coverage: DetailRun['usage']['coverage']['usd']): RunCost['certainty'] {
  if (coverage.gaps.some(gap => gap.reason === 'run_not_ended')) return 'not_final';
  return coverage.state === 'complete' || coverage.state === 'not_applicable'
    ? 'complete'
    : 'may_be_partial';
}

/**
 * The platform conversation id that holds this run's messages — the id the
 * `/api/conversations/:id/messages` route accepts. CLI runs expose it as
 * `conversationPlatformId`; chat-dispatched (web) runs only expose the worker
 * conversation as `workerPlatformId`, which is where their agent output is
 * persisted (#2048). Null for list-sourced rows (neither field is present)
 * and for a run that hasn't loaded yet, so message fetching stays off there.
 */
export function runMessageConversationId(run: Run | undefined): string | null {
  if (run === undefined) return null;
  return run.conversationPlatformId ?? run.workerPlatformId;
}

function readRunProvenance(raw: RawWorkflowRun) {
  return {
    projectId: raw.codebase_id,
    projectName: raw.codebase_name ?? null,
    conversationId: raw.conversation_id ?? null,
    conversationPlatformId: raw.conversation_platform_id ?? null,
    workerPlatformId: raw.worker_platform_id ?? null,
    origin: raw.platform_type ?? null,
    parentRunId: raw.parent_run_id ?? null,
    continuedFromRunId: raw.continued_from_run_id ?? null,
    adoptedBy: raw.adopted_by ?? [],
    adoptedFromRunId: raw.adopted_from_run_id ?? null,
  };
}

/**
 * The rule `displayedRunOutcome` in @archon/workflows owns: a run completed by a binary
 * from before `completed_outcome` has only `outcome`, and a run that did not complete
 * shows none, though an older binary may have written `outcome` while it ran. The console
 * cannot import the engine; `scripts/run-outcome-parity.test.ts` holds the two equal.
 */
export function readOutcome(
  raw: Pick<RawWorkflowRun, 'status' | 'outcome' | 'completed_outcome'>
): RunOutcome {
  return raw.completed_outcome ?? (raw.status === 'completed' ? (raw.outcome ?? null) : null);
}

/** The wait the run is paused at; a wait beside an operator pause or a stop request is history. */
function readCurrentWait(raw: RawWorkflowRun): NormalizedWorkflowWait | null {
  if (raw.operator_pause?.state === 'paused' || raw.stop_request != null) return null;
  // The server could not read this pause, so there is no wait here to draw from it.
  if (raw.attention?.kind === 'unreadable') return null;
  const wait = raw.metadata?.wait;
  return wait === undefined ? null : normalizeWorkflowWait(wait);
}

/** The run's queued nodes; a run from a server that predates them has none. */
function readQueuedNodes(raw: RawWorkflowRun): Run['queuedNodes'] {
  return raw.queued_nodes ?? [];
}

/** Why the run's record refuses a resume; a server that predates the field refuses none. */
function readResumeRefusal(raw: RawWorkflowRun): Run['resumeRefusal'] {
  return raw.resume_refusal ?? null;
}

export function toRun(raw: RawWorkflowRun): Run {
  const activeNodes = Array.isArray(raw.active_nodes)
    ? raw.active_nodes.filter(nodeId => typeof nodeId === 'string' && nodeId.length > 0)
    : [];

  return {
    ...readRunProvenance(raw),
    id: raw.id,
    cost: readCost(raw),
    workflow: raw.workflow_name,
    itemKey: raw.item_key ?? null,
    itemTitle: raw.item_title ?? null,
    startOrigin: raw.start_origin,
    progress: raw.progress ?? null,
    status: SHOWN_STATUS[raw.status],
    waitingToStart: raw.status === 'pending',
    startWait: readStartWait(raw),
    ownerObservation: raw.owner_observation,
    attention: raw.attention ?? null,
    operatorPause: raw.operator_pause ?? null,
    stopping: raw.stop_request != null,
    outcome: readOutcome(raw),
    terminalRecord: raw.terminal_record ?? null,
    currentItem: raw.current_item,
    openRestart: raw.open_restart,
    startedAt: raw.started_at,
    lastActivityAt: raw.last_activity_at,
    activePhaseStartedAt: raw.active_phase_started_at ?? null,
    finishedAt: raw.completed_at ?? null,
    workingPath: raw.working_path ?? null,
    userMessage: raw.user_message ?? '',
    suppliedInputs: raw.supplied_inputs ?? {},
    activeNodes,
    queuedNodes: readQueuedNodes(raw),
    toolCallAttention: raw.status === 'running' ? (raw.metadata?.tool_call_attention ?? []) : [],
    wait: readCurrentWait(raw),
    stopReason: raw.metadata?.stop_reason ?? null,
    resumeRefusal: readResumeRefusal(raw),
    cancelledByNode: readCancelledByNode(raw.metadata),
  };
}

/** What a pending run records it waits for; a cancelled or failed start may keep the record. */
function readStartWait(raw: Pick<RawWorkflowRun, 'status' | 'metadata'>): Run['startWait'] {
  return raw.status === 'pending' ? (raw.metadata?.start_wait ?? null) : null;
}

function readCancelledByNode(meta: WorkflowRunMetadata | undefined): Run['cancelledByNode'] {
  const ending = meta?.cancelled_by_node;
  return ending == null ? null : { nodeId: ending.node_id, reason: ending.reason };
}

export interface ListRunsOptions {
  codebaseId?: QueryParams<'/api/dashboard/runs', 'get'>['codebaseId'];
  /** As the console shows them; `listRuns` asks for the stored ones behind each. */
  status?: readonly RunStatus[];
  /** What the server's run search looks for; it decides which runs match. */
  search?: string;
  /** Runs that ended at or after this time, in milliseconds. */
  endedAfter?: number;
  limit?: number;
  offset?: number;
}

/** One answer of the run list: a page of runs, and how many match in all and per status. */
export interface RunList {
  /** When the read was sent, on the clock of `performance.now()`. */
  askedAt: number;
  runs: Run[];
  /** Runs per stored status that match every filter but the status. */
  counts: components['schemas']['DashboardRunsResponse']['counts'];
  total: number;
}

/** What one page of a runs tab asks for. */
export interface RunsTabQuery {
  filter: 'all' | RunStatus;
  search: string;
  offset: number;
  /** The page of the runs that finished since `watchingSince`, which the Running tab lists too. */
  finishedOffset: number;
  /** When the page opened, in milliseconds. */
  watchingSince: number;
}

/** A runs tab: its page of runs, and on the Running tab a page of those that just finished. */
export type RunsTab = RunList & { finished: Pick<RunList, 'runs' | 'total'> | null };

type AttentionResponse = components['schemas']['RunsNeedingAttentionResponse'];
type AttentionQueueItem = components['schemas']['AttentionQueueItem'];

/** An ask a completed run left on its item: an ask no run holds. */
export type ItemAsk = Extract<AttentionQueueItem, { kind: 'ask' }> & { run?: undefined };

export function isItemAsk(item: AttentionQueueItem): item is ItemAsk {
  return item.kind === 'ask' && item.run === undefined;
}

/**
 * A run nothing moves until an operator acts, from the queue's entry for it: its owner is gone
 * (`owner_lost`), or it is paused and nothing can read or continue it (`unreadable`). It keeps
 * what it holds, its item and its resource slot among them. It can be a sub-run, and one item
 * can have several. Needs you and the run page draw it from these words and offer these steps.
 */
export interface StuckRun {
  runId: string;
  workflow: string;
  projectId: string | null;
  projectName: string | null;
  /** The item's key; null when the run is on no item or its item could not be read. */
  itemKey: string | null;
  label: string;
  reason: string;
  /** A step only a terminal can take. */
  command: string | null;
  /** Whether `resume` can move it; `abandon` always can. */
  resumable: boolean;
}

type StuckItem = Extract<AttentionQueueItem, { kind: 'owner_lost' | 'unreadable' }>;

/** What the console calls a sub-run whose process, on another machine, was not seen for a while. */
export const ELSEWHERE_LABEL = 'On another machine';

/** What the console calls a paused run it cannot describe. */
export const REPAIR_LABEL = 'Repair needed';

/**
 * What every surface calls a run nothing moves. An admitted start no process runs never began,
 * so it has no owner to lose: the queue says so with its `start` (`awaitingExecution`).
 */
export function stuckLabel(
  entry:
    | { kind: 'owner_lost'; start?: { requestId: string } }
    | { kind: 'unreadable'; reason: string }
): string {
  if (entry.kind === 'owner_lost') return entry.start === undefined ? 'Owner gone' : 'Not started';
  if (entry.reason === 'requirement_unmet') return 'GitHub not connected';
  return entry.reason === 'continuation_given_up' ? 'Cannot continue' : REPAIR_LABEL;
}

function stuckWords(item: StuckItem): Pick<StuckRun, 'label' | 'reason' | 'command' | 'resumable'> {
  const label = stuckLabel(item);
  if (item.kind === 'unreadable')
    return {
      label,
      reason: item.detail,
      command: null,
      // Once the user connected, a resume continues it. Any other detail names the resume that
      // can still work, if one can.
      resumable: item.reason === 'requirement_unmet',
    };
  if (item.start !== undefined)
    return {
      label,
      reason: 'Admitted but not started, and no process runs it.',
      command: `archon start execute ${item.start.requestId} --host ${item.start.hostId}`,
      resumable: false,
    };
  // The process that would have recorded the cancel is gone; only abandon ends the run.
  if (item.stopRequested !== undefined)
    return {
      label,
      reason: 'Cancelled, but the process that would stop it is gone.',
      command: null,
      resumable: false,
    };
  // A run that never began has nothing to resume.
  const began = item.observedStatus !== 'pending';
  return {
    label,
    reason: began
      ? `Recorded as ${item.observedStatus}, but the process that ran it is gone.`
      : 'Not started, and the process that would start it is gone.',
    command: null,
    resumable: began,
  };
}

const isStuckItem = (item: AttentionQueueItem): item is StuckItem =>
  item.kind === 'owner_lost' || item.kind === 'unreadable';

export function toStuckRuns(items: AttentionQueueItem[]): StuckRun[] {
  return items.filter(isStuckItem).map(item => ({
    runId: item.run.id,
    workflow: item.run.workflow,
    projectId: item.project?.codebaseId ?? null,
    projectName: item.project?.name ?? null,
    itemKey: item.item?.key ?? null,
    ...stuckWords(item),
  }));
}

type StalledItem = Extract<AttentionQueueItem, { kind: 'stalled' }>;
type OwnerElsewhereItem = Extract<AttentionQueueItem, { kind: 'owner_elsewhere' }>;
type StoppedItem = Extract<AttentionQueueItem, { kind: 'stopped' }>;
type RunFailedItem = Extract<AttentionQueueItem, { kind: 'run_failed' }>;

/**
 * A stalled run, a sub-run whose process on another machine was not seen for a while, or an item
 * no run holds that is not an ask: a stopped item, a failed run that
 * stopped no item, a refused or lost start, an overdue wait, an unreadable queued start, or work
 * that waits for a waker while none passes. No answer form fits it.
 */
type EntryItem =
  | Exclude<AttentionQueueItem, { run: unknown } | { kind: 'ask' }>
  | StalledItem
  | OwnerElsewhereItem;

function isEntryItem(item: AttentionQueueItem): item is EntryItem {
  return (
    item.kind === 'stalled' ||
    item.kind === 'owner_elsewhere' ||
    (item.kind !== 'ask' && !('run' in item))
  );
}

interface EntryFacts {
  ref: string;
  project: EntryItem['project'];
  item: EntryItem['item'];
  pausedAt: string | null;
}

/** A stall: its card draws the open calls and offers the next step as an action. */
export interface StalledEntry extends EntryFacts {
  kind: 'stalled';
  stall: Pick<StalledItem, 'run' | 'quietSince' | 'calls'>;
}

/** Any other entry: its card draws what `archon workflow attention` prints under the heading. */
export interface TextEntry extends EntryFacts {
  kind: Exclude<EntryItem['kind'], 'stalled' | 'stopped' | 'run_failed' | 'refused_start'>;
  /** The server's own text, next step included. */
  lines: string[];
  /** The run it is about, for a sub-run on another machine. This host refuses to resume it. */
  run?: Pick<OwnerElsewhereItem['run'], 'id' | 'workflow'>;
}

/**
 * A stopped item: its card draws the server's text, links the run that stopped it, and offers
 * its resume and its restart where the text does (`resumable`, `restartable`).
 */
export interface StoppedEntry extends EntryFacts {
  kind: 'stopped';
  lines: string[];
  stoppedIn: Pick<StoppedItem['stoppedIn'], 'runId' | 'workflow'>;
  /**
   * The stop offers restarting its run (`restartable` on the item): it failed with a known
   * outcome, or a restart of it was refused, and it did not run on a pull request's head. Its
   * text names `archon workflow restart` then.
   */
  restartable: boolean;
  /**
   * The run failed with a known outcome and can be resumed (`failed.resumeRefusal` is null on
   * the item): its text leads with `archon workflow resume`, the restart second when it has one.
   */
  resumable: boolean;
}

/**
 * A failed run that stopped no item, one that observes its item or one on no item: its card
 * draws the server's text, links the run and offers resume, restart from its record and
 * abandon, as the entry allows. A timer's failures on no item are one entry, with the newest as
 * the run.
 */
export interface RunFailedEntry extends EntryFacts {
  kind: 'run_failed';
  lines: string[];
  failedIn: RunFailedItem['failedIn'];
  /** Whether the run can be resumed (`failed.resumeRefusal` is null on the item). */
  resumable: boolean;
  restart: RunFailedItem['restart'];
  /** The timer whose failures these are, with how many are open; absent for any other run. */
  timer: RunFailedItem['timer'];
}

/**
 * A refused start: its card draws the server's text, and offers the restart again when the
 * start was the restart of a run (`restartOf`).
 */
export interface RefusedStartEntry extends EntryFacts {
  kind: 'refused_start';
  lines: string[];
  restartOf: Pick<StoppedItem['stoppedIn'], 'runId' | 'workflow'> | undefined;
}

export type AttentionEntry =
  StalledEntry | StoppedEntry | RunFailedEntry | RefusedStartEntry | TextEntry;

export interface RunsAttention {
  /** When this read was sent (`performance.now()`): it knows of everything answered before. */
  askedAt: number;
  runs: Run[];
  stuck: StuckRun[];
  asks: ItemAsk[];
  /** Stalled runs, sub-runs on another machine, and everything no run holds that is not an ask. */
  entries: AttentionEntry[];
  /** Each listed ref the caller may not answer, with the server's reason. */
  answerRefusals: AttentionResponse['answerRefusals'];
  /** The id of every item the list holds open, whether a run or an ask holds it. */
  itemIds: ReadonlySet<string>;
  /** The ref of every item the list holds, as the attention stream names it. */
  refs: ReadonlySet<string>;
  degraded: NonNullable<AttentionResponse['degraded']>;
}

/**
 * The listed entries (`AttentionEntry`), with the server's text for each but a stall. An entry
 * drawn from text the server did not send breaks the response's contract, so it throws rather
 * than vanish from the page.
 */
export function toAttentionEntries(
  items: AttentionQueueItem[],
  lines: AttentionResponse['lines']
): AttentionEntry[] {
  return items.filter(isEntryItem).map((item): AttentionEntry => {
    const { ref, project, pausedAt } = item;
    const entry = { ref, project, item: item.item, pausedAt };
    if (item.kind === 'stalled') {
      const { run, quietSince, calls } = item;
      return { ...entry, kind: item.kind, stall: { run, quietSince, calls } };
    }
    const text = lines[ref];
    if (text === undefined) throw new Error(`Attention endpoint listed ${ref} without its text`);
    if (item.kind === 'stopped') {
      const { runId, workflow } = item.stoppedIn;
      return {
        ...entry,
        kind: item.kind,
        lines: text,
        stoppedIn: { runId, workflow },
        restartable: item.restartable === true,
        resumable:
          item.failed !== undefined &&
          item.failed.outcomeUnknown === undefined &&
          item.failed.resumeRefusal === null,
      };
    }
    if (item.kind === 'run_failed') {
      const { failedIn, failed, restart, timer } = item;
      const resumable = failed.resumeRefusal === null;
      return { ...entry, kind: item.kind, lines: text, failedIn, resumable, restart, timer };
    }
    if (item.kind === 'refused_start') {
      const { restartOf, workflow } = item.start;
      return {
        ...entry,
        kind: item.kind,
        lines: text,
        // The workflow names the run only in the confirmations restart never asks for.
        restartOf:
          restartOf === undefined
            ? undefined
            : { runId: restartOf, workflow: workflow ?? 'its workflow' },
      };
    }
    if (item.kind === 'owner_elsewhere') {
      const { id, workflow } = item.run;
      return { ...entry, kind: item.kind, lines: text, run: { id, workflow } };
    }
    return { ...entry, kind: item.kind, lines: text };
  });
}

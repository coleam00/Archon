/**
 * The text of the attention queue for a reader at a terminal, person or agent: one owner
 * for what an item says in the list and the single read, and for the one line the watch
 * prints for each change. An item's text is enough to act on by itself: what is asked, what
 * is recommended and why, what each option does, and the exact command that answers this
 * occurrence. A watch line only names the item, by the ref its single read takes.
 * `--json` remains the complete machine form. What an item no run holds says under its
 * heading comes from `@archon/workflows/attention-text`, which the server also serves to
 * the Web UI, and what an item a run holds says from `@archon/workflows/run-needs-text`, which
 * the views of one run also print, so all say the same thing.
 */
import {
  isHeldByRun,
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type RunAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { type AttentionQueueScope, isInstallWide } from '@archon/workflows/attention-query';
import {
  attentionItemBrief,
  briefLine,
  usageLimitItemName,
} from '@archon/workflows/attention-brief';
import type { ClassifiedAttentionStreamLine } from '@archon/workflows/attention-needs';
import { oneLine } from '@archon/workflows/one-line';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import {
  limitMovesLine,
  limitSwitchLines,
  queuedItemLines,
} from '@archon/workflows/run-needs-text';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { formatAge } from '@archon/paths/duration';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import type {
  AttentionAnswerer,
  AttentionAnswererProof,
} from '@archon/workflows/schemas/workflow-run';
import { claimHolderText, claimText } from '@archon/workflows/schemas/attention-claim';
import type { WorkflowNotice } from '@archon/workflows/workflow-notice';

/**
 * How much of a paused run's item its text carries. The list prints a `brief`: the question's
 * first line and a pointer to the rest. The single read prints the `full` message. Both carry
 * the recommendation, the options and the answer commands. An ask no run holds prints whole in
 * both.
 */
export type AttentionItemDetail = 'brief' | 'full';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** When the run that holds `item` paused or stalled, as its heading says it. */
function heldSince(item: RunAttentionQueueItem): string {
  if (item.kind === 'owner_lost') return 'owner gone';
  if (item.kind === 'owner_elsewhere') return 'on another machine';
  if (item.pausedAt === null) return 'pause time not recorded';
  const age = `${formatAge(item.pausedAt)} ago`;
  if (item.kind === 'stopping') return `stopping, asked ${age}`;
  return item.kind === 'stalled' ? `stalled, noticed ${age}` : `paused ${age}`;
}

/**
 * The line that heads an item: the run that holds it, or, for an item no run holds, its
 * ref and what it is; then the work item it is about, by key and title, and since when.
 */
function headingLine(item: AttentionQueueItem): string {
  const files = item.kind === 'unread_trigger_files' || item.kind === 'event_sources';
  const project = item.project?.name ?? (isInstallWide(item) ? 'this install' : '(no project)');
  const mark = item.priority ? '  priority' : '';
  const title = item.item?.title == null ? '' : `: ${item.item.title}`;
  const about = item.item === undefined ? '' : `  item ${item.item.key}${title}`;
  if (isHeldByRun(item)) {
    return `  ${item.run.id}  ${item.run.workflow}  ${project}${about}  ${heldSince(item)}${mark}`;
  }
  const [what, event] = withoutRunWords(item);
  const at =
    item.kind === 'no_waker'
      ? item.lastPass === null
        ? 'no wake pass recorded'
        : `last wake pass ${formatAge(item.lastPass)} ago`
      : files
        ? 'open until each file is fixed or removed'
        : item.pausedAt === null
          ? `${event} time not recorded`
          : `${event} ${formatAge(item.pausedAt)} ago`;
  return `  ${item.ref}  ${what}  ${project}${about}  ${at}${mark}`;
}

/** What the heading of an item no run holds calls it, and the event its time is of. */
function withoutRunWords(
  item: Parameters<typeof attentionItemWithoutRunLines>[0]
): [string, string] {
  return item.kind === 'processes_left' && item.found.state === 'unreadable'
    ? ['search for left processes failed', 'first failed']
    : withoutRunHeading[item.kind];
}

const withoutRunHeading: Record<AttentionQueueItemWithoutRun['kind'], [string, string]> = {
  ask: ['open ask', 'opened'],
  overdue_wait: ['overdue wait', 'opened'],
  stopped: ['stopped', 'ended'],
  run_failed: ['run failed', 'ended'],
  refused_start: ['refused start', 'refused'],
  preparation_lost: ['preparer gone', 'claimed'],
  unreadable_start: ['unreadable start', 'queued'],
  undrained_start: ['undrained start', 'queued'],
  unmet_hold: ['wait needs someone', 'set'],
  drain_failed: ['drain failed', 'queued'],
  usage_limited_start: ['start held for a usage limit', 'queued'],
  // Its time is the last wake pass, not when it opened.
  no_waker: ['no waker', 'opened'],
  // It records no time: nothing records when a file stopped reading.
  unread_trigger_files: ['unread trigger files', 'opened'],
  overdue_clock: ['clock time not started', 'due'],
  wake_job_failing: ['wake job fails', 'began'],
  event_sources: ['event sources', 'opened'],
  container_leaked: ['container left behind', 'failed to remove'],
  processes_left: ['processes left behind', 'run ended'],
};

/** An item's heading line, then what its run is part of, its labels, and who holds it. */
function headLines(item: AttentionQueueItem): string[] {
  const run = isHeldByRun(item) ? item.run : undefined;
  const lines = [headingLine(item)];
  if (run !== undefined && run.fanOut !== null)
    lines.push(`    fan-out item ${String(run.fanOut.index)} of run ${run.fanOut.parentRunId}`);
  else if (run !== undefined && run.parentRunId !== null)
    lines.push(`    child of run ${run.parentRunId}`);
  const labels = Object.entries(item.labels);
  if (labels.length > 0)
    lines.push(`    labels: ${labels.map(([key, value]) => `${key}=${value}`).join(', ')}`);
  if (item.kind === 'ask' && item.claim !== undefined) lines.push(`    ${claimText(item.claim)}`);
  return lines;
}

/** One queue item as a block of text lines. */
export function attentionItemLines(
  item: AttentionQueueItem,
  detail: AttentionItemDetail
): string[] {
  // No run holds it, so no run command answers it: it is answered by its ref.
  const body = isHeldByRun(item)
    ? queuedItemLines(item, detail)
    : attentionItemWithoutRunLines(item);
  return [...headLines(item), ...body.map(line => `    ${line}`)];
}

type UsageLimitItem = Extract<AttentionQueueItem, { kind: 'usage_limit' }>;

/** The key of the one limit an item waits on: its provider and the credential that ran out. */
const limitKey = (item: UsageLimitItem): string | undefined =>
  item.provider === undefined
    ? undefined
    : JSON.stringify([
        item.provider,
        item.credential?.source,
        item.credential?.source === 'archon' ? item.credential.name : undefined,
      ]);

/** The usage-limit items one entry of the list holds, from the first of them. */
type LimitGroup = [UsageLimitItem, ...UsageLimitItem[]];

/**
 * The list as text blocks, one per entry. The usage-limit items of one limit (a provider and
 * the credential that ran out) are one entry, at the place of the first of them, naming each
 * run it holds: one limit is one thing to act on. Every other item is its own entry, and so is
 * a usage-limit item whose wait recorded no provider, since nothing says which limit holds it.
 * Each run keeps its own retry time.
 */
export function attentionListBlocks(items: readonly AttentionQueueItem[]): string[][] {
  const limits = new Map<string, LimitGroup>();
  const entries: (AttentionQueueItem | LimitGroup)[] = [];
  for (const item of items) {
    if (item.kind !== 'usage_limit') {
      entries.push(item);
      continue;
    }
    const key = limitKey(item);
    const held = key === undefined ? undefined : limits.get(key);
    if (held !== undefined) {
      held.push(item);
      continue;
    }
    const group: LimitGroup = [item];
    if (key !== undefined) limits.set(key, group);
    entries.push(group);
  }
  return entries.map(entry =>
    Array.isArray(entry) ? usageLimitLines(entry) : attentionItemLines(entry, 'brief')
  );
}

/** One limit and the runs it holds, each with its node, retry time and commands. */
function usageLimitLines(group: LimitGroup): string[] {
  const runs = group.length === 1 ? '1 run' : `${String(group.length)} runs`;
  const lines = [
    `  ${usageLimitItemName(group[0])}, holding ${runs}`,
    ...limitSwitchLines(group[0]).map(line => `    ${line}`),
  ];
  for (const item of group)
    lines.push(
      ...headLines(item).map(line => `  ${line}`),
      `      ${item.run.node}: tries again by itself at ${item.resetAt}`,
      `      ${limitMovesLine(item)}`
    );
  return lines;
}

/** Who answered and how their name was established, as a trailing clause. */
export function answererText(
  answeredBy: AttentionAnswerer | null,
  byProof: AttentionAnswererProof | null
): string {
  return answeredBy === null ? '' : ` by ${claimHolderText(answeredBy, byProof)}`;
}

/** A notice as one line short enough to read aloud: when, what it said, its labels. */
export function noticeText(notice: Pick<WorkflowNotice, 'at' | 'labels' | 'text'>): string {
  const time = new Date(notice.at);
  const at = Number.isNaN(time.getTime()) ? notice.at : `${time.toISOString().slice(0, 16)}Z`;
  const labels = Object.entries(notice.labels).map(([key, value]) => `${key}=${value}`);
  return [at, notice.text, ...(labels.length > 0 ? [labels.join(' ')] : [])].join('  ');
}

/** How an entry closed. */
function closedText(line: Extract<AttentionStreamLine, { type: 'resolved' }>): string {
  switch (line.reason) {
    case 'answered':
      return `answered${line.answeredVia === null ? '' : ` via ${line.answeredVia}`}${answererText(line.answeredBy, line.answeredByProof)}${line.answeredFromRun === null ? '' : ` from run ${line.answeredFromRun.runId} (node ${line.answeredFromRun.nodePath})`}`;
    case 'withdrawn':
      // Only the entry closed. The run that held it can still need someone: its owner was lost.
      return 'without an answer';
    case 'replaced':
      return `replaced by the asks of run ${line.replacedByRunId}`;
    case 'no_longer_listed':
      return 'no longer listed';
  }
}

/** How a run ended: its outcome, where it failed, and the reasons the stream carries, cut to fit. */
function terminalText(line: Extract<AttentionStreamLine, { type: 'terminal' }>): string {
  const outcome = line.outcome === null ? '' : ` (${line.outcome})`;
  const cause =
    line.cause === null
      ? ''
      : ` at ${line.cause.node} (${line.cause.errorClass ?? 'error class not recorded'})`;
  const reasons =
    line.reason === undefined ? '' : `: ${briefLine(line.reason.map(oneLine).join('; '))}`;
  return `${line.workflow ?? 'run'} ${line.status}${outcome}${cause}${reasons}`;
}

/** What a stream line says after its `needs`. */
interface WatchFields {
  /** The ref `workflow attention --ref` takes, or the run id for a line about a run. Never cut. */
  name?: string;
  /** The key of the work item. Absent also when the line cannot know it, as a close cannot. */
  item?: string | null;
  text: string;
}

function watchFields(
  line: Exclude<AttentionStreamLine, { type: 'error' | 'ready' | 'bookmark' }>
): WatchFields {
  switch (line.type) {
    case 'attention':
      return {
        name: line.item.ref,
        item: line.item.item?.key,
        text: attentionItemBrief(line.item),
      };
    case 'resolved':
      return { name: line.ref, text: `closed: ${closedText(line)}` };
    case 'unmatched':
      return { name: line.ref, text: 'closed: no longer matches the label filter' };
    case 'terminal':
      return { name: line.runId, text: terminalText(line) };
    case 'resumed':
      return { name: line.runId, text: `${line.workflow ?? 'run'} resumed` };
    case 'notice':
      return { name: line.runId, text: noticeText(line) };
    case 'owner_lost':
      return {
        name: line.runId,
        item: line.item,
        text: `${line.workflow ?? 'run'} is ${line.observedStatus} but its owner is gone`,
      };
    case 'degraded':
      return {
        text:
          line.reason === 'not_reading'
            ? 'This watch cannot read the store and shows nothing new until it can. It keeps trying, and says when it reads again.'
            : 'Attention stream coverage may be incomplete because a run could not be read. Check the operator log; reconnect after repairing the read failure.',
      };
    case 'reading':
      return { text: 'This watch reads again. Nothing was lost: a change not shown yet follows.' };
  }
}

/**
 * One stream line as one line of text: what it asks of its reader (`needs`), which entry or run,
 * its work item and what it is about, two spaces between them. No field holds a line break or
 * two spaces, whoever wrote it. None for a bookmark.
 */
export function attentionStreamText(
  line: Exclude<ClassifiedAttentionStreamLine, { type: 'error' | 'ready' }>
): string | undefined {
  if (line.type === 'bookmark') return undefined;
  const { name, item, text } = watchFields(line);
  return [line.needs, name, item, text]
    .filter(field => field != null)
    .map(oneLine)
    .join('  ');
}

/** What a text watch says once, when it has started: its scope, and what shows more than a line. */
export function watchStartText(scope: AttentionQueueScope): string {
  const where = scope.kind === 'all' ? 'this install' : `project ${scope.project.name}`;
  return `Watching ${where} for attention. Ctrl-C stops. An entry in full: ${command('attention --ref <ref>')}. A run: ${command('get <run-id>')}.`;
}

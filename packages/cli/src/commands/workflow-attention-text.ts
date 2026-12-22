/**
 * The text of the attention queue for a reader at a terminal, person or agent: one owner
 * for what an item and a stream line say, shared by the list, the single read and the
 * watch. An item's text is enough to act on by itself: what is asked, what is recommended
 * and why, what each option does, and the exact command that answers this occurrence.
 * `--json` remains the complete machine form. What an item no run holds says under its
 * heading comes from `@archon/workflows/attention-text`, which the server also serves to
 * the Web UI, so both say the same thing.
 */
import {
  isHeldByRun,
  usageLimitName,
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type RunAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { type AttentionQueueScope } from '@archon/workflows/attention-query';
import {
  attentionItemWithoutRunLines,
  stalledLines,
  unreadableRunLines,
} from '@archon/workflows/attention-text';
import { limitCredentialLines } from '@archon/workflows/credential-switch';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { formatAge } from '@archon/paths/duration';
import {
  CLI_WORKFLOW_SURFACE,
  spellWorkflowCommand,
  spellRunCommand,
} from '@archon/workflows/deps';
import { pauseAnswer, pauseAnswerLines, queueItemPause } from '@archon/workflows/pause-answer';
import type {
  AttentionAnswerer,
  AttentionAnswererProof,
} from '@archon/workflows/schemas/workflow-run';
import { claimHolderText, claimText } from '@archon/workflows/schemas/attention-claim';
import type { WorkflowNotice } from '@archon/workflows/workflow-notice';

/**
 * How much of a paused run's item its text carries. The list and the watch print a `brief`:
 * the question's first line and a pointer to the rest. The single read prints the `full`
 * message. Both carry the recommendation, the options and the answer commands. An ask no
 * run holds always prints whole, since no single read exists for it.
 */
export type AttentionItemDetail = 'brief' | 'full';

const BRIEF_QUESTION_LENGTH = 200;

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/** The first line of a message that says anything, cut to a length a block can carry. */
function firstLine(message: string): string {
  const line = message.split('\n').find(candidate => candidate.trim() !== '') ?? '';
  const text = line.trim();
  return text.length > BRIEF_QUESTION_LENGTH
    ? `${text.slice(0, BRIEF_QUESTION_LENGTH - 1)}…`
    : text;
}

const question = (message: string, detail: AttentionItemDetail): string =>
  detail === 'full' ? message : firstLine(message);

/**
 * A pause a run holds: what is asked, and every way to answer it by its ref, which names
 * the occurrence the reader saw.
 */
function pauseLines(
  item: Extract<RunAttentionQueueItem, { kind: 'ask' }>,
  detail: AttentionItemDetail
): string[] {
  const pause = queueItemPause(item);
  return [
    `${item.run.node}: ${question(item.message, detail)}`,
    ...pauseAnswerLines(CLI_WORKFLOW_SURFACE, pause),
    ...(detail === 'brief'
      ? [`full question: ${pauseAnswer(CLI_WORKFLOW_SURFACE, pause).see}`]
      : []),
  ];
}

/** What an item a run holds says under its heading line. */
function itemBody(item: RunAttentionQueueItem, detail: AttentionItemDetail): string[] {
  const { run } = item;
  switch (item.kind) {
    case 'ask':
      return pauseLines(item, detail);
    case 'usage_limit':
      return [
        `${item.run.node}: ${limitName(item)} reached; tries again by itself at ${item.resetAt}`,
        ...limitSwitchLines(item),
        `retry sooner: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id)}, or stop it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`,
      ];
    case 'stalled':
      return stalledLines(item);
    case 'unreadable':
      return unreadableRunLines(CLI_WORKFLOW_SURFACE, { ...item, runId: run.id });
    case 'stopping':
      return [
        `running, stopping since ${item.stopRequested.at}; its executor records it cancelled, nobody has to act`,
      ];
    case 'owner_lost': {
      // It still holds what it took: its item, and the slot of a resource it runs under.
      const holding = item.item === undefined ? '' : `, holding item ${item.item.key}`;
      if (item.start !== undefined)
        return [
          `admitted but not started, and no process runs it${holding}`,
          `start it: archon trigger execute ${item.start.requestId} --host ${item.start.hostId}, or end it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`,
        ];
      // The executor that would record the cancel is gone: only abandon ends the run.
      if (item.stopRequested !== undefined)
        return [
          `stop requested at ${item.stopRequested.at}, but no live owner carries it out${holding}`,
          `end it once its processes are gone: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`,
        ];
      // A pending sub-run never started, so there is nothing to resume.
      if (item.observedStatus === 'pending')
        return [
          `never started, and the process that made it is gone${holding}`,
          `end it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`,
        ];
      return [
        `${item.observedStatus} but its owner is gone${holding}`,
        `continue it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', run.id)}, or end it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id)}`,
      ];
    }
  }
}

/** When the run that holds `item` paused or stalled, as its heading says it. */
function heldSince(item: RunAttentionQueueItem): string {
  if (item.kind === 'owner_lost') return 'owner gone';
  if (item.pausedAt === null) return 'pause time not recorded';
  const age = `${formatAge(item.pausedAt)} ago`;
  if (item.kind === 'stopping') return `stopping, asked ${age}`;
  return item.kind === 'stalled' ? `stalled, noticed ${age}` : `paused ${age}`;
}

/**
 * The line that heads an item: the run that holds it, or, for an item no run
 * holds, its ref as an open ask with the item it belongs to and when it opened.
 */
function headingLine(item: AttentionQueueItem): string {
  const install = item.kind === 'no_waker' || item.kind === 'unread_trigger_files';
  const project = install ? 'this install' : (item.project?.name ?? '(no project)');
  const mark = item.priority ? '  priority' : '';
  if (isHeldByRun(item)) {
    return `  ${item.run.id}  ${item.run.workflow}  ${project}  ${heldSince(item)}${mark}`;
  }
  const key = item.item === undefined ? '' : `  item ${item.item.key}`;
  const [what, event] = withoutRunHeading[item.kind];
  const at =
    item.kind === 'no_waker'
      ? item.lastPass === null
        ? 'no wake pass recorded'
        : `last wake pass ${formatAge(item.lastPass)} ago`
      : item.kind === 'unread_trigger_files'
        ? 'open until each file is fixed or removed'
        : item.pausedAt === null
          ? `${event} time not recorded`
          : `${event} ${formatAge(item.pausedAt)} ago`;
  return `  ${item.ref}  ${what}  ${project}${key}  ${at}${mark}`;
}

/** What the heading of an item no run holds calls it, and the event its time is of. */
const withoutRunHeading: Record<AttentionQueueItemWithoutRun['kind'], [string, string]> = {
  ask: ['open ask', 'opened'],
  overdue_wait: ['overdue wait', 'opened'],
  stopped: ['stopped', 'ended'],
  run_failed: ['run failed', 'ended'],
  refused_start: ['refused start', 'refused'],
  preparation_lost: ['preparer gone', 'claimed'],
  unreadable_start: ['unreadable start', 'queued'],
  undrained_start: ['undrained start', 'queued'],
  drain_failed: ['drain failed', 'queued'],
  usage_limited_start: ['start held for a usage limit', 'queued'],
  // Its time is the last wake pass, not when it opened.
  no_waker: ['no waker', 'opened'],
  // It records no time: nothing records when a file stopped reading.
  unread_trigger_files: ['unread trigger files', 'opened'],
  container_leaked: ['container left behind', 'failed to remove'],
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
  const body = isHeldByRun(item) ? itemBody(item, detail) : attentionItemWithoutRunLines(item);
  return [...headLines(item), ...body.map(line => `    ${line}`)];
}

type UsageLimitItem = Extract<AttentionQueueItem, { kind: 'usage_limit' }>;

/**
 * The limit a usage-limit item waits on, by its provider when the wait recorded one, and the
 * credential that ran out when its failure recorded it.
 */
const limitName = (item: UsageLimitItem): string =>
  item.provider === undefined
    ? 'usage or rate limit (provider not recorded)'
    : usageLimitName({ ...item, provider: item.provider });

/** How to move off the credential that ran out, when the failure recorded one. */
const limitSwitchLines = (item: UsageLimitItem): string[] =>
  limitCredentialLines(item.credential, 'it goes again on the next wake pass');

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
    `  ${limitName(group[0])}, holding ${runs}`,
    ...limitSwitchLines(group[0]).map(line => `    ${line}`),
  ];
  for (const item of group)
    lines.push(
      ...headLines(item).map(line => `  ${line}`),
      `      ${item.run.node}: tries again by itself at ${item.resetAt}`,
      `      retry sooner: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', item.run.id)}, or stop it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', item.run.id)}`
    );
  return lines;
}

/** How a line names the item that closed: by the run that held it, else by its ref. */
function closedItemName(line: { ref: string; runId?: string }): string {
  return line.runId === undefined ? `Item ${line.ref}` : `Run ${line.runId}`;
}

type RunContext = Pick<Extract<AttentionStreamLine, { runId: string }>, 'workflow' | 'parentRunId'>;

/** What the run is part of, as a trailing sentence; empty when the stream has no run to read. */
function runContextText(line: RunContext): string {
  if (line.workflow === null) return '';
  return line.parentRunId === null
    ? ` Workflow ${line.workflow}.`
    : ` Workflow ${line.workflow}, child of run ${line.parentRunId}.`;
}

/** A run that ended; one that needs a look also says which command shows more. */
function terminalText(line: Extract<AttentionStreamLine, { type: 'terminal' }>): string {
  const outcome = line.outcome === null ? '' : ` (${line.outcome})`;
  const cause =
    line.cause === null
      ? ''
      : `: node ${line.cause.node} (${line.cause.errorClass ?? 'error class not recorded'})`;
  const more =
    line.status === 'failed' || line.outcome === 'failed'
      ? ` Show more with ${command(`get ${line.runId}`)}.`
      : '';
  return `Run ${line.runId} ${line.status}${outcome}${cause}.${runContextText(line)}${more}`;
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

/** How an item closed, as the rest of the sentence that names it. */
function closedText(line: Extract<AttentionStreamLine, { type: 'resolved' }>): string {
  switch (line.reason) {
    case 'answered':
      return `was answered${line.answeredVia === null ? '' : ` via ${line.answeredVia}`}${answererText(line.answeredBy, line.answeredByProof)}${line.answeredFromRun === null ? '' : ` from run ${line.answeredFromRun.runId} (node ${line.answeredFromRun.nodePath})`}.`;
    case 'withdrawn':
      // A run can hold another item still: a second stall, or the owner that was lost.
      return line.runId === undefined
        ? 'no longer needs attention.'
        : 'had an attention item close without an answer.';
    case 'replaced':
      return `was replaced by the asks of run ${line.replacedByRunId}.`;
    case 'no_longer_listed':
      return 'is no longer listed.';
  }
}

/** The text for one stream line; none for a bookmark. */
export function attentionStreamText(
  line: Exclude<AttentionStreamLine, { type: 'error' }>,
  scope: AttentionQueueScope
): string[] {
  switch (line.type) {
    case 'attention':
      return [
        line.snapshot ? 'Needs attention:' : 'Needs attention now:',
        ...attentionItemLines(line.item, 'brief'),
      ];
    case 'resolved':
      return [`${closedItemName(line)} ${closedText(line)}${runContextText(line)}`];
    case 'unmatched':
      return [`${closedItemName(line)} no longer matches the label filter.${runContextText(line)}`];
    case 'terminal':
      return [terminalText(line), ...(line.reason ?? []).map(reason => `  ${reason}`)];
    case 'resumed':
      return [`Run ${line.runId} resumed (${line.status}).${runContextText(line)}`];
    case 'notice':
      return [noticeText(line)];
    case 'owner_lost': {
      // It still holds what it took: its item, and the slot of a resource it runs under.
      const held = line.item == null ? '' : ` It still holds item ${line.item}.`;
      return [
        `Run ${line.runId} is ${line.observedStatus} but its owner is gone.${runContextText(line)}${held} ` +
          `Show more with ${command(`get ${line.runId}`)}, continue it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', line.runId)}, or abandon it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', line.runId)}.`,
      ];
    }
    case 'ready':
      return [
        `Watching ${scope.kind === 'all' ? 'this install' : `project ${scope.project.name}`} for attention. Ctrl-C stops.`,
      ];
    case 'degraded':
      return [
        'Attention stream coverage may be incomplete because a run could not be read. Check the operator log; reconnect after repairing the read failure.',
      ];
    case 'bookmark':
      return [];
  }
}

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
  type AttentionQueueItem,
  type AttentionQueueItemWithoutRun,
  type RunAttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { type AttentionQueueScope } from '@archon/workflows/attention-query';
import {
  attentionItemWithoutRunLines,
  offerLines,
  stalledLines,
} from '@archon/workflows/attention-text';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { formatAge } from '@archon/paths/duration';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import {
  legacyOccurrenceStep,
  type AttentionAnswerer,
} from '@archon/workflows/schemas/workflow-run';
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

/** A question a paused run holds, which the run's answer commands answer. */
type RunAsk = Extract<RunAttentionQueueItem, { kind: 'attention' }>;

/** The command that answers `ask` in its form, pinned to the occurrence the reader saw. */
function answerCommand(ask: RunAsk): string {
  const { id, occurrence } = ask.run;
  const pin = `--occurrence ${occurrence}`;
  switch (ask.form) {
    case 'message':
      return command(`answer ${id} ${pin} --text <your answer>`);
    case 'approval':
      return command(`respond ${id} approve|reject ${pin} [text]`);
    case 'select':
      return (
        command(`respond ${id} <option> ${pin} [text]`) +
        (ask.other === true ? " ('other' needs text)" : '')
      );
    case 'multi_select':
      return command(`answer ${id} ${pin} --choose <option> [--choose <option>]… [--text <text>]`);
  }
}

/** An attention wait: what is asked, recommended and offered, and how to answer it. */
function askLines(ask: RunAsk, detail: AttentionItemDetail): string[] {
  const { id, node, occurrence } = ask.run;
  const lines = [`${node}: ${question(ask.message, detail)}`];
  // A wait paused before answers existed takes none; it resumes.
  if (legacyOccurrenceStep(occurrence) !== undefined)
    return [...lines, `when it is done, resume: ${command(`resume ${id}`)}`];
  lines.push(...offerLines(ask));
  if (ask.recommendation !== undefined)
    lines.push(
      `accept the recommendation: ${command(`respond ${id} --recommended --occurrence ${occurrence} [--text <why>]`)}`
    );
  lines.push(`answer: ${answerCommand(ask)}`);
  if (detail === 'brief') lines.push(`full question: ${command(`attention ${id}`)}`);
  return lines;
}

/** What an item a run holds says under its heading line. */
function itemBody(item: RunAttentionQueueItem, detail: AttentionItemDetail): string[] {
  const { run } = item;
  switch (item.kind) {
    case 'attention':
      return askLines(item, detail);
    case 'awaiting_response':
      return [
        `gate '${item.run.node}': ${question(item.message, detail)}`,
        `answer: ${command(`approve ${run.id} --occurrence ${item.run.occurrence} [comment]`)}, or reject or respond <decision> the same way`,
        ...(detail === 'brief' ? [`full question: ${command(`attention ${run.id}`)}`] : []),
      ];
    case 'usage_limit':
      return [
        `${item.run.node}: ${limitName(item)} reached; tries again by itself at ${item.resetAt}`,
        `retry sooner: ${command(`resume ${run.id}`)}, or stop it: ${command(`abandon ${run.id}`)}`,
      ];
    case 'stalled':
      return stalledLines(item);
    case 'unreadable':
      return [
        `needs a look: ${item.detail}`,
        `show more: ${command(`get ${run.id}`)}, then resume or abandon it`,
      ];
    case 'owner_lost': {
      // It still holds what it took: its item, and the slot of a resource it runs under.
      const holding = item.item === undefined ? '' : `, holding item ${item.item.key}`;
      if (item.start !== undefined)
        return [
          `admitted but not started, and no process runs it${holding}`,
          `start it: archon trigger execute ${item.start.requestId} --host ${item.start.hostId}, or end it: ${command(`abandon ${run.id}`)}`,
        ];
      // A pending sub-run never started, so there is nothing to resume.
      if (item.observedStatus === 'pending')
        return [
          `never started, and the process that made it is gone${holding}`,
          `end it: ${command(`abandon ${run.id}`)}`,
        ];
      return [
        `${item.observedStatus} but its owner is gone${holding}`,
        `continue it: ${command(`resume ${run.id}`)}, or end it: ${command(`abandon ${run.id}`)}`,
      ];
    }
  }
}

/** When the run that holds `item` paused or stalled, as its heading says it. */
function heldSince(item: RunAttentionQueueItem): string {
  if (item.kind === 'owner_lost') return 'owner gone';
  if (item.pausedAt === null) return 'pause time not recorded';
  const age = `${formatAge(item.pausedAt)} ago`;
  return item.kind === 'stalled' ? `stalled, noticed ${age}` : `paused ${age}`;
}

/**
 * The line that heads an item: the run that holds it, or, for an item no run
 * holds, its ref as an open ask with the item it belongs to and when it opened.
 */
function headingLine(item: AttentionQueueItem): string {
  const project =
    item.kind === 'no_waker' ? 'this install' : (item.project?.name ?? '(no project)');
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
      : item.pausedAt === null
        ? `${event} time not recorded`
        : `${event} ${formatAge(item.pausedAt)} ago`;
  return `  ${item.ref}  ${what}  ${project}${key}  ${at}${mark}`;
}

/** What the heading of an item no run holds calls it, and the event its time is of. */
const withoutRunHeading: Record<AttentionQueueItemWithoutRun['kind'], [string, string]> = {
  attention: ['open ask', 'opened'],
  overdue_wait: ['overdue wait', 'opened'],
  stopped: ['stopped', 'ended'],
  run_failed: ['run failed', 'ended'],
  refused_start: ['refused start', 'refused'],
  preparation_lost: ['preparer gone', 'claimed'],
  unreadable_start: ['unreadable start', 'queued'],
  // Its time is the last wake pass, not when it opened.
  no_waker: ['no waker', 'opened'],
};

/** An item's heading line, then what its run is part of and its labels. */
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

/** The limit a usage-limit item waits on: the forge's, or its provider's when recorded. */
const limitName = (item: UsageLimitItem): string =>
  item.source === 'forge'
    ? 'forge rate limit'
    : item.provider === undefined
      ? 'usage or rate limit (provider not recorded)'
      : `${item.provider} usage or rate limit`;

/** The entry a usage-limit item joins: the forge's, its provider's, or none of its own. */
const limitKey = (item: UsageLimitItem): string | undefined =>
  item.source === 'forge'
    ? 'forge'
    : item.provider === undefined
      ? undefined
      : `provider:${item.provider}`;

/** The usage-limit items one entry of the list holds, from the first of them. */
type LimitGroup = [UsageLimitItem, ...UsageLimitItem[]];

/**
 * The list as text blocks, one per entry. The usage-limit items of one provider are one
 * entry, at the place of the first of them, naming each run it holds: one limit is one
 * thing to act on. So are the items waiting on a forge rate limit: the install's forge
 * token is shared, so one exhausted quota holds them all. Every other item is its own
 * entry, and so is a provider-limit item whose wait recorded no provider, since nothing
 * says which limit holds it. The provider is the whole key: the engine cannot tell two
 * credentials of one provider apart, and each run keeps its own retry time.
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
  const lines = [`  ${limitName(group[0])}, holding ${runs}`];
  for (const item of group)
    lines.push(
      ...headLines(item).map(line => `  ${line}`),
      `      ${item.run.node}: tries again by itself at ${item.resetAt}`,
      `      retry sooner: ${command(`resume ${item.run.id}`)}, or stop it: ${command(`abandon ${item.run.id}`)}`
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

/** Who answered, as a trailing clause: a declared name is marked as the claim it is. */
export function answererText(answeredBy: AttentionAnswerer | null): string {
  if (answeredBy === null) return '';
  return 'declared' in answeredBy
    ? ` by ${answeredBy.declared} (self-declared)`
    : ` by user ${answeredBy.userId}`;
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
      return `was answered${line.answeredVia === null ? '' : ` via ${line.answeredVia}`}${answererText(line.answeredBy)}${line.answeredFromRun === null ? '' : ` from run ${line.answeredFromRun.runId} (node ${line.answeredFromRun.nodePath})`}.`;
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
          `Show more with ${command(`get ${line.runId}`)}, continue it with ${command(`resume ${line.runId}`)}, or abandon it with ${command(`abandon ${line.runId}`)}.`,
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

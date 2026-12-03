/**
 * What the item tracker writes. Everything here is pure: the tracker reads the facts and
 * these functions decide the subject and the comment bodies. A body carries only workflow
 * names, run ids, statuses, declared outcomes, the proposed change's URL, the text of a
 * question, an ask or a ruling with the command that answers it and, when enabled, usage
 * figures; never paths, people, prompts, chat messages, logs, results or errors.
 */
import type { ForgeSubjectRef, RepoRef } from '@archon/forge';
import type { TrackedProject } from '@archon/core/config/config-types';
import { getApprovalDecisions, OTHER_ATTENTION_OPTION } from '@archon/workflows/schemas/dag-node';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { ItemRuling } from '@archon/workflows/schemas/item-ruling';
import type { RunAttention } from '@archon/workflows/schemas/run-attention';
import { isTerminalRunStatus } from '@archon/workflows/schemas/run-status';
import { parseRunUsage } from '@archon/workflows/schemas/run-usage';
import {
  displayedRunOutcome,
  isApprovalContext,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';

/** The one status comment's marker; every other comment's marker names the fact it posts. */
export const ITEM_STATUS_MARKER = '<!-- archon-item-status -->';
const marker = (kind: string, id: string): string => `<!-- archon-item-${kind}: ${id} -->`;

/**
 * The tracker subject an item key names under the project's key rules, or undefined when
 * it names none. The rest of the key after the prefix must be a plain issue or pull
 * request number: `issue-0`, `issue-07` and `issue-12a` name nothing.
 */
export function trackerSubject(
  project: Pick<TrackedProject, 'keys'>,
  repo: RepoRef,
  itemKey: string
): ForgeSubjectRef | undefined {
  const rule = project.keys.find(candidate => itemKey.startsWith(candidate.prefix));
  if (!rule) return undefined;
  const rest = itemKey.slice(rule.prefix.length);
  if (!/^[1-9][0-9]*$/.test(rest)) return undefined;
  const number = Number(rest);
  if (!Number.isSafeInteger(number)) return undefined;
  return { kind: rule.kind, ref: { repo, number } };
}

export type StatusRun = Pick<
  WorkflowRun,
  'workflow_name' | 'status' | 'outcome' | 'completed_outcome' | 'metadata'
>;

/**
 * The one status comment of an item: its runs in start order, and where the change is
 * proposed. `unreadableRuns` counts runs on the item that could not be read, so the
 * comment does not claim no stage is in progress while one of them may be.
 */
export function renderItemStatus(
  runs: readonly StatusRun[],
  unreadableRuns: number,
  proposedChange: string | undefined,
  includeUsage: boolean
): string {
  const live = runs.some(run => !isTerminalRunStatus(run.status));
  const header = ['Stage', 'Status', 'Outcome', ...(includeUsage ? ['Cost', 'Tokens'] : [])];
  const rows = runs.map(run => [
    cell(run.workflow_name),
    // Every live status reads the same: the comment is edited only when a stage starts
    // or ends, so a finer status (paused, running) would go stale between edits.
    isTerminalRunStatus(run.status) ? run.status : 'in progress',
    cell(displayedRunOutcome(run) ?? ''),
    ...(includeUsage ? usageCells(run) : []),
  ]);
  return [
    ITEM_STATUS_MARKER,
    live
      ? '**Archon** is working on this item.'
      : unreadableRuns > 0
        ? `**Archon** could not read ${String(unreadableRuns)} of the stages on this item, so it cannot say whether one is in progress.`
        : '**Archon** has no stage in progress on this item.',
    '',
    tableRow(header),
    tableRow(header.map(() => '---')),
    ...rows.map(tableRow),
    ...(proposedChange ? ['', `Proposed change: ${proposedChange}`] : []),
    '',
  ].join('\n');
}

function usageCells(run: StatusRun): [string, string] {
  const usage = parseRunUsage(run.metadata);
  const cost = usage.costUsd === undefined ? '' : `$${usage.costUsd.toFixed(2)}`;
  if (usage.tokensUnknown) return [cost, 'unknown'];
  const tokens = usage.tokens;
  return [cost, tokens ? `${String(tokens.input)} in / ${String(tokens.output)} out` : ''];
}

function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

/** One line, with the table's separator escaped. */
function cell(value: string): string {
  return withoutMentions(value.replace(/\s+/g, ' ').replaceAll('|', '\\|'));
}

/** A marked comment: the marker the upsert finds it by, and its body. */
export interface TrackerComment {
  marker: string;
  body: string;
}

/** The attentions a question comment is posted for: a gate, or an attention wait. */
export type QuestionAttention = Extract<RunAttention, { kind: 'awaiting_response' | 'attention' }>;

export function questionKey(attention: QuestionAttention): string {
  const nodeId =
    attention.kind === 'awaiting_response' ? attention.respondTo.nodeId : attention.nodeId;
  return `question:${nodeId}:${attention.occurrence}`;
}

/** A paused run's question: its message, its options and the command that answers it. */
export function renderQuestion(
  run: Pick<WorkflowRun, 'id' | 'workflow_name' | 'metadata'>,
  attention: QuestionAttention
): TrackerComment {
  const commentMarker = marker('question', `${run.id}:${questionKey(attention)}`);
  const lines = [
    commentMarker,
    `**Archon** is waiting for an answer on the \`${run.workflow_name}\` stage.`,
    '',
    quote(attention.message),
    '',
  ];
  lines.push(
    ...(attention.kind === 'awaiting_response'
      ? gateAnswer(run, run.metadata.approval)
      : waitAnswer(run.id, attention))
  );
  return { marker: commentMarker, body: [...lines, ''].join('\n') };
}

function gateAnswer(run: Pick<WorkflowRun, 'id'>, approval: unknown): string[] {
  const decisions = isApprovalContext(approval) ? getApprovalDecisions(approval) : [];
  return [
    ...(decisions.length > 0
      ? ['Decisions:', ...decisions.map(decision => `- \`${decision.id}\``), '']
      : []),
    `Answer with \`archon workflow respond ${run.id} <decision> [text]\`.`,
  ];
}

function waitAnswer(
  runId: string,
  attention: Extract<QuestionAttention, { kind: 'attention' }>
): string[] {
  const options = attention.options.filter(option => option.id !== OTHER_ATTENTION_OPTION.id);
  const answer = `archon workflow answer ${runId} --occurrence ${attention.occurrence}`;
  const { recommendation } = attention;
  const repeat = attention.form === 'multi_select' ? ', repeating `--choose` for each option' : '';
  return [
    ...(options.length > 0 ? ['Options:', ...options.map(optionLine), ''] : []),
    ...(recommendation
      ? [`Recommended: \`${recommendation.option}\`. ${line(recommendation.why)}`, '']
      : []),
    options.length > 0
      ? `Answer with \`${answer} --choose <option>\`${repeat}.`
      : `Answer with \`${answer} --text "<answer>"\`.`,
    ...(attention.other === true
      ? [`None of these? Answer with \`${answer} --choose other --text "<answer>"\`.`]
      : []),
  ];
}

function optionLine(option: { id: string; label?: string; does?: string }): string {
  const label = option.label ? `: ${line(option.label)}` : '';
  const does = option.does ? `. ${line(option.does)}` : '';
  return `- \`${option.id}\`${label}${does}`;
}

/** An open ask: its question, context and options, and the commands that answer it. */
export function renderAsk(ask: StoredItemAsk): TrackerComment {
  const commentMarker = marker('ask', ask.id);
  const ref = `ask:${ask.id}`;
  const { question, context, options, recommendation, no_recommendation } = ask.ask;
  return {
    marker: commentMarker,
    body: [
      commentMarker,
      `**Archon** has a question on this item, from the \`${ask.workflowName}\` stage.`,
      '',
      `**${line(question)}**`,
      '',
      quote(context),
      '',
      'Options:',
      ...options.map(
        option => `- \`${option.id}\`: ${line(option.does)} Cost: ${line(option.cost)}`
      ),
      '',
      recommendation === null
        ? no_recommendation === undefined
          ? 'No recommendation: choose an option.'
          : `No recommendation: ${line(no_recommendation)}`
        : `Recommended: \`${recommendation.option}\`. ${line(recommendation.why)}`,
      '',
      `Answer with \`archon workflow answer --ref ${ref} --choose <option>\`, or in your own words with \`--choose other --text "<answer>"\`. Withdraw it with \`archon workflow answer --withdraw ${ref}\`.`,
      '',
    ].join('\n'),
  };
}

/** A recorded ruling: its text and when it was recorded. Never who recorded it. */
export function renderRuling(ruling: ItemRuling): TrackerComment {
  const commentMarker = marker('ruling', ruling.id);
  return {
    marker: commentMarker,
    body: [
      commentMarker,
      `**Archon** recorded a ruling on this item (${ruling.at}):`,
      '',
      quote(ruling.text),
      '',
    ].join('\n'),
  };
}

/** The work on the item is over: how the last stage ended, and where the change is proposed. */
export function renderResult(
  run: Pick<WorkflowRun, 'id'> & StatusRun,
  proposedChange: string | undefined,
  includeUsage: boolean
): TrackerComment {
  const commentMarker = marker('result', run.id);
  const outcome = displayedRunOutcome(run);
  const [cost, tokens] = includeUsage ? usageCells(run) : ['', ''];
  const usage = [cost && `cost ${cost}`, tokens && `tokens ${tokens}`].filter(Boolean).join(', ');
  return {
    marker: commentMarker,
    body: [
      commentMarker,
      `**Archon** finished its work on this item: the \`${run.workflow_name}\` stage ${run.status}${outcome ? ` with outcome \`${line(outcome)}\`` : ''}.`,
      ...(proposedChange ? ['', `Proposed change: ${proposedChange}`] : []),
      ...(usage ? ['', `Usage: ${usage}.`] : []),
      '',
    ].join('\n'),
  };
}

/** Free text as a Markdown quote, so its own lines cannot become structure. */
function quote(text: string): string {
  // A code span cannot cross a blank line, so paragraphs are escaped apart.
  return text
    .split(/(\n[ \t]*\n)/)
    .map((part, index) => (index % 2 === 1 ? part : withoutMentions(part)))
    .join('')
    .split(/\r?\n/)
    .map(textLine => `> ${textLine}`)
    .join('\n');
}

function line(text: string): string {
  return withoutMentions(text.replace(/\s+/g, ' ').trim());
}

/**
 * A forge-neutral separator after every `@` outside a code span, so free text that names an
 * account or a package reads as written without becoming a notification. A code span is left
 * alone: a forge does not resolve mentions there, and a copied command must stay runnable.
 */
function withoutMentions(text: string): string {
  const escaped = (span: string): string => span.replaceAll('@', '@\u200b');
  let out = '';
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    // An autolink or HTML tag is not prose: a backtick inside it opens no code span.
    if (character === '<' && !isEscaped(text, index)) {
      const end = text.indexOf('>', index + 1);
      if (end !== -1 && isAutolinkOrTag(text.slice(index + 1, end))) {
        out += text.slice(index, end + 1);
        index = end + 1;
        continue;
      }
    }
    if (character !== '`') {
      out += escaped(character ?? '');
      index += 1;
      continue;
    }
    const length = backtickRun(text, index);
    if (isEscaped(text, index)) {
      out += text.slice(index, index + length);
      index += length;
      continue;
    }
    const close = closingRun(text, index + length, length);
    if (close === -1) {
      out += text.slice(index, index + length);
      index += length;
      continue;
    }
    out += text.slice(index, close + length);
    index = close + length;
  }
  return out;
}

/** The length of the run of backticks starting at `index`. */
function backtickRun(text: string, index: number): number {
  let end = index;
  while (text[end] === '`') end += 1;
  return end - index;
}

/** Whether a backslash escapes the character at `index`: an odd run before it. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let before = index - 1; text[before] === '\\'; before -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/** Whether the text inside `<...>` is a GFM autolink or an HTML open/close tag. */
function isAutolinkOrTag(inner: string): boolean {
  return (
    /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(inner) ||
    /^[^\s<>@]+@[^\s<>@]+$/.test(inner) ||
    /^\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>`]+))?)*\s*\/?$/.test(
      inner
    )
  );
}

/** The opening backtick of a run of exactly `length`, or -1 when no run closes the span. */
function closingRun(text: string, from: number, length: number): number {
  let index = from;
  while (index < text.length) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    const run = backtickRun(text, index);
    if (run === length) return index;
    index += run;
  }
  return -1;
}

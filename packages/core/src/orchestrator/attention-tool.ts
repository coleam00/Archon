import { defineNativeToolInputSchema, type NativeTool } from '@archon/providers/types';
import { createLogger } from '@archon/paths';
import { listAttentionQueue, type AttentionQueueItem } from '@archon/workflows/attention-queue';
import { selectAttentionQueue, type AttentionQueueScope } from '@archon/workflows/attention-query';
import { type ProjectRef } from '@archon/workflows/project-ref';
import {
  attentionItemWithoutRunLines,
  endItemCommand,
  runFailedLines,
  stalledLines,
} from '@archon/workflows/attention-text';
import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import {
  visibleAttentionItem,
  NOTHING_STARTED,
  type AttentionItemDeps,
  type TakesNoAnswerItem,
} from '../operations/attention-items';
import type {
  AnswerAttentionItemInput,
  AnswerAttentionItemResult,
  AttentionStart,
} from '../operations/attention-operations';
import {
  parseOperationInput,
  type InputInvalidRefusal,
  type RefusalOf,
} from '../operations/operation';
import { operatorOperations } from '../operations/operator-operations';
import type { RunActor } from '../operations/run-authorization';
import {
  workflowOperationErrorMessage,
  type WorkflowOperations,
} from '../operations/workflow-operations';
import { spellRunCommand, CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';

const log = createLogger('orchestrator.attention_tool');

type AnswerRefusal = RefusalOf<typeof operatorOperations.answer>;
type LabelRefusal = RefusalOf<typeof operatorOperations.label>;

/** The surface an answer or a label write from this tool is recorded under. */
const SURFACE = 'attention_tool';

export interface AttentionToolContext {
  actor: RunActor;
  operations: Pick<
    WorkflowOperations,
    'answerWorkflow' | 'respondToWorkflow' | 'assertRunActionAllowed'
  >;
  /** The queue the CLI's `workflow attention` and the API's attention routes read. */
  queue: AttentionItemDeps['queue'];
  /** Resolve a project the agent named: a codebase id, a codebase name or a project key. */
  resolveProject: (spec: string) => Promise<ProjectRef>;
  /** The chat's project, which a list covers by default; null lists the whole install. */
  codebaseId: string | null;
}

const ACTIONS = ['list', 'answer', 'label'] as const;

const INPUT_SCHEMA = defineNativeToolInputSchema({
  properties: {
    action: {
      kind: 'enum',
      values: [...ACTIONS],
      description:
        'list: the open attention items. answer: answer one item, named by the ref list reports for it. label: set or remove labels on one attention wait, named the same way, without answering it.',
    },
    project: {
      kind: 'string',
      description:
        "For action=list: a project name, id or key, or 'all' for every project. Omit for this chat's project, or every project when the chat has none.",
    },
    item: {
      kind: 'string',
      description:
        "For action=answer or label: the item's ref, copied exactly as list reports it. The answer or label write is refused when the item has since changed.",
    },
    choose: {
      kind: 'string',
      description:
        'For action=answer: a JSON array of the option ids to choose, e.g. ["approve"]. One id, except at a multi_select item. Omit for a message item, which takes only text.',
    },
    recommended: {
      kind: 'boolean',
      description:
        "For action=answer: true accepts the item's recommendation instead of naming an option. Refused when the item has none.",
    },
    text: {
      kind: 'string',
      description:
        "For action=answer: free text recorded with the answer, in the user's own words. Required for a message item and for the option `other`.",
    },
    set: {
      kind: 'string',
      description:
        'For action=label: a JSON object of labels to set, each replacing the value its key had, e.g. {"class":"ci"}.',
    },
    unset: {
      kind: 'string',
      description: 'For action=label: a JSON array of label keys to remove, e.g. ["urgency"].',
    },
  },
  required: ['action'],
});

/**
 * The `attention` native tool: the chat agent's view of the attention queue. It lists
 * what needs someone across projects, answers one item and labels one attention wait,
 * through the queue reader and the operator operations every other surface uses.
 *
 * An item is addressed by its `ref`, which this tool hands out and takes back without
 * reading: the answer and label operations (`operatorOperations.answer`, `.label`) read it. A list hands every item to
 * the agent as the queue describes it, so a field the queue adds reaches the agent without
 * a change here.
 *
 * A list reaches across projects, so it shows only the items the chat's actor may answer:
 * the rule an answer is held to. Whoever cannot answer an item does not read its prompt
 * or its paths through this tool.
 *
 * An answer is recorded and nothing more: an answered pause is a due continuation that a
 * continuation host continues, so one turn can answer any number of items.
 *
 * There is no confirm step. A two-call preview was tried and the model passed the confirm
 * on its first call every time, so it protected nothing while the description promised it
 * did. What holds is the permission check, the record of who answered through what, and a
 * result that repeats what was answered. The description's "one instruction answers one
 * item" is guidance to the model, not a guard.
 */
export function buildAttentionTool(ctx: AttentionToolContext): NativeTool {
  return {
    name: 'attention',
    description:
      "The attention queue: runs paused for a person or stalled, across projects. action=list shows each item with what it asks, its options, recommendation and labels; action=answer answers one: the answer is recorded at once and cannot be taken back, so answer only the item the user means. One instruction from the user answers one item, unless they name several. action=label sets or removes labels on a paused run's attention wait without answering it; its reply ends with the outcome as JSON.",
    inputSchema: INPUT_SCHEMA,
    handler: async (input): Promise<string> => {
      const action = typeof input.action === 'string' ? input.action : '';
      try {
        switch (action) {
          case 'list':
            // Untrimmed: the selector reaches the shared project resolver exactly as typed.
            return await listItems(ctx, typeof input.project === 'string' ? input.project : '');
          case 'answer':
            return await answerItem(ctx, input);
          case 'label':
            return await labelItem(ctx, input);
          default:
            return `attention: unknown action '${action}'. Use list, answer or label.`;
        }
      } catch (e: unknown) {
        log.error({ err: e, action, item: text(input.item) }, 'attention_tool.failed');
        return `attention error: ${workflowOperationErrorMessage(e)}`;
      }
    },
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function scopeFor(ctx: AttentionToolContext, project: string): Promise<AttentionQueueScope> {
  const spec = project !== '' ? project : (ctx.codebaseId ?? 'all');
  return spec === 'all'
    ? { kind: 'all' }
    : { kind: 'project', project: await ctx.resolveProject(spec) };
}

async function listItems(ctx: AttentionToolContext, project: string): Promise<string> {
  const scope = await scopeFor(ctx, project);
  const { values, degraded } = splitAttentionRead(await listAttentionQueue(ctx.queue));
  const open = selectAttentionQueue(values, { scope, labels: {}, order: { by: 'age' } });
  const items: AttentionQueueItem[] = [];
  const withheld = { nothing_holds: 0, not_permitted: 0 };
  for (const item of open) {
    // The one exception to "everyone reads every item": the agent is offered only what its
    // user may act on, and the rest is counted below.
    const visible = await visibleAttentionItem(ctx, item, ctx.actor);
    if (visible.kind === 'shown') items.push(visible.item);
    else withheld[visible.why] += 1;
  }
  const where = scope.kind === 'all' ? 'every project' : `project ${scope.project.name}`;
  log.info({ scope: scope.kind, count: items.length }, 'attention_tool.list_completed');
  const lines = [
    items.length === 0
      ? `No open attention items in ${where}.`
      : `${String(items.length)} open attention item(s) in ${where}, oldest first:`,
  ];
  if (items.length > 0) lines.push(JSON.stringify(items, null, 1), howToAnswer(items));
  if (withheld.not_permitted > 0)
    lines.push(
      `${String(withheld.not_permitted)} more item(s) in ${where} are not listed: their run is one only the user who started it, or an admin, may act on.`
    );
  if (withheld.nothing_holds > 0)
    lines.push(
      `${String(withheld.nothing_holds)} more item(s) in ${where} are not listed: no run holds them (a start that never became a run, the install's unread trigger files, or an ask whose run was deleted), so nobody answers them here. \`archon workflow attention\` shows them.`
    );
  // A row that cannot be read has no readable owner, so it is counted and never identified.
  if (degraded.length > 0)
    lines.push(
      `${String(degraded.length)} more paused run(s) in the install could not be read. \`archon workflow attention\` names them.`
    );
  return lines.join('\n');
}

/** How to act on each kind of item, so an agent reads only the lines for kinds it was shown. */
const HOW_TO_ANSWER: Record<AttentionQueueItem['kind'], string> = {
  attention:
    'kind attention: choose=<JSON array of option ids> (one id, several only for form multi_select), or recommended=true; form message takes text only.',
  awaiting_response:
    'kind awaiting_response: choose=<JSON array with one decision id>, e.g. ["approve"] or ["reject"].',
  usage_limit: 'kind usage_limit continues by itself at resetAt. It takes no answer.',
  unreadable:
    'kind unreadable needs someone to look at the run, then resume or abandon it. It takes no answer.',
  stalled:
    'kind stalled is a running run whose open calls (calls) made no progress since quietSince. It takes no answer: tell the user what is open; they stop that one process, end the turn with archon workflow end-turn <run.id>, which discards its unfinished work, or keep waiting.',
  owner_lost:
    'kind owner_lost is a run whose process is gone and that still holds its item and resource slot. It takes no answer: tell the user to resume or abandon it (archon workflow resume --run <run.id>, or archon workflow abandon --run <run.id>), or, for an admitted start no process runs (start set), to run archon trigger execute <start.requestId> --host <start.hostId> once. Archon never ends it by itself.',
  overdue_wait:
    'kind overdue_wait is an item whose waits (waits) a completed run left are past their deadline. It takes no answer: the awaited event still meets it, a new run of waitingIn.workflow on the item replaces it, or archon workflow withdraw --ref <ref> closes it.',
  stopped:
    'kind stopped is an item whose last step (stoppedIn) left nothing to move it: an outcome no step followed, with no ask (summary says why), or a start its end or settled asks caused that was refused (limit, refused). It takes no answer: a new step on the item moves it on; a run of a workflow that observes the item (observes: true) does not. One whose failed.outcomeUnknown is set (any failed run, on an item or not, whose named nodes may or may not have done their write) is different: check what they did, then resume or abandon that run; a new run or ending the item does not clear it.',
  run_failed:
    "kind run_failed is a failed top-level run (failedIn, failed.error) that no stop shows: it only observes its item (item set), it ran on no item, or it failed at launch, before its first node, whatever the state of its item. It takes no answer: tell the user what failed and only the ways to clear it that the entry allows. A later run of that workflow clears it (on the same item, or for a run on no item in the same project): with restart record, archon workflow run --supersedes <failedIn.runId>; with restart binding (a run on a pull request's head, which that command refuses), a new event its binding matches. Resuming it (archon workflow resume --run <failedIn.runId>) clears it only when resumable is true; abandoning it (archon workflow abandon --run <failedIn.runId>) always does.",
  refused_start:
    'kind refused_start is a start that was refused (start.reason, start.reasonText) and that no step on its item has answered since. It takes no answer: tell the user what to fix; a step on the item, or the binding starting again, closes it; archon trigger inspect <start.receiptId> shows the refusal.',
  preparation_lost:
    'kind preparation_lost is a binding start whose preparing process is gone. It takes no answer: tell the user to return it to pending with archon trigger recover-preparation <start.receiptId> <start.bindingId> --owner <start.ownerId> --yes, then drain its host.',
  unreadable_start:
    'kind unreadable_start is a queued start whose launch does not read, holding the starts behind it. It takes no answer: tell the user to withdraw it with archon trigger withdraw <start.requestId>.',
  usage_limited_start:
    "kind usage_limited_start is a queued start a provider's usage limit holds until resetAt. It takes no answer: the first drain after the reset decides it again.",
  no_waker:
    'kind no_waker lists due continuations (paused runs ready to continue) that nothing on this install resumes. It takes no answer: tell the user to start a waker with one of wakeWith; it closes once one passes.',
  unread_trigger_files:
    'kind unread_trigger_files lists trigger files that do not read (files), each with why and its fix. It takes no answer: tell the user each fix; it closes once each file reads or is removed.',
};

/** The answer instructions for the kinds in `items`, in the order the table gives them. */
function howToAnswer(items: readonly AttentionQueueItem[]): string {
  const kinds = new Set(items.map(item => item.kind));
  return [
    'Answer an item with action=answer, item=<its ref>:',
    ...(Object.keys(HOW_TO_ANSWER) as AttentionQueueItem['kind'][])
      .filter(kind => kinds.has(kind))
      .map(kind => `- ${HOW_TO_ANSWER[kind]}`),
  ].join('\n');
}

/**
 * The answer operation's raw input from the tool's arguments. The tool's flat schema carries
 * `choose` as a JSON string, so this decodes it; the operation's input schema judges the rest.
 */
function answerInput(input: Record<string, unknown>): Record<string, unknown> | string {
  let choose: unknown;
  if (typeof input.choose === 'string' && input.choose !== '') {
    try {
      choose = JSON.parse(input.choose);
    } catch {
      return 'attention: choose must be a JSON array of option ids, e.g. ["approve"].';
    }
  }
  return {
    ref: input.item,
    ...(choose === undefined ? {} : { choose }),
    ...(input.recommended === true ? { recommended: true } : {}),
    ...(input.text === undefined ? {} : { text: input.text }),
  };
}

function describe(answer: AnswerAttentionItemInput): string {
  const said = answer.text;
  if (answer.recommended === true) return withText('the recommended option', said);
  const choose = answer.choose ?? [];
  return choose.length === 0
    ? `the text "${said ?? ''}"`
    : withText(choose.map(option => `'${option}'`).join(', '), said);
}

/** `chosen`, followed by the text that goes with it when there is any. */
function withText(chosen: string, said: string | undefined): string {
  return said === undefined ? chosen : `${chosen} and the text "${said}"`;
}

/** A failed run's stop: its error and what moves it on, resume or abandon for an unknown outcome. */
function failedStopText(
  ref: string,
  item: Extract<AttentionQueueItem, { kind: 'stopped' }>,
  failed: NonNullable<Extract<AttentionQueueItem, { kind: 'stopped' }>['failed']>
): string {
  const { runId, workflow } = item.stoppedIn;
  const unknown = failed.outcomeUnknown;
  const next =
    unknown === undefined
      ? `start it again with archon workflow run --supersedes ${runId}, which closes this`
      : `${unknown.length === 0 ? 'its outcome is' : `the outcome of ${unknown.join(', ')} is`} unknown, so check what it did, then resume it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)} or abandon it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;
  return `attention: item '${ref}' stopped: run ${runId} (${workflow}) failed${failed.error === null ? '' : `: ${failed.error}`}. It takes no answer: ${next}.`;
}

/** What the tool says of a stopped item: how its run ended, what was refused, what moves it. */
function stoppedText(ref: string, item: Extract<AttentionQueueItem, { kind: 'stopped' }>): string {
  const { runId, workflow, outcome } = item.stoppedIn;
  if (item.failed !== undefined) return failedStopText(ref, item, item.failed);
  const count = item.refused?.length ?? 0;
  // A refusal says only what was refused: other starts the run's end caused may have started.
  const after =
    count === 0
      ? 'and no step followed it'
      : `and ${count === 1 ? 'a start it caused was' : `${String(count)} starts it caused were`} refused`;
  const how =
    item.cancelled === true
      ? 'was cancelled'
      : `ended${outcome === null ? '' : ` as '${outcome}'`}`;
  const end =
    item.item === undefined
      ? ''
      : `, or, when nothing more will happen on it, end it with ${endItemCommand({ ...item, item: item.item })}`;
  return `attention: item '${ref}' stopped: run ${runId} (${workflow}) ${how}, ${after}.${item.summary === null ? '' : ` Summary: ${item.summary}`} It takes no answer: start a new step on the item to move it on (a workflow that observes the item does not)${end}.`;
}

/** Why the item `ref` names was not answered, in words the agent can act on. */
function notAnswered(ref: string, refusal: AnswerRefusal): string {
  switch (refusal.code) {
    case 'unknown_ref':
      return `attention: nothing matches item '${ref}'. Call action=list and copy an item's ref.`;
    case 'item_closed':
      return `attention: item '${ref}' is no longer open.`;
    case 'item_moved':
      return `attention: item '${ref}' is over; its run now asks something else, as item '${refusal.movedTo}'. Call action=list and answer what it asks now.`;
    case 'takes_no_answer':
      return takesNoAnswer(ref, refusal.item);
    case 'already_answered':
      return `attention: item '${ref}' was already answered differently; that answer stands.`;
    case 'not_permitted':
    case 'run_deleted':
    case 'answer_invalid':
    case 'input_invalid':
      return `attention: ${refusal.message}`;
  }
}

/** What moves an item that takes no answer. */
function takesNoAnswer(ref: string, item: TakesNoAnswerItem): string {
  switch (item.kind) {
    case 'usage_limit':
      return `attention: item '${ref}' waits for a usage limit and continues by itself at ${item.resetAt}. It takes no answer.`;
    case 'stalled':
      return `attention: item '${ref}' is a stalled run and takes no answer. ${stalledLines(item).join('. ')}.`;
    case 'unreadable':
      return `attention: item '${ref}' cannot be read (${item.reason}: ${item.detail}). Someone has to look at its run; it takes no answer.`;
    case 'owner_lost':
      return item.start === undefined
        ? `attention: run ${item.run.id} lost its owner and still holds what it took (its item, its resource slot). It takes no answer: ${item.observedStatus === 'pending' ? 'abandon' : 'resume or abandon'} the run.`
        : `attention: run ${item.run.id} was admitted but no process runs it, and it still holds what it took. It takes no answer: start it once with archon trigger execute ${item.start.requestId} --host ${item.start.hostId}, or abandon the run.`;
    case 'overdue_wait':
      return `attention: item '${ref}' waits for ${item.waits.map(wait => `'${wait.event}' about ${waitAboutText(wait.about)}`).join(' or ')}, due ${item.deadline}. It takes no answer: the event meets it, a new run of ${item.waitingIn.workflow} on the item replaces it, or \`archon workflow withdraw --ref ${ref}\` closes it.`;
    case 'stopped':
      return stoppedText(ref, item);
    case 'run_failed':
      return `attention: item '${ref}' is a failed run and takes no answer. ${runFailedLines(item).join('. ')}.`;
    case 'refused_start':
    case 'preparation_lost':
    case 'unreadable_start':
    case 'usage_limited_start':
      // A start that never became a run: its own lines say what moves it.
      return `attention: item '${ref}' is a start no run holds and takes no answer. ${attentionItemWithoutRunLines(item).join('. ')}.`;
    case 'no_waker':
      return `attention: item '${ref}' is ${String(item.continuations.length)} due continuation(s) (${item.continuations.map(due => `run ${due.runId}`).join(', ')}) that no waker on this install resumes. It takes no answer: start a waker with ${item.wakeWith.join(' or ')}.`;
    case 'unread_trigger_files':
      return `attention: item '${ref}' is ${String(item.files.length)} trigger file(s) that do not read (${item.files.map(file => `${file.file}: ${file.fix}`).join('; ')}). It takes no answer: fix or remove each file.`;
  }
  return item satisfies never;
}

/** What the tool says of an answered ask: what it asked, and whether its set settled. */
function askAnswered(
  answer: AnswerAttentionItemInput,
  result: Extract<AnswerAttentionItemResult, { answered: 'ask' }>
): string {
  const { ref, item } = result;
  log.info({ ref, settled: result.settled }, 'attention_tool.ask_answered');
  const left =
    item.askedIn === undefined
      ? ''
      : `, which run ${item.askedIn.runId} (${item.askedIn.workflow}) left,`;
  const settled =
    result.settled === true
      ? `That was the last open ask of its set; the set is settled.${result.nothingStarted === true ? ` ${NOTHING_STARTED}` : ''}`
      : 'Other asks of its set are still open.';
  // Nothing continues from an ask: its run completed. Settling the set is recorded.
  return `Answered ${ref}${left} with ${describe(answer)}. It asked:\n> ${item.message.replace(/\n/g, '\n> ')}\n${settled}${startsText(result.starts)}`;
}

/**
 * What the agent should know of each start a settlement wrote that is not prepared yet: one
 * waiting for a host's drain, one refused, or one whose state could not be read.
 */
function startsText(starts: readonly AttentionStart[]): string {
  const lines = starts.flatMap(start => {
    if (start.unread !== undefined)
      return [
        `A bound stage start was recorded (receipt ${start.receiptId}), but where it stands could not be read: ${start.unread}.`,
      ];
    if (start.outcome !== 'matched')
      return [
        `A bound stage was not started (receipt ${start.receiptId}): ${start.reason ?? start.outcome}.`,
      ];
    return start.bindings.flatMap(binding => {
      const stage = binding.workflow ?? binding.bindingId;
      if (binding.status === 'complete') return [];
      if (binding.status === 'pending' || binding.status === 'preparing')
        return [
          `The bound stage ${stage} waits for host ${binding.hostId ?? '(none named)'} to prepare it (receipt ${start.receiptId}).`,
        ];
      return [
        `The bound stage ${stage} was not started (receipt ${start.receiptId}): ${binding.error ?? binding.status}.`,
      ];
    });
  });
  return lines.length === 0 ? '' : `\n${lines.join('\n')}`;
}

/** Answer the item the agent named, through the answer operation, and say what follows. */
async function answerItem(
  ctx: AttentionToolContext,
  input: Record<string, unknown>
): Promise<string> {
  const raw = answerInput(input);
  if (typeof raw === 'string') return raw;
  const ref = typeof raw.ref === 'string' ? raw.ref : '';
  const parsed = parseOperationInput(operatorOperations.answer, raw);
  if (!parsed.ok) return notAnswered(ref, parsed.refusal);
  const answer = parsed.input;
  const outcome = await operatorOperations.answer.run(ctx, answer, ctx.actor, SURFACE);
  if (!outcome.ok) return notAnswered(answer.ref, outcome.refusal);
  const { result } = outcome;
  if (result.answered === 'ask') {
    if (result.unchanged)
      return `attention: item '${answer.ref}' already has this answer; nothing changed.`;
    return askAnswered(answer, result);
  }
  const { item } = result;
  const subject =
    item.run === undefined ? `run ${result.runId}` : `run ${result.runId} (${item.run.workflow})`;
  if (result.cancelled)
    return `Answered ${subject} with ${describe(answer)}. The gate has no rework path, so the run is cancelled and nothing further runs.`;
  log.info({ runId: result.runId, kind: item.kind }, 'attention_tool.answered');
  const continues =
    result.resumeCommand === undefined
      ? `The run continues on its own while an Archon server is running; \`archon workflow resume --run ${result.runId}\` continues it otherwise.`
      : `It does not continue from here: run \`${result.resumeCommand}\` from the CLI in its project.`;
  // The result repeats what was asked, so the user sees at once what the answer went to.
  return `Answered ${subject} with ${describe(answer)}. It asked:\n> ${item.message.replace(/\n/g, '\n> ')}\n${continues}`;
}

/**
 * The label operation's raw input from the tool's arguments: every argument but `action`,
 * with `item` as `ref`, so the operation's strict input schema judges them all as it does on
 * every other surface. The flat tool schema carries `set` and `unset` as JSON strings; one
 * that is given and does not decode refuses the whole write.
 */
function labelInput(
  input: Record<string, unknown>
): { ok: true; raw: Record<string, unknown> } | { ok: false; refusal: InputInvalidRefusal } {
  const { action: _action, item, ...rest } = input;
  const raw: Record<string, unknown> = { ...rest, ref: item };
  for (const [key, shape] of [
    ['set', 'a JSON object of labels, e.g. {"class":"ci"}'],
    ['unset', 'a JSON array of label keys, e.g. ["urgency"]'],
  ] as const) {
    const value = input[key];
    if (typeof value !== 'string') continue;
    try {
      raw[key] = JSON.parse(value);
    } catch {
      return { ok: false, refusal: { code: 'input_invalid', message: `${key} must be ${shape}` } };
    }
  }
  return { ok: true, raw };
}

/** What the agent can do about a refused label write, beside the refusal itself. */
function notLabeled(ref: string, refusal: LabelRefusal): string {
  switch (refusal.code) {
    case 'unknown_ref':
      return `attention: nothing matches item '${ref}'. Call action=list and copy an item's ref.`;
    case 'item_moved':
      return `attention: item '${ref}' is over; its run now asks something else, as item '${refusal.movedTo}'. Call action=list and label what it asks now.`;
    case 'takes_no_answer':
      return takesNoAnswer(ref, refusal.item);
    case 'item_closed':
    case 'not_labelable':
    case 'not_permitted':
    case 'run_deleted':
    case 'input_invalid':
      return `attention: ${refusal.message}`;
  }
}

/**
 * Label the item the agent named, through the label operation. The reply's last line is the
 * outcome as JSON, the envelope `archon workflow label --json` prints: the labels exactly as
 * stored, or the refusal with its code, so nothing an agent acts on is read from prose.
 */
async function labelItem(
  ctx: AttentionToolContext,
  input: Record<string, unknown>
): Promise<string> {
  const ref = typeof input.item === 'string' ? input.item : '';
  const decoded = labelInput(input);
  const parsed = decoded.ok ? parseOperationInput(operatorOperations.label, decoded.raw) : decoded;
  const outcome = parsed.ok
    ? await operatorOperations.label.run(ctx, parsed.input, ctx.actor, SURFACE)
    : parsed;
  if (!outcome.ok)
    return `${notLabeled(ref, outcome.refusal)}\n${JSON.stringify({ ok: false, refusal: outcome.refusal })}`;
  const { result } = outcome;
  log.info({ runId: result.runId, revision: result.revision }, 'attention_tool.labeled');
  return `Labeled item '${result.ref}' (run ${result.runId}) at revision ${String(result.revision)}.\n${JSON.stringify({ ok: true, ...result })}`;
}

/**
 * What a run's attention says, and what an attention queue item no run holds, or a stall,
 * says, for every surface that shows it.
 *
 * `runAttentionLines` is what a run needs and how to answer it, with commands spelled for the
 * surface passed in: the CLI's `workflow status`, `workflow get` and paused print render it. The queue-item
 * helpers are spelled for the CLI: the CLI prints them under the item's heading, and the server
 * serves them so the Web UI shows the same text and the same next step.
 */
import { oneLine } from './one-line';
import { containerLeakedLines } from './container-leaked-item';
import { formatAge } from '@archon/paths/duration';
import { PROVIDER_INSTALL_COMMAND } from '@archon/provider-contract';
import type { AttentionQueueItem, RunAttentionQueueItem } from './attention-queue';
import type { RefusedStartQueueItem } from './attention-queue';
import { usageLimitName } from './attention-queue-item';
import { endItemCommand } from './item-end-command';
import { limitCredentialLines } from './credential-switch';
import type { LimitFailure } from './node-record-reader';
import { stoppedItemRef } from './attention-item-refs';
import {
  CLI_WORKFLOW_SURFACE,
  spellRunCommand,
  spellWorkflowCommand,
  type WorkflowCommandSurface,
} from './deps';
import { pauseAnswerLines } from './pause-answer';
import { waitAboutText } from './schemas/item-wait';
import { PACK_SETTING_ORIGIN_TEXT } from './pack-settings';
import {
  checkoutRelease,
  type BindingRefusal,
  type BindingRefusalReason,
  refusalRecordsStart,
  refusalRouteLine,
  refusalStartsAgainText,
} from './schemas/binding-refusal';
import { describeOperatorPause, operatorPause } from './schemas/operator-pause';
import { runStopRequest } from './schemas/run-stop-request';
import type { FileSettingRefusal } from './schemas/pack-settings';
import {
  isRemovedPauseReason,
  runAttention,
  type RunAttention,
  type RunAttentionInput,
  type RunAttentionUnreadableReason,
} from './schemas/run-attention';
import { RESTART_BINDING_ID } from './schemas/resource-start';
import type { CheckoutHeld } from './schemas/checkout-held';
import type { StoppedLimit, StoredStoppedRefusal, TriggerFileReport } from './schemas/run-metadata';
import { describeAttentionRecommendation } from './schemas/workflow-run';
import { shellWord } from '@archon/paths/shell-word';
import {
  recoverPreparationCommand,
  retryCommand,
  retryLine,
  withdrawCommand,
} from './trigger-commands';

const command = (text: string): string => spellWorkflowCommand(CLI_WORKFLOW_SURFACE, text);

/**
 * What a run blocked on its sub-runs says, wherever it shows: the run views, the orchestrator
 * prompt and the refusal of an answer to the parent. The parent takes no answer and continues
 * by itself. Its row does not say whether a sub-run waits on an answer or is still running,
 * so the text points at attention, which says what a sub-run asks and how to answer it
 * (`pause-answer.ts`), or that one lost its process and how to resume it. It stays one size
 * however wide a fan-out is: it names a lone sub-run and counts several. For several it points
 * at the attention list, where each sub-run is its own item, and not at `attention` on the
 * parent: that read walks the whole tree, which a 500-item fan-out exceeds. The list is scoped to
 * the project it is run from, and this text is read from anywhere (`get` takes a full run id
 * from any directory), so it names `--project` too: sub-runs are in their parent's project.
 * Not `--all`, which a chat with a project selected refuses, while it accepts `--project`
 * naming that project. It names no stored field: a parent an older
 * build paused keeps its children elsewhere. Spelled for the CLI
 * on every surface: `attention` is a CLI verb (and an HTTP route), with no chat command.
 */
export function childBlockLines(block: {
  nodeId: string;
  childRunIds: readonly string[];
}): string[] {
  const [only, ...rest] = block.childRunIds;
  return only !== undefined && rest.length === 0
    ? [
        `Waiting on sub-run ${only} at '${block.nodeId}'; this run continues by itself when it finishes.`,
        `What it needs, and how to answer it: \`${command(`attention ${only}`)}\``,
      ]
    : [
        `Waiting on ${String(block.childRunIds.length)} sub-runs at '${block.nodeId}'; this run continues by itself when they finish.`,
        `Each that needs someone, or whose process stopped, is its own attention item, listed as a sub-run of this run: ` +
          `\`${command('attention')}\` in its project, or \`${command('attention --project <project>')}\` from anywhere`,
      ];
}

type Ask = Extract<AttentionQueueItem, { kind: 'ask' }>;
/** The queue item of one kind. */
type ItemOf<Kind extends AttentionQueueItem['kind']> = Extract<AttentionQueueItem, { kind: Kind }>;

/** What an ask recommends and offers. */
function offerLines(ask: Ask): string[] {
  const lines: string[] = [];
  if (ask.recommendation !== undefined)
    lines.push(`recommended: ${oneLine(describeAttentionRecommendation(ask.recommendation))}`);
  for (const option of ask.options) {
    const label = option.label === undefined ? '' : ` (${option.label})`;
    const does = option.does === undefined ? '' : `: ${oneLine(option.does)}`;
    const cost = option.cost === undefined ? '' : ` (cost: ${oneLine(option.cost)})`;
    lines.push(`option ${option.id}${label}${does}${cost}`);
  }
  return lines;
}

/**
 * An item no run holds, such as an ask a completed run left: answered by its ref. Its
 * question and context are printed whole in every form: no other command reads an ask a
 * finished run left, so a cut here would be an answer given without knowing what was cut.
 */
function refItemLines(item: Ask): string[] {
  const lines = [item.message.trim()];
  if (item.askedIn !== undefined)
    lines.push(`left by run ${item.askedIn.runId} (${item.askedIn.workflow}), which completed`);
  if (item.context !== undefined) {
    const [head = '', ...rest] = item.context.trim().split('\n');
    lines.push(`context: ${head}`, ...rest.map(line => `  ${line}`));
  }
  // An ask that has no recommendation says so, and why when its stage said, so a reader
  // does not look for one.
  if (item.askedIn !== undefined && item.recommendation === undefined)
    lines.push(
      item.noRecommendation === undefined
        ? 'recommended: none (choose an option)'
        : `no recommendation: ${oneLine(item.noRecommendation)}`
    );
  lines.push(...offerLines(item));
  for (const artifact of item.artifacts ?? [])
    lines.push(`artifact: ${artifact.path} (run ${artifact.run_id})`);
  if (item.recommendation !== undefined)
    lines.push(
      `accept the recommendation: ${command(`answer --ref ${item.ref} --recommended [--text <why>]`)}`
    );
  lines.push(
    `answer: ${command(`answer --ref ${item.ref} --choose <option> [--text <text>]`)}` +
      (item.other === true ? " ('other' needs text)" : '')
  );
  if (item.askedIn !== undefined) lines.push(`withdraw: ${command(`withdraw --ref ${item.ref}`)}`);
  return lines;
}

/** What an overdue wait says: what the item waits for, since when, and how it closes. */
function overdueWaitLines(item: Extract<AttentionQueueItem, { kind: 'overdue_wait' }>): string[] {
  return [
    `waits for ${item.waits.map(wait => `'${wait.event}' about ${waitAboutText(wait.about)}`).join(' or ')}, due ${item.deadline}`,
    `left by run ${item.waitingIn.runId} (${item.waitingIn.workflow}), which completed; nothing is held while it waits`,
    `the event still meets it when it arrives; run ${item.waitingIn.workflow} on the item again to replace it, or withdraw it: ${command(`withdraw --ref ${item.ref}`)}`,
  ];
}

/** Why a start was refused, by the code its refusal recorded. */
const REFUSAL_REASONS: Record<BindingRefusalReason, string> = {
  checkout_refused: 'the checkout could not be handed on',
  inputs_unmapped: 'an input the binding maps named nothing',
  link_refused: 'the items it links to could not be read or hold no such link',
  no_default_provider: 'no default AI provider is set',
  no_provider_installed: 'no AI provider is installed',
  file_setting_missing: 'a pack file setting it reads names no file',
  workflow_unknown: 'its workflow is not in the project or does not load',
  inputs_missing: 'a required input has no value',
  item_missing: 'it was started without an item',
  container_unavailable: 'it runs in a container, which this host cannot run',
  run_as_user_failed: "the binding's run-as user could not be found or read",
  run_configuration_failed: "the item's or the binding's run configuration could not be read",
  launch_preparation_failed: 'preparing its launch failed',
  start_limit: 'it reached its start limit',
  rejected_by_source: 'the event was rejected before a start was recorded',
};

/**
 * What starts refused before launch say, wherever they show: the causing stage's own output,
 * `workflow get`, the item read and attention. Each names its receipt for `trigger inspect`
 * and what moves it on (`retryOrRouteLine`); a restart's stop offers the restart.
 */
export function refusedStartLines(refused: readonly StoredStoppedRefusal[]): string[] {
  return refused.flatMap(start => [
    `${isRestart(start) ? `the restart of ${start.workflow}` : `the start of ${start.workflow} (binding ${start.bindingId})`} was refused before launch at ${start.refusedAt}: ${bindingRefusalText(start)}`,
    ...refusalFixLines(start),
    // A stop an older binary recorded has no `retryable`: its reason is all it has.
    ...(isRestart(start)
      ? []
      : [retryOrRouteLine(start, start.retryable ?? refusalRecordsStart(start.reason))]),
    inspectLine(start.receiptId),
  ]);
}

/**
 * What moves a refused start on, on a stop and in the refused-start listing: the retry when
 * `archon trigger retry` accepts it, else the route that works. Whether its trigger file
 * changed since is the retry's to check, so the offer names that condition (`retryLine`).
 */
function retryOrRouteLine(
  start: Parameters<typeof refusalRouteLine>[0] & { receiptId: string; bindingId: string },
  retryable: boolean
): string {
  return retryable
    ? retryLine(start.receiptId, start.bindingId, start)
    : `archon trigger retry does not apply: ${refusalRouteLine(start)}`;
}

const inspectLine = (receiptId: string): string =>
  `see the refusal: archon trigger inspect ${receiptId}`;

/** The restart that answers a refused restart, on its stop or its own entry. */
const restartAgainLine = (runId: string): string =>
  `once that is fixed, restart it again: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`;

/** Whether a refused start on a stop is a restart of its run (`archon workflow restart`). */
const isRestart = (start: { bindingId: string }) => start.bindingId === RESTART_BINDING_ID;

/**
 * Who held the checkout a start was refused, as it stood then, and how to release it: one text
 * for attention and `trigger inspect`.
 */
export function checkoutHeldText(held: CheckoutHeld): string {
  const release = checkoutRelease(held);
  const what = {
    held: 'held the checkout',
    preparation: 'had handed the checkout to a start that was being prepared',
    capacity: `had handed the checkout to start request ${held.requestId ?? ''}, which was queued`,
    asks: 'had left open asks that will hand the checkout to another start',
    waits: 'had left open waits that will hand the checkout to another start',
  }[held.waitingFor ?? 'held'];
  return `run ${held.runId} ${what}${release === undefined ? '' : ` (${release})`}`;
}

/**
 * Why a start was refused: what its binding or the setting it is about names, else its code,
 * with what failed when the refusal recorded it (`problem`). The binding's own reason beats
 * the code, which says only the stage that failed. A refused start's `reasonText` on the
 * queue item is this text.
 */
export function refusalReasonText({
  reason,
  fileSetting,
  binding,
  problem,
}: {
  reason: string;
  fileSetting?: FileSettingRefusal;
  binding?: TriggerFileReport;
  problem?: string;
}): string {
  if (binding !== undefined) return binding.reason;
  if (fileSetting !== undefined) return fileSettingReason(fileSetting);
  return problem === undefined ? refusalText(reason) : `${refusalText(reason)}: ${problem}`;
}

/** What clears a refusal, for the reasons whose fix the text can name. */
export function refusalFixLines({
  reason,
  fileSetting,
  binding,
}: {
  reason: string;
  fileSetting?: FileSettingRefusal;
  binding?: TriggerFileReport;
}): string[] {
  // A binding that cannot start, such as one naming a stage its project no longer has.
  if (binding !== undefined) return [`its binding is ${binding.file}`, `fix: ${binding.fix}`];
  if (reason === 'no_default_provider') return ['set one: archon ai default <provider>'];
  if (reason === 'no_provider_installed') return [`install one: ${PROVIDER_INSTALL_COMMAND}`];
  return fileSetting === undefined ? [] : [fileSettingFix(fileSetting)];
}

/**
 * A supplied value beats the project file and validate never sees it, so only the binding
 * that supplies it can change it; any other origin the project file overrides.
 */
function fileSettingFix({ setting, origin }: FileSettingRefusal): string {
  return origin === 'supplied'
    ? `restore the file, or change the value the binding supplies for '${setting}' in its inputs`
    : `restore the file, or set '${setting}' to an existing file under 'settings:' in the project's .archon/packs/ file; archon validate workflows checks it`;
}

function fileSettingReason(file: FileSettingRefusal): string {
  return `pack file setting '${file.setting}' names ${file.path}, which does not exist or is not a file (value from ${PACK_SETTING_ORIGIN_TEXT[file.origin]})`;
}

/** How a stopped item's run ended: a run that settled asks may have no outcome. */
const ended = (workflow: string, outcome: string | null): string =>
  outcome === null ? `${workflow} ended` : `${workflow} ended as '${outcome}'`;

type StoppedItem = Extract<AttentionQueueItem, { kind: 'stopped' }>;
type StopRecordKey = 'limit' | 'refused' | 'handOffIncomplete';

/** A start limit by name, and how many starts it has had. */
function limitUseText(limit: StoppedLimit): string {
  return `start limit '${limit.name}': ${String(limit.used)} of ${String(limit.starts + limit.granted)} starts used`;
}

/** A stop's start refused at its limit, and how many starts the limit has had. */
function limitText(limit: NonNullable<StoppedItem['limit']>): string {
  return `its start of ${limit.workflow} was refused at ${limitUseText(limit)}`;
}

type RefusedStart = RefusedStartQueueItem['start'];

/**
 * What a refused start says first, on its own entry (on an item or none) or on a stop: what was
 * refused, and why.
 */
function refusedStartText(start: RefusedStart): string {
  const onItem = start.itemKey === null ? '' : ` on item ${start.itemKey}`;
  if (start.restartOf !== undefined)
    return `the restart of run ${start.restartOf} (${start.workflow ?? 'its workflow'})${onItem} was refused: ${bindingRefusalText(start)}`;
  const what = `the start of ${start.workflow ?? 'its workflow'}${onItem} (binding ${start.bindingId}) was refused`;
  return start.limit === undefined
    ? `${what}: ${bindingRefusalText(start)}`
    : `${what} at ${limitUseText(start.limit)}`;
}

/**
 * A refused start's own lines, on its entry or on a stop (`refusedStarts`): what was refused
 * and why, the run that caused it when one did, its fix, and what starts it again: the
 * restart for a refused restart, else the retry (an admin's grant past a used limit) or the
 * route that works.
 */
function refusedStartDetailLines(start: RefusedStart): string[] {
  const { causedBy, restartOf } = start;
  // A refused restart is caused by the run it restarts, which its first line names.
  if (restartOf !== undefined)
    return [refusedStartText(start), ...refusalFixLines(start), restartAgainLine(restartOf)];
  return [
    refusedStartText(start),
    ...(causedBy === undefined
      ? []
      : [`caused by the end of run ${causedBy.runId} (${causedBy.workflow})`]),
    ...refusalFixLines(start),
    retryOrRouteLine(start, start.retryable),
  ];
}

/** A refused start on its item's stop, or as the drain that refused it reports it: its own lines, and where to see it. */
export const refusedStartReportLines = (start: RefusedStart): string[] => [
  ...refusedStartDetailLines(start),
  inspectLine(start.receiptId),
];

/** That a stop's hand-off may be incomplete, for `files.length` unread trigger files. */
function handOffIncompleteText(files: readonly TriggerFileReport[]): string {
  return `its hand-off may be incomplete: ${files.length === 1 ? 'a trigger file that may bind its end does' : `${String(files.length)} trigger files that may bind its end do`} not read`;
}

/**
 * Why a stop needs someone, as one clause that does not name its run: its limit, each refused
 * start and why, an incomplete hand-off, and the refused starts on its item it does not
 * record. Undefined when the stop has none of them. A surface that names the run its own way
 * appends this (`cause` on the stopped queue item).
 */
export function stopCause({
  limit,
  refused = [],
  handOffIncomplete = [],
  refusedStarts = [],
}: Pick<StoppedItem, StopRecordKey | 'refusedStarts'>): string | undefined {
  const causes = [
    ...(limit === undefined ? [] : [limitText(limit)]),
    ...refused.map(
      start =>
        `${isRestart(start) ? 'its restart' : `the start of ${start.workflow}`} was refused: ${bindingRefusalText(start)}`
    ),
    ...(handOffIncomplete.length === 0 ? [] : [handOffIncompleteText(handOffIncomplete)]),
    ...refusedStarts.map(refusedStartText),
  ];
  return causes.length === 0 ? undefined : causes.join(' and ');
}

/** What allows one more start past a used limit; a stop from before it named its receipt has no retry. */
function oneMoreStartLine(limit: StoppedLimit): string {
  return limit.receiptId === undefined
    ? `one more start: an answer to an asks-settled binding that grants '${limit.name}', or a start of ${limit.workflow} by hand`
    : retryLine(limit.receiptId, limit.bindingId, { reason: 'start_limit', limit });
}

/** Why the item stopped: a limit, refused starts, a cancel, or nothing following its run. */
function stopCauseLines(item: StoppedItem): string[] {
  const { workflow, outcome } = item.stoppedIn;
  const { limit, refused } = item;
  // A limit and refusals before launch can come from one run's end; each keeps its lines.
  if (limit !== undefined)
    return [`${ended(workflow, outcome)}; ${limitText(limit)}`, oneMoreStartLine(limit)];
  const how = item.cancelled === true ? `${workflow} was cancelled` : ended(workflow, outcome);
  // A refused start says only what was refused: others the end caused may have started. A
  // refused restart leads; the lines below name each refusal.
  const what = (n: number) =>
    n === 1 ? 'a start it caused was' : `${String(n)} starts it caused were`;
  if (refused !== undefined)
    return [
      `${how}; ${refused.some(isRestart) ? 'its restart was' : what(refused.length)} refused`,
    ];
  const open =
    item.cancelled === true ? '' : ' and nothing it left (an ask or a wait) is still open';
  return [
    `${how}; no step followed it${open} (a stage that observes the item moves it on not at all)`,
  ];
}

/**
 * What a stopped item says: the stage, the outcome it ended in and its summary, and the
 * commands that read the item and move it, each working from any directory: the item is
 * read through its run, and a start or an end names the item's project. A new step or
 * the item's end closes it; a run of a workflow that observes the item does not, and its end
 * may have started one.
 */
function stoppedLines(item: StoppedItem): string[] {
  const { runId } = item.stoppedIn;
  const lines = [
    ...stopCauseLines(item),
    ...refusedStartLines(item.refused ?? []),
    ...(item.refusedStarts ?? []).flatMap(refusedStartReportLines),
    // A refused restart is answered by restarting the run again; a failed run says so itself.
    ...(item.restartable === true ? [restartAgainLine(runId)] : []),
    ...handOffIncompleteLines(runId, item.handOffIncomplete ?? []),
  ];
  if (item.summary !== null) lines.push(`summary: ${oneLine(item.summary)}`);
  lines.push(
    `show the run: ${command(`get ${runId}`)}`,
    `read the item: ${command(`runs --item-of ${runId}`)}`
  );
  if (item.item === undefined) return lines;
  // Not a refused start's workflow: a bare run lacks the inputs and checkout its binding
  // would have passed.
  const next = item.limit?.workflow ?? item.refusedStarts?.at(-1)?.workflow ?? undefined;
  const start = command(
    `run --workflow ${next === undefined ? '<workflow>' : shellWord(next)} --project <project> --item ${shellWord(item.item.key)}`
  );
  lines.push(
    `run a step on it, which closes this (a workflow that observes the item does not): ${start}`,
    `or end the item, which closes this: ${endItemCommand(item.item, item.project)}`
  );
  return lines;
}

/**
 * The trigger files that did not read when run `runId` completed and may have been bindings of
 * its end: a start may be missing. Each file, why, and its fix, then the retry that hands the
 * run's end on to them once they read.
 */
function handOffIncompleteLines(runId: string, files: readonly TriggerFileReport[]): string[] {
  if (files.length === 0) return [];
  return [
    handOffIncompleteText(files),
    ...unreadTriggerFileLines(files),
    `once fixed, hand the run's end on to them: ${retryCommand({ ref: stoppedItemRef(runId) })} (it starts what they bind as they read now, once)`,
  ];
}

/**
 * What run `runId`'s stop recorded about the starts its end caused, as `workflow get` and the
 * item read print it under the run: a header, then its details indented; empty for none. Each
 * refusal reads as attention's, with the way past it. An accepted retry or grant takes it off; a
 * later step does not, so whether it still stops the item is attention's, checked again on retry.
 */
export function runStopRecordLines(
  runId: string,
  { limit, refused = [], handOffIncomplete = [] }: Pick<StoppedItem, StopRecordKey>
): string[] {
  const details = [
    ...(limit === undefined
      ? []
      : [
          limitText(limit),
          ...(limit.receiptId === undefined ? [] : [inspectLine(limit.receiptId)]),
          oneMoreStartLine(limit),
        ]),
    ...refusedStartLines(refused),
    ...handOffIncompleteLines(runId, handOffIncomplete),
  ];
  if (details.length === 0) return [];
  const header =
    limit === undefined && refused.length === 0
      ? 'Its next stage may not have started:'
      : 'Its next stage was refused:';
  return [header, ...details.map(line => `  ${line}`)];
}

/** Each trigger file that does not read: the file, why, and the command that fixes it. */
function unreadTriggerFileLines(files: readonly TriggerFileReport[]): string[] {
  return files.flatMap(({ file, reason, fix }) => [
    `  ${file}: ${oneLine(reason)}`,
    `    fix: ${fix}`,
  ]);
}

/** The install's trigger files that do not read, and what refuses only their own starts. */
function unreadTriggerFilesLines(
  item: Extract<AttentionQueueItem, { kind: 'unread_trigger_files' }>
): string[] {
  const count = item.files.length;
  return [
    `${count === 1 ? '1 trigger file does' : `${String(count)} trigger files do`} not read; each starts nothing, and every other binding runs:`,
    ...unreadTriggerFileLines(item.files),
    'check them all: archon trigger check',
  ];
}

/** The install's event files that need its operator, and the read that lists every binding. */
function eventSourcesLines(item: Extract<AttentionQueueItem, { kind: 'event_sources' }>): string[] {
  return [
    'Event sources or bindings need you; every other one runs, and one that loaded before keeps its last good version:',
    ...unreadTriggerFileLines(item.files),
    'see them all: archon event list, and archon trigger check',
  ];
}

/** A stopped item's lines: a failed run's, or a stop's. */
function stoppedItemLines(item: StoppedItem): string[] {
  return item.failed === undefined ? stoppedLines(item) : failedLines(item, item.failed);
}

/** The resume that clears a run its error says to fix and resume (`failed.resumeAfterFix`). */
const resumeAfterFixLine = (runId: string): string =>
  `fix what its error names, then resume it, which continues in its worktree with its completed steps: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}`;

/**
 * A failed run that is the newest on its item: its error, restarts and the item's end. A run
 * its error says to fix and resume leads with that resume. A restart repeats its inputs or
 * names others; ending the item leaves it resting on the failed run. An unknown outcome is
 * resumed or abandoned after checking what the node did; a restart would not close it.
 */
function failedLines(
  item: StoppedItem,
  { error, outcomeUnknown, resumeAfterFix }: NonNullable<StoppedItem['failed']>
): string[] {
  const { runId, workflow } = item.stoppedIn;
  // Its refused starts follow its error; a refused restart's answer is the `again` line.
  const failed = [
    `${workflow} failed${error === null ? '' : `: ${oneLine(error)}`}`,
    ...refusedStartLines(item.refused ?? []),
    ...(item.refusedStarts ?? []).flatMap(refusedStartReportLines),
  ];
  const show = `show the run: ${command(`get ${runId}`)}`;
  const readItem = `read the item: ${command(`runs --item-of ${runId}`)}`;
  if (outcomeUnknown !== undefined)
    return [
      ...failed,
      `${outcomeUnknown.length === 0 ? 'its outcome is' : `the outcome of ${outcomeUnknown.join(', ')} is`} unknown, so nothing continues it by itself`,
      `check what it did, then resume it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}, or abandon it with ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`,
      show,
      ...(item.item === undefined ? [] : [readItem]),
    ];
  const again = `start it again from its record, which closes this: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`;
  return [
    ...failed,
    ...(resumeAfterFix ? [resumeAfterFixLine(runId), `or ${again}`] : [again]),
    `or with other inputs: ${command(`run --workflow ${shellWord(workflow)} --project <project> --supersedes ${runId} --input <name>=<value>`)}`,
    ...(item.item
      ? [`or end the item, which closes this: ${endItemCommand(item.item, item.project)}`]
      : []),
    show,
    readItem,
  ];
}

/**
 * A failed run no stop shows, one that observes its item, one on no item or one that failed at
 * launch: its error, why nothing else shows it, and the ways to clear the entry the engine
 * accepts (`restart`, `resumable`). No other step on an item clears it. A run its error says
 * to fix and resume (`resumeAfterFix`) leads with that resume, the restart second.
 */
export function runFailedLines({
  failedIn: { runId, workflow },
  failed: { error, resumeAfterFix },
  item,
  restart,
  resumable,
}: Extract<AttentionQueueItem, { kind: 'run_failed' }>): string[] {
  const abandon = `abandon it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}`;
  const again =
    restart === 'record'
      ? `start it again from its record: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', runId)}`
      : "start it again with a new event its binding matches: it ran on a pull request's head, which a restart from its record cannot read";
  return [
    `${workflow} failed${error === null ? '' : `: ${oneLine(error)}`}`,
    item === undefined
      ? 'it ran on no item, so nothing else shows this failure'
      : 'no stop on the item shows this failure, and no other step on it clears it',
    ...(resumeAfterFix
      ? [`to clear this, ${resumeAfterFixLine(runId)}`, `or ${again}`, `or ${abandon}`]
      : [
          `to clear this, ${again}`,
          resumable
            ? `or resume it: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}, or ${abandon}`
            : `or ${abandon}`,
        ]),
    `show the run: ${command(`get ${runId}`)}`,
    ...(item === undefined ? [] : [`read the item: ${command(`runs --item-of ${runId}`)}`]),
  ];
}

/** The two actions a stall leaves: nothing ends the turn by itself. */
export const stallActionsLine = (runId: string): string =>
  `end the run's stalled turns, which discards their unfinished work: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'end-turn', runId)}; or keep waiting: the run is still running`;

/** What a stall says: how long the node's open calls made no progress, each call, what to do. */
export function stalledLines(item: Extract<AttentionQueueItem, { kind: 'stalled' }>): string[] {
  const { id, node } = item.run;
  return [
    `${node}: no progress on its open calls for ${formatAge(item.quietSince)} (since ${item.quietSince})`,
    ...item.calls.map(
      call =>
        `open call: ${call.name}${call.title === undefined ? '' : `: ${oneLine(call.title)}`} (running ${formatAge(call.startedAt)})`
    ),
    stallActionsLine(id),
  ];
}

/** One line per stalled call: its step, provider and tool, and how long it ran without progress. */
export function stalledCallLines(
  attention: Extract<RunAttention, { kind: 'stalled_tool_calls' }>
): string[] {
  const seconds = (ms: number): string => `${String(Math.floor(ms / 1000))}s`;
  return attention.calls.map(
    call =>
      `${call.nodeId} · ${call.provider} · ${call.name}: ${call.title || call.name} (running ${seconds(call.elapsedMs)}; no progress ${seconds(call.stalledForMs)})`
  );
}

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What a run needs from outside and how to answer it, one line each, with commands spelled
 * for `surface`. Empty when it needs nothing, as a run asked to stop does. A stall's next steps are CLI-spelled on every
 * surface: `logs` exists only in the CLI, and chat reaches `end-turn` only as a tool.
 *
 * An operator pause is read from the run because `runAttention` reports none for it. A run an
 * operator paused needs only a resume: any wait beside the pause is history. An attention
 * wait is answered by its ref, which names the pause shown, as `pauseAnswerLines` says it.
 */
export function runAttentionLines(
  surface: WorkflowCommandSurface,
  run: RunAttentionInput,
  limit?: LimitFailure
): string[] {
  if (runStopRequest(run) !== undefined) return [];
  const resume = `\`${spellRunCommand(surface, 'resume', run.id)}\``;
  const pause = operatorPause(run);
  if (pause?.state === 'paused')
    return [capitalize(describeOperatorPause(pause)), `Resume: ${resume}`];
  const lines = pause === null ? [] : [capitalize(describeOperatorPause(pause))];
  const attention = runAttention(run);
  switch (attention?.kind) {
    case undefined:
    case 'terminal':
      return lines;
    case 'stalled_tool_calls':
      return [
        ...lines,
        'Tool calls need attention; work remains running.',
        ...stalledCallLines(attention),
        `Inspect: \`${command(`logs ${run.id}`)}\``,
        capitalize(stallActionsLine(run.id)),
      ];
    case 'attention':
      return [
        ...lines,
        `Needs attention: ${oneLine(attention.message)}`,
        ...pauseAnswerLines(surface, attention),
        `Abandon: \`${spellRunCommand(surface, 'abandon', run.id)}\``,
      ];
    case 'usage_limit':
      return [
        ...lines,
        `Waiting out ${limit === undefined ? 'a provider usage or rate limit' : `the ${usageLimitName(limit)}`} at '${attention.nodeId}'; tries again by itself at ${attention.resumeAt}`,
        ...limitCredentialLines(limit?.credential, 'it goes again on the next wake pass'),
        `Retry sooner: ${resume}`,
        `Stop it: \`${spellRunCommand(surface, 'abandon', run.id)}\``,
      ];
    case 'blocked_on_children':
      return [...lines, ...childBlockLines(attention)];
    case 'unreadable':
      return [...lines, ...unreadableRunLines(surface, attention)];
  }
}

/**
 * What a paused run nothing can describe or will continue says, and what moves it. A run
 * an older version paused at a pause shape this build removed is offered only `abandon`:
 * nothing here can continue it, and a resume would run it from a workflow that no longer
 * loads. Any other may be resumed once someone has looked.
 */
export function unreadableRunLines(
  surface: WorkflowCommandSurface,
  attention: { runId: string; reason: RunAttentionUnreadableReason; detail: string }
): string[] {
  const abandon = `Abandon: \`${spellRunCommand(surface, 'abandon', attention.runId)}\``;
  if (isRemovedPauseReason(attention.reason))
    return [`Needs the operator: ${attention.detail}; this version cannot continue it.`, abandon];
  return [
    `Needs a look: ${attention.detail}`,
    `Resume: \`${spellRunCommand(surface, 'resume', attention.runId)}\``,
    abandon,
  ];
}

/** An item `isHeldByRun` turned away: no run holds it. */
type ItemWithoutRun = Exclude<AttentionQueueItem, RunAttentionQueueItem>;

/**
 * What an item no run holds says under its heading line, the next step included. The CLI
 * indents these lines under its own heading; the server serves them by ref.
 */
export function attentionItemWithoutRunLines(item: ItemWithoutRun): string[] {
  switch (item.kind) {
    case 'overdue_wait':
      return overdueWaitLines(item);
    case 'stopped':
      return stoppedItemLines(item);
    case 'run_failed':
      return runFailedLines(item);
    case 'refused_start':
      return refusedStartItemLines(item);
    case 'preparation_lost':
      return preparationLostLines(item);
    case 'unreadable_start':
      return unreadableStartLines(item);
    case 'undrained_start':
      return undrainedStartLines(item);
    case 'drain_failed':
      return drainFailedLines(item);
    case 'usage_limited_start':
      return usageLimitedStartLines(item);
    case 'no_waker':
      return noWakerLines(item);
    case 'unread_trigger_files':
      return unreadTriggerFilesLines(item);
    case 'event_sources':
      return eventSourcesLines(item);
    case 'container_leaked':
      return containerLeakedLines(item);
    case 'ask':
      return refItemLines(item);
  }
}

/**
 * A start listed on its own item that was refused and that no step there has answered since:
 * what it was for, the run that caused it when one did, why, what fixes it, and what moves it
 * on. A run on the item, or the binding starting on it (on no item, its next start), closes it;
 * a refused restart only a step on the item. The item's end hides it while the end holds.
 */
function refusedStartItemLines(item: RefusedStartQueueItem): string[] {
  const { start } = item;
  const { receiptId, bindingId, workflow, itemKey, limit, causedBy, restartOf } = start;
  const lines = refusedStartDetailLines(start);
  // What `listStoredRefusedStarts` clears it on: a step on the item, or this binding starting
  // one there (on no item, its next start). Closing the causing run's own stop clears nothing.
  if (itemKey === null)
    lines.push(
      `this is binding ${bindingId}'s newest start: it clears when the binding next starts, from any event or tick${start.retryable ? ', a retry included' : ''}, and a refusal of that start takes its place`
    );
  else if (restartOf !== undefined) lines.push(`this clears when a step starts on item ${itemKey}`);
  else if (limit === undefined)
    lines.push(
      `this clears when a step starts on item ${itemKey}: ${command(`run --workflow ${shellWord(workflow ?? '<workflow>')} --project <project> --item ${shellWord(itemKey)}`)}, with the inputs that workflow requires`,
      `or when ${refusalStartsAgainText(start)}` +
        (causedBy === undefined ? '' : `; closing run ${causedBy.runId}'s stop does not clear this`)
    );
  lines.push(...endedLeavesLine(item), inspectLine(receiptId));
  return lines;
}

/**
 * An end recorded after a refusal hides it rather than clearing it (`refusedStartItems`): it
 * leaves attention while the item's end holds. A start on no item record has no end to offer.
 */
function endedLeavesLine(item: RefusedStartQueueItem): string[] {
  return item.item === undefined
    ? []
    : [
        `or, when nothing more will happen on item ${item.item.key}, end it, which takes this out of attention until work opens the item: ${endItemCommand(item.item, item.project)}`,
      ];
}

/**
 * Why a binding's start was refused, from its recorded refusal: the holder it names, else
 * `refusalReasonText`. Attention and a retry refused again both say it.
 */
export function bindingRefusalText(
  refusal: Pick<BindingRefusal, 'reason' | 'fileSetting' | 'binding' | 'checkoutHeld' | 'problem'>
): string {
  return refusal.checkoutHeld === undefined
    ? refusalReasonText(refusal)
    : checkoutHeldText(refusal.checkoutHeld);
}

/** A stored refusal code as text; a code this binary does not know says so and quotes it. */
function refusalText(reason: string): string {
  return Object.hasOwn(REFUSAL_REASONS, reason)
    ? REFUSAL_REASONS[reason as BindingRefusalReason]
    : `a reason this version of Archon does not know ('${reason}')`;
}

/**
 * A binding start whose preparer is gone: what it was for, and the recovery that returns it
 * to pending so the next drain of its host prepares it again.
 */
function preparationLostLines(item: ItemOf<'preparation_lost'>): string[] {
  const { receiptId, bindingId, hostId, workflow, itemKey, ownerId, unread } = item.start;
  const on = itemKey === null ? '' : ` on item ${itemKey}`;
  return [
    `the start of ${workflow ?? 'its workflow'}${on} (binding ${bindingId}) is still preparing, and the process preparing it is gone${unread === undefined ? '' : `; its binding does not read, so repair it first: ${unread}`}`,
    `return it to pending: ${recoverPreparationCommand({ receipt: receiptId, binding: bindingId, owner: ownerId })}`,
    `then prepare it: archon trigger drain --host ${hostId ?? '<host-id>'}`,
    `show the receipt: archon trigger inspect ${receiptId}`,
  ];
}

/**
 * A queued request whose launch does not read: what it holds behind it, and the withdrawal
 * that frees them. Carrying its host's failed drain, it names that cause and the drain after.
 */
function unreadableStartLines(item: ItemOf<'unreadable_start'>): string[] {
  const { requestId, resource, hostId, behind } = item.start;
  const failed = item.drainFailed;
  return [
    behind === 0
      ? `a start queued on ${resource} (host ${hostId}) cannot be read; nothing is queued behind it yet`
      : `a start queued on ${resource} (host ${hostId}) cannot be read, so ${behind === 1 ? 'the start queued behind it waits' : `the ${String(behind)} starts queued behind it wait`}`,
    ...(failed
      ? [`the drain of host ${hostId} has failed since ${failed.failedAt}: ${failed.cause}`]
      : []),
    `withdraw it: ${withdrawCommand(requestId)}${failed ? `, then drain it again: archon trigger drain --host ${hostId}` : ''}`,
  ];
}

/** A queued start on a host this install does not drain: the drain that admits it, or its withdrawal. */
function undrainedStartLines(item: ItemOf<'undrained_start'>): string[] {
  const { requestId, resource, hostId, blockerRunId } = item.start;
  const behind = blockerRunId === null ? '' : `; it was queued behind run ${blockerRunId}`;
  return [
    `a start queued on ${resource} waits on host ${hostId}, which this install does not drain${behind}`,
    `admit it: archon trigger drain --host ${hostId}; or withdraw it: ${withdrawCommand(requestId)}`,
  ];
}

/** A host whose last drain failed: since when, why (and what fixes it), what waits, and the drain to run after. */
function drainFailedLines({ host, starts, drainWith }: ItemOf<'drain_failed'>): string[] {
  const documents = starts.flatMap(s => (s.kind === 'damaged_receipt' ? [s.document] : []));
  const waiting = starts.length - documents.length;
  return [
    `the drain of host ${host.hostId} has failed since ${host.failedAt}: ${host.cause}`,
    ...documents.map(path => `receipt document ${path} does not read; repair or remove it`),
    `${waiting === 0 ? '' : `${waiting === 1 ? '1 start waits' : `${String(waiting)} starts wait`} on it for the next drain or wake pass; `}once what the cause names is fixed, drain it again: ${drainWith}`,
  ];
}

/** A queued start a usage limit holds: the limit, its credential, its reset and the waiting run. */
function usageLimitedStartLines(item: ItemOf<'usage_limited_start'>): string[] {
  const { requestId, resource, hostId, workflow } = item.start;
  return [
    `${workflow} queued on ${resource} (host ${hostId}) waits for the ${usageLimitName(item)}, which resets ${item.resetAt}; run ${item.heldBy} waits for it`,
    ...limitCredentialLines(item.credential, 'the next drain retries it'),
    `the first drain after the reset decides it again in queue order; show it: archon trigger inspect ${requestId}`,
  ];
}

/** The due continuations no waker resumes: each run, and the commands that start a waker. */
function noWakerLines(item: Extract<AttentionQueueItem, { kind: 'no_waker' }>): string[] {
  const count = item.continuations.length;
  return [
    `${count === 1 ? '1 continuation is' : `${String(count)} continuations are`} due, and no waker on this install passes:`,
    ...item.continuations.map(
      ({ runId, workflow, project }) =>
        `  ${runId}  ${workflow}  ${project?.name ?? '(no project)'}`
    ),
    `start a waker: ${item.wakeWith.join(', or ')}`,
  ];
}

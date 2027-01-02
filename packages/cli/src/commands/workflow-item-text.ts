/**
 * The text of an item read (`workflow runs --item`): its runs, its starts waiting to start
 * and its refused starts, links, open questions, and answers with rulings, each oldest
 * first. Built from the same `ItemRead` that `--json` prints.
 */
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import { ownerLostMovesText } from '@archon/workflows/owner-lost-text';
import { startCauseText } from '@archon/workflows/schemas/start-origin-text';
import {
  describeAwaited,
  describeHoldRead,
  describeHoldScope,
  describeHolds,
  type Hold,
  type HoldUntil,
} from '@archon/workflows/schemas/hold';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import type { ItemPullRequest } from '@archon/workflows/schemas/item-pull-request';
import type { ItemReadLink } from '@archon/workflows/schemas/item-link';
import { waitAboutText } from '@archon/workflows/schemas/item-wait';
import { describeItemsLimit } from '@archon/workflows/schemas/items-limit';
import { describeRunLimit, fullRunLimit } from '@archon/workflows/schemas/run-limit';
import type {
  ItemAnswer,
  ItemHeldBehind,
  ItemQueuedStart,
  ItemRead,
  ItemRun,
  WindowItem,
  WindowItemRun,
  ItemSkippedStart,
} from '@archon/workflows/item-read';
import { describeOperatorPause } from '@archon/workflows/schemas/operator-pause';
import { preparationRetryText } from '@archon/workflows/schemas/preparation-retry';
import { drainCommand } from '@archon/workflows/trigger-commands';
import type { ItemHeldStart, ItemPreparingStart } from '@archon/workflows/schemas/item-held-start';
import { landingSourceText } from '@archon/workflows/item-landing';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import { cannotEndLines, runStopRecordLines } from '@archon/workflows/attention-text';
import {
  inspectStartCommand,
  recoverPreparationCommand,
  startText,
  withdrawCommand,
} from '@archon/workflows/start-commands';
import type { ItemRunConfigView } from '@archon/workflows/schemas/item-run-config';
import { isAttentionExpiry } from '@archon/workflows/schemas/run-wait';
import type { ItemPriority } from '@archon/workflows/schemas/item-priority';
import { capacityWaitLines } from './capacity-wait-text';
import { answererText, attentionItemLines } from './workflow-attention-text';

/** How the CLI names where an item's priority comes from: `own`, `part_of <key>`, or both. */
export function prioritySourceText(priority: ItemPriority): string {
  return [
    ...(priority.own ? ['own'] : []),
    ...priority.inheritedFrom.map(item => `part_of ${item.key}`),
  ].join(', ');
}

/** A recorded time to the minute, or the stored text when it does not parse. */
export function minute(at: string): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : `${time.toISOString().slice(0, 16)}Z`;
}

/** The run config an item carries: its file, the keys it sets, and who set it when. */
export function runConfigText(config: ItemRunConfigView): string {
  const keys = config.keys.length === 0 ? 'no keys' : config.keys.join(', ');
  return `${config.source.label} (${keys}), set ${minute(config.at)} via ${config.via}${answererText(config.by, config.byProof)}`;
}

const isExpiry = ({ answer, via }: Extract<ItemAnswer, { kind: 'attention' | 'ask' }>): boolean =>
  isAttentionExpiry({ answer, answeredVia: via });

/** What an answer chose and said, with who said it. */
function answeredText(
  answer: Extract<ItemAnswer, { kind: 'attention' | 'ask' }>,
  subject: string
): string {
  if (answer.answer === null) return `${subject}answered (answer not recorded)`;
  if (isExpiry(answer)) return `${subject}expired, nobody answered in time`;
  const chosen =
    'decisions' in answer.answer
      ? answer.answer.decisions.join(', ')
      : 'decision' in answer.answer
        ? answer.answer.decision
        : undefined;
  const parts = [chosen, answer.answer.text === '' ? undefined : answer.answer.text];
  return `${subject}answered ${parts.filter(part => part !== undefined).join(': ')}${answererText(answer.by, answer.byProof)}`;
}

function answerText(answer: Exclude<ItemAnswer, { kind: 'ruling' }>): string {
  switch (answer.kind) {
    case 'gate': {
      const text = answer.text === null || answer.text === '' ? '' : `: ${answer.text}`;
      return `gate ${answer.decision ?? '(decision not recorded)'}${text}`;
    }
    case 'asks_settled':
      return answer.answered === 0
        ? `asks settled: all ${String(answer.withdrawn)} withdrawn, none answered`
        : `asks settled: ${String(answer.answered)} answered${answer.expired === undefined ? '' : ` (${String(answer.expired)} of them expired)`}, ${String(answer.withdrawn)} withdrawn`;
    case 'ask': {
      const asked = `ask "${answer.question}" `;
      if (answer.withdrawn) return `${asked}withdrawn${answererText(answer.by, answer.byProof)}`;
      // An expiry already reads as what it means.
      const means = answer.chosen === null || isExpiry(answer) ? '' : ` (${answer.chosen.does})`;
      return `${answeredText(answer, asked)}${means}`;
    }
    case 'attention':
      return answeredText(answer, '');
  }
}

/**
 * The run a start is held behind. When that run's owner is gone, only an operator moves
 * it, so its moves are printed; the engine never ends it. A paused holder that is not itself
 * among the item's lost runs (`questions`) waits on a sub-run whose process is gone, and
 * attention names that one.
 */
function heldBehindLines(
  verb: string,
  held: ItemHeldBehind,
  questions: WindowItem['questions']
): string[] {
  const lines = [
    `            ${verb} run ${held.runId.slice(0, 8)} (${held.workflow}, ${held.status}): one run of a workflow works an item at a time.`,
  ];
  if (held.owner !== 'unreachable') return lines;
  const waitsOnLost =
    held.status === 'paused' &&
    held.stopRequested === undefined &&
    !questions.some(item => item.kind === 'owner_lost' && item.run.id === held.runId);
  const moves = waitsOnLost
    ? `waits on a sub-run whose process is gone; what moves it on: ${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `attention ${held.runId}`)}`
    : `has lost its owner; ${ownerLostMovesText({ ...held, id: held.runId })}`;
  return [...lines, `            Run ${held.runId.slice(0, 8)} ${moves}`];
}

function skippedLines(start: ItemSkippedStart, questions: WindowItem['questions']): string[] {
  const lines = [
    `  ${start.requestId}  ${start.workflow ?? '(launch unreadable)'}  on ${start.resource}, skipped`,
  ];
  if (start.heldBehind)
    lines.push(...heldBehindLines('refused, held by', start.heldBehind, questions));
  return lines;
}

/**
 * An admitted start whose run has not begun. Only a start nobody runs gets the commands that
 * move it on; one this process cannot observe points to the inspection instead.
 */
function awaitingExecutionText(
  runId: string,
  waiting: NonNullable<ItemRun['awaitingExecution']>
): string {
  const { executor } = waiting;
  switch (waiting.state) {
    case 'starting':
      // The owner endpoint proves it; the recorded pid is only who it was handed to.
      return 'admitted, starting';
    case 'unowned':
      return `admitted, not started, and no process is running it; ${ownerLostMovesText({ id: runId, status: 'pending', start: waiting })}`;
    case 'unknown': {
      const where = executor
        ? ` (handed to process ${String(executor.pid)} on ${executor.host})`
        : '';
      return `admitted, not started; this process cannot confirm its executor${where}. Inspect it: ${inspectStartCommand({ startId: waiting.requestId })}`;
    }
  }
}

/** What was spent, for a read that has its coverage; an item a window listed has none. */
function spendLines(
  spend: ItemRun['spend'] | WindowItemRun['spend'],
  of: 'run' | 'item'
): string[] {
  return 'coverage' in spend
    ? formatUsageReport({ totals: spend, coverage: spend.coverage }, of)
    : [];
}

/**
 * One run, how to read its result when it has one, and what moves it on when it was admitted
 * but no process is running it.
 */
function runLines(run: ItemRun | WindowItemRun, questions: WindowItem['questions']): string[] {
  const outcome = run.outcome === null ? '' : ` · authored outcome: ${run.outcome}`;
  const ended = run.completedAt === null ? '' : ` → ${minute(run.completedAt)}`;
  const lines = [
    `  ${run.id}  ${run.status.padEnd(9)}  ${run.workflow}${outcome}  ${minute(run.startedAt)}${ended}${run.cause === null ? '' : ` · ${startCauseText(run.cause)}`}`,
    ...spendLines(run.spend, 'run'),
  ];
  // A result can hold at a commit without being readable (a truncated untyped result).
  const holds = run.resultCommit ? `holds at ${run.resultCommit.slice(0, 12)}` : null;
  if (run.hasResult)
    lines.push(
      `            result: archon workflow get ${run.id} --json${holds ? `, ${holds}` : ''}`
    );
  else if (holds) lines.push(`            result: ${holds}`);
  if (run.changeSize) {
    const { files, added, removed, base, commit } = run.changeSize;
    lines.push(
      `            change: ${files} file${files === 1 ? '' : 's'}, +${added} -${removed} at ${commit.slice(0, 12)} from ${base.slice(0, 12)}`
    );
  }
  return [...lines, ...runStandingLines(run, questions)];
}

/** What holds a run, or what its end may have left undone: a pause, a wait, a lost hand-off. */
function runStandingLines(
  run: ItemRun | WindowItemRun,
  questions: WindowItem['questions']
): string[] {
  const lines: string[] = [];
  if (run.operatorPause) lines.push(`            ${describeOperatorPause(run.operatorPause)}`);
  if (run.awaitingExecution)
    lines.push(`            ${awaitingExecutionText(run.id, run.awaitingExecution)}`);
  if (run.heldBehind)
    lines.push(
      ...heldBehindLines(
        run.status === 'cancelled' ? 'refused, held by' : 'waits behind',
        run.heldBehind,
        questions
      )
    );
  const record = { ...run.stopRecord, handOffIncomplete: run.handOffIncomplete };
  lines.push(...runStopRecordLines(run.id, record).map(line => `            ${line}`));
  return lines;
}

/**
 * Which drain will try a start waiting on `hostId`. A CLI run end and each `workflow wake`
 * pass drain the hosts this install drains (`served`, from `installHosts`), the hosts of the
 * bindings it observes among them. Any other host is another machine's, whose own drain tries it.
 * A drain admits a start only once its slot, checkout and item are free, so the text never
 * promises that one admits it at once.
 */
export function admittedByText(hostId: string, served: ReadonlySet<string>): string {
  return served.has(hostId)
    ? `admitted once its slot, checkout and item are free, at the next run end on this install or the wake watcher's next pass (archon workflow wake --watch); archon trigger drain --host ${hostId} tries again now`
    : `this install does not drain host ${hostId}; that host's own drain tries it (archon trigger drain --host ${hostId} where it runs)`;
}

/**
 * One start waiting for capacity. The request id prints in full: it is what
 * `archon start inspect` and `archon start withdraw --start` take. Under the install hold
 * nothing is admitted, which the section already says, so no admitter is named.
 */
function queuedLines(
  start: ItemQueuedStart,
  { runLimit, questions }: Pick<WindowItem, 'runLimit' | 'questions'>,
  served: ReadonlySet<string>,
  held: boolean
): string[] {
  const limit =
    start.waitsForItemsLimit !== null
      ? describeItemsLimit(start.waitsForItemsLimit, start.resource)
      : start.waitsForRunLimit && runLimit
        ? `the run limit (${describeRunLimit(runLimit)})`
        : undefined;
  const waits =
    limit !== undefined
      ? `waits for ${limit} on host ${start.hostId}`
      : start.ahead === 0
        ? `next for a free slot on host ${start.hostId}`
        : `${String(start.ahead)} ahead on host ${start.hostId}`;
  const lines = [
    `  ${start.requestId}  ${start.workflow ?? '(launch unreadable)'}  on ${start.resource}, ${waits}, queued ${minute(start.queuedAt)}`,
  ];
  if (start.heldBehind) lines.push(...heldBehindLines('waits behind', start.heldBehind, questions));
  // Admission keeps queue order: nothing admits it while an unreadable request is ahead.
  if (start.blockedBy !== null)
    lines.push(
      `            not admitted while start ${start.blockedBy} ahead of it cannot be read; withdraw that one: ${withdrawCommand({ startId: start.blockedBy })}`
    );
  else if (!held) lines.push(`            ${admittedByText(start.hostId, served)}`);
  return lines;
}

/** A start not yet prepared: kept by the install hold, or waiting for its host's drain. */
function heldLines(start: ItemHeldStart, served: ReadonlySet<string>, held: boolean): string[] {
  const head = `  ${startText(start)}  ${start.workflow ?? '(binding unreadable)'}  binding ${start.bindingId}, received ${minute(start.receivedAt)}`;
  const failed =
    start.problem === null ? [] : [`            Its last preparation failed: ${start.problem}`];
  if (held) return [`${head}, waits for the holds above`, ...failed];
  if (start.hostId === null)
    return [`${head}, names no host; ${inspectStartCommand(start)} shows it`];
  const prepared = start.retry === null ? 'prepared' : preparationRetryText(start.retry);
  return [
    `${head}, waits to be ${prepared} on host ${start.hostId}`,
    ...failed,
    start.retry === null
      ? `            ${admittedByText(start.hostId, served)}`
      : `            A drain of the host does that; by hand, from then on: ${drainCommand(start.hostId)}`,
  ];
}

/**
 * A start a process is preparing. Nothing else prepares it until that process finishes; the
 * recovery is for after the operator confirmed it stopped, since this read cannot prove it.
 */
function preparingLines(start: ItemPreparingStart): string[] {
  return [
    `  ${startText(start)}  ${start.workflow ?? '(binding unreadable)'}  binding ${start.bindingId}, preparing since ${minute(start.claimedAt)} (owner ${start.ownerId})`,
    `            If that process has stopped: ${recoverPreparationCommand(start, start.ownerId)}, then drain the host.`,
  ];
}

/**
 * The item's starts with no run: those waiting to start, unprepared ones first, then those
 * being prepared, then any that were refused or withdrawn.
 */
function startSectionLines(read: WindowItem, served: ReadonlySet<string>): string[] {
  const lines = ['', 'Waiting to start:'];
  if (read.holds.length > 0)
    lines.push(
      `  New starts on this item are held by ${describeHolds(read.holds)}; nothing starts until no hold keeps it (archon hold list).`
    );
  const full = fullRunLimit(read.runLimit);
  if (full)
    lines.push(
      `  The run limit is full (${describeRunLimit(full)}); nothing new starts until a run ends.`
    );
  const held = read.holds.length > 0;
  for (const start of read.held) lines.push(...heldLines(start, served, held));
  for (const start of read.preparing) lines.push(...preparingLines(start));
  const unplaced = read.degraded.flatMap(report =>
    report.reason === 'held_start_unplaced' ? [report] : []
  );
  for (const start of unplaced)
    lines.push(
      `  ${start.workflow ?? 'A trigger start'} (${startText(start)}) names this item's key, but its project is unknown: ${start.message}`
    );
  if (
    read.queued.length === 0 &&
    read.held.length === 0 &&
    read.preparing.length === 0 &&
    unplaced.length === 0
  )
    lines.push('  none');
  for (const start of read.queued) lines.push(...queuedLines(start, read, served, held));
  lines.push(
    ...optionalSection(
      'Refused starts:',
      read.skipped.flatMap(start => skippedLines(start, read.questions))
    ),
    ...optionalSection('Withdrawn starts:', read.withdrawn.map(withdrawnLine)),
    ...optionalSection('Start limits:', read.startLimits.map(startLimitLine))
  );
  return lines;
}

/** A section printed only when it has lines. */
function optionalSection(title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : ['', title, ...lines];
}

/** A start withdrawn before it ran. */
function withdrawnLine(start: WindowItem['withdrawn'][number]): string {
  return `  ${startText(start)}  ${start.workflow ?? '(launch unreadable)'}  binding ${start.bindingId}, received ${minute(start.receivedAt)}`;
}

/** One binding's start limit on the item; at 0 left its next start is refused. */
function startLimitLine(limit: ItemRead['startLimits'][number]): string {
  const allowed = limit.starts + limit.granted;
  const granted = limit.granted === 0 ? '' : ` (${String(limit.granted)} granted)`;
  const since =
    limit.since === null ? '' : `, since ${limit.resetOn ?? 'the reset'} ${minute(limit.since)}`;
  const left =
    limit.left === 0
      ? 'reached: its next start is refused until a grant or a reset'
      : `${String(limit.left)} left`;
  return `  ${limit.name}: ${String(limit.used)} of ${String(allowed)} starts${granted}${since}; ${left}`;
}

/**
 * One link, read from the item it is printed under: `→` points at what this item depends
 * on, is part of or duplicates; `←` names an item that points at this one.
 */
function linkLine(link: ItemReadLink): string {
  const other = link.other.key;
  const relation =
    link.direction === 'outgoing'
      ? `this item ${link.kind} → ${other}`
      : `← ${other} ${link.kind} this item`;
  const ended =
    link.ended === null
      ? ''
      : ` (ended ${minute(link.ended.at)}${answererText(link.ended.by, link.ended.byProof)}, via ${link.ended.via})`;
  return `  ${link.id}  ${relation}${ended}`;
}

/** One answer or ruling; a ruling is held by no run, so it names its id instead. */
function answerLine(answer: ItemAnswer): string {
  const via = answer.via === null ? '' : ` (via ${answer.via})`;
  if (answer.kind === 'ruling') {
    const withdrawn =
      answer.withdrawn === null ? '' : ` (withdrawn ${minute(answer.withdrawn.at)})`;
    return `  ${minute(answer.at)}  ruling ${answer.id}: ${answer.text}${answererText(answer.by, answer.byProof)}${via}${withdrawn}`;
  }
  return `  ${minute(answer.at)}  ${answer.runId.slice(0, 8)}  ${answer.node ?? '(node not recorded)'}  ${answerText(answer)}${via}`;
}

/** What a condition waits for, what its last read found, and which hold it is. */
export function openConditionText(
  { id, target }: Pick<Hold, 'id' | 'target'>,
  until: HoldUntil
): string {
  return `${describeAwaited(until)}: ${until.read.why}, read ${minute(until.read.at)} (hold ${id} on ${describeHoldScope(target)})`;
}

/**
 * What the item waits for: the events its runs wait for, each with when it falls due and why it
 * cannot end at the moment, then the conditions that hold it, its own and those of the items it is
 * part of, then each run that is ready to continue but kept out of its resource. A hold only a
 * person ends waits for nothing; the item's facts name it.
 */
function waitLines(read: WindowItem): string[] {
  const events = read.waits.flatMap(wait => [
    `  '${wait.event}' about ${waitAboutText(wait.about)}${wait.subject === null ? '' : ` on ${wait.subject.kind} ${String(wait.subject.number)}`}${wait.sinceCommit === null ? '' : `, green at ${wait.sinceCommit} or newer`}, since ${minute(wait.waitingSince)}, ${wait.overdue ? 'overdue since' : 'due'} ${minute(wait.deadline)} (left by ${wait.workflow} run ${wait.runId.slice(0, 8)})`,
    ...cannotEndLines(wait).map(line => `    ${line}`),
  ]);
  const conditions = read.holds.flatMap(hold =>
    hold.until === null ? [] : [`  ${openConditionText(hold, hold.until)}`]
  );
  const runs = read.runs.flatMap(({ id, workflow, capacityWait }) =>
    capacityWait
      ? [
          `  run ${id.slice(0, 8)} (${workflow})`,
          ...capacityWaitLines(capacityWait).map(line => `    ${line}`),
        ]
      : []
  );
  const lines = [...events, ...conditions, ...runs];
  return lines.length === 0 ? ['  none'] : lines;
}

/**
 * A work order's state and the members it names: those open, or those whose state cannot be
 * told. Each member part that could not be read gets its own line, whatever the state.
 */
function workOrderLines(read: WindowItem): string[] {
  const order = read.workOrder;
  if (order === null) return [];
  const keys = (state: (typeof order.members)[number]['state']) =>
    order.members.filter(member => member.state === state).map(({ item }) => item.key);
  const total = String(order.members.length);
  const lines: string[] = [];
  switch (order.state) {
    case 'open': {
      const open = keys('open');
      lines.push(
        `Work order: open, ${String(open.length)} of ${total} members open: ${open.join(', ')}`
      );
      break;
    }
    case 'done':
      lines.push(`Work order: done, all ${total} members merged, ended or done`);
      break;
    case 'unknown': {
      const unknown = keys('unknown');
      lines.push(
        unknown.length > 0
          ? `Work order: unknown, the state of member(s) cannot be told: ${unknown.join(', ')}`
          : 'Work order: unknown, a link of this item could not be read'
      );
    }
  }
  const part = { merge_unreadable: 'merge', end_unreadable: 'end', link_unreadable: 'link' };
  for (const report of read.degraded)
    if (report.reason === 'member_unreadable')
      lines.push(
        `  The ${part[report.report.reason]} recorded on member ${report.member.key} could not be read.`
      );
  return lines;
}

/**
 * The items this one depends on, with their states. It states the links only: whether the
 * item waits is for attention to say, since a running or ended item depends on them too.
 */
function dependsOnLines(read: WindowItem): string[] {
  if (read.dependsOn.length === 0) return [];
  const deps = read.dependsOn.map(dep => `${dep.item.key} (${dep.state})`);
  return [`Depends on: ${deps.join(', ')}`];
}

/** An item's pull request in one phrase. Never "open": Archon knows only what it recorded. */
export const pullRequestText = ({ url, number, merged }: ItemPullRequest): string =>
  `${number === null ? '' : `#${String(number)} `}${url}, ${merged ? 'merged' : 'no merge recorded'}`;

/**
 * The facts under the item's name: its end, its pull request, its merge, its work order, what it
 * depends on, the branch it lands on and the run config it carries.
 */
function itemFactLines(read: WindowItem): string[] {
  const lines: string[] = [];
  if (read.ended !== null)
    lines.push(
      `Ended ${minute(read.ended.at)}${answererText(read.ended.by, read.ended.byProof)} via ${read.ended.via}: ${read.ended.reason}`
    );
  if (read.degraded.some(report => report.reason === 'end_unreadable'))
    lines.push('The end recorded on this item could not be read.');
  if (read.pullRequest !== null) lines.push(`Pull request: ${pullRequestText(read.pullRequest)}`);
  if (read.merged !== null) lines.push(`Merged ${minute(read.merged.at)}: ${read.merged.change}`);
  if (read.degraded.some(report => report.reason === 'merge_unreadable'))
    lines.push('The merge recorded on this item could not be read.');
  lines.push(...workOrderLines(read), ...dependsOnLines(read));
  if (read.landing !== null)
    lines.push(`Lands on: ${read.landing.branch} (${landingSourceText(read.landing)})`);
  if (read.runConfig !== null) lines.push(`Run config: ${runConfigText(read.runConfig)}`);
  if (read.priority !== null) lines.push(`Priority: ${prioritySourceText(read.priority)}`);
  if (read.holds.length > 0)
    lines.push(`Held: new starts wait for ${read.holds.map(describeHoldRead).join('; ')}`);
  for (const report of read.degraded)
    if (report.reason === 'landing_unresolved') lines.push(`Lands on: unknown. ${report.message}`);
    else if (report.reason === 'run_config_unreadable')
      lines.push(
        'Run config: unknown. Its record does not read, so a start on the item is refused; set it again with `archon workflow config`.'
      );
  return lines;
}

/**
 * The item read as lines a terminal prints, each section saying `none` when empty.
 * `served` are the hosts this install drains (`installHosts`), which decide what a waiting
 * start is told admits it.
 */
export function itemReadLines(read: ItemRead | WindowItem, served: ReadonlySet<string>): string[] {
  const title = read.item.title == null ? '' : `: ${read.item.title}`;
  const lines = [
    `Item ${read.item.key} (${projectLabel(read.item.projectKey, read.project)})${title}`,
    ...itemFactLines(read),
    ...('spend' in read ? spendLines(read.spend, 'item') : []),
  ];
  lines.push('', 'Runs:');
  if (read.runs.length === 0) lines.push('  none');
  for (const run of read.runs) lines.push(...runLines(run, read.questions));
  lines.push(...startSectionLines(read, served));
  lines.push('', 'Links:');
  // Active links first; an ended one stays readable below them.
  const active = read.links.filter(link => link.ended === null);
  const ended = read.links.filter(link => link.ended !== null);
  if (read.links.length === 0) lines.push('  none');
  for (const link of [...active, ...ended]) lines.push(linkLine(link));
  const links = read.degraded.flatMap(report => ('linkId' in report ? [report.linkId] : []));
  if (links.length > 0)
    lines.push(
      `  ${String(links.length)} link(s) of this item could not be read: ${links.join(', ')}`
    );
  lines.push('', 'Waiting for:', ...waitLines(read));
  lines.push('', 'Open questions:');
  if (read.questions.length === 0) lines.push('  none');
  for (const question of read.questions) lines.push(...attentionItemLines(question, 'brief'));
  const runs = read.degraded.flatMap(report => ('runId' in report ? [report.runId] : []));
  if (runs.length > 0)
    lines.push(
      `  ${String(runs.length)} run(s) in this item could not be read: ${runs.join(', ')}`
    );
  lines.push('', 'Answers:');
  if (read.answers.length === 0) lines.push('  none');
  for (const answer of read.answers) lines.push(answerLine(answer));
  const rulings = read.degraded.flatMap(report => ('rulingId' in report ? [report.rulingId] : []));
  if (rulings.length > 0)
    lines.push(
      `  ${String(rulings.length)} ruling(s) on this item could not be read: ${rulings.join(', ')}`
    );
  return lines;
}

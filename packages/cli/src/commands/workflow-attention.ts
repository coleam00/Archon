import type { AttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { CliReaders } from '../utils/command-host';
import type { AttentionWatch } from '@archon/workflows/engine-port';
import { WorkflowEventCursorError, workflowEventCursor } from '@archon/workflows/store';
import { attentionWatchReader, type AttentionWatchLevel } from '@archon/workflows/attention-needs';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import { resolveCodebaseForPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  projectRefForCodebase,
  operatorAttentionQueue,
  type RegisteredProjectRef,
} from '@archon/core/operations/attention-queue';
import { resolveTargetProject } from '@archon/core/operations/run-target';
import {
  countAttentionQueue,
  countAttentionWaitStarts,
  type AttentionQueueCounts,
} from '@archon/workflows/attention-counts';
import {
  readAttentionList,
  readAttentionQueueItem,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import {
  parseAttentionQueueRequest,
  type AttentionQueueScope,
} from '@archon/workflows/attention-query';
import { resolveMetricsWindow } from '@archon/workflows/metrics';
import { countWorkflowNotices, listWorkflowNotices } from '@archon/workflows/workflow-notice';
import { claimHolderText } from '@archon/workflows/schemas/attention-claim';
import { writeJsonLine, writeStderr, writeStdout } from '../utils/stdout';
import { onStdoutReaderGone } from '../utils/stdout-reader';
import {
  describeHold,
  describeHoldScope,
  type HoldAllow,
  type Holds,
  type HoldScope,
} from '@archon/workflows/schemas/hold';
import {
  attentionItemLines,
  attentionListBlocks,
  attentionStreamText,
  noticeText,
  watchStartText,
} from './workflow-attention-text';
import {
  getLog,
  inheritedWorkflowCodebase,
  resolveRunIdArg,
  RunIdRefusedError,
} from './workflow-shared';
import { CommandRefused, refused } from '../utils/print-refusal';
import { COMMAND_EXITS, type CommandExit, type PlainExit } from '../utils/exit-codes';
import { attentionProject, scopedToCwdProject } from './cwd-project-scope';
import { missingRunRefusal } from './run-target';

export interface WorkflowAttentionOptions {
  json?: boolean;
  project?: string;
  all?: boolean;
  /** `k=v` filters; every one must match. */
  labels: readonly string[];
  sort?: string;
  countBy?: string;
  /**
   * With `countBy`: count the attention waits opened since this duration ago or ISO time,
   * answered or still open, from events, in place of the items open now.
   */
  since?: string;
  /** Stream every change in scope instead of reading the queue once. */
  watch?: boolean;
  /**
   * With `watch`: write every line of the sync protocol, for a program that keeps an open
   * set. Without it the watch writes only the lines someone has to act on.
   */
  protocol?: boolean;
  /**
   * With `watch`: also write what happened to work that nobody has to act on: a run that
   * completed or resumed, and the notices runs emit. With `since` and no `watch`: list
   * the notices emitted in that window, or count them with `countBy`.
   */
  notices?: boolean;
  /** With `watch` and `protocol`: replay readable feed events strictly after this cursor. */
  after?: string;
}

type AttentionQueueRequest = ReturnType<typeof parseAttentionQueueRequest>;

/**
 * `workflow attention` skips the CLI's project gate, so `cwd` is the raw working
 * directory, not its project root. Resolve its codebase the way the gate does, so a
 * short run id still matches from a project subdirectory.
 */
export async function resolveAttentionRunId(
  host: CliReaders,
  runId: string,
  cwd: string
): Promise<string> {
  const { codebase } = await resolveCodebaseForPath(cwd, host.records.codebases);
  return resolveRunIdArg(host, runId, undefined, 'pass-through', codebase?.id);
}

async function requestedProject(host: CliReaders, spec: string): Promise<RegisteredProjectRef> {
  const resolved = await resolveTargetProject(host.records.codebases, spec);
  if (!resolved.ok)
    throw refused('workflow attention', resolved.refusal, { beside: { action: 'attention' } });
  return resolved.project;
}

/** The scope of a read, and whether it is the install only because `cwd` is in no project. */
interface ResolvedAttentionScope {
  scope: AttentionQueueScope;
  scopeFallback: boolean;
}

const SCOPE_FALLBACK_NOTE = '(not a registered project — showing the whole install)';

/**
 * Chat scope takes precedence over the CLI's explicit or working-directory scope. A working
 * directory in no registered project reads the whole install, as `workflow runs` and
 * `workflow status` do: its own empty list would read as nothing to do.
 */
export async function attentionScope(
  host: CliReaders,
  cwd: string,
  opts: Pick<WorkflowAttentionOptions, 'project' | 'all'>
): Promise<ResolvedAttentionScope> {
  const inherited = await inheritedWorkflowCodebase(host, opts.all);
  if (inherited) {
    const project = projectRefForCodebase(inherited);
    if (opts.project !== undefined) {
      const requested = await requestedProject(host, opts.project);
      if (requested.codebaseId !== inherited.id) {
        throw new Error('--project cannot override the selected chat project.');
      }
    }
    return { scope: { kind: 'project', project }, scopeFallback: false };
  }
  if (opts.all) return { scope: { kind: 'all' }, scopeFallback: false };
  const scoped: { project?: string } = { project: opts.project };
  const { project } = await scopedToCwdProject(host, cwd, scoped, attentionProject);
  if (project === undefined) return { scope: { kind: 'all' }, scopeFallback: true };
  return {
    scope: { kind: 'project', project: await requestedProject(host, project) },
    scopeFallback: false,
  };
}

/** How long a stopped watch waits for the read in flight. */
const WATCH_STOP_LIMIT_MS = 5000;

/**
 * `workflow attention --watch`: stream the queue until a signal or a closed stdout. By
 * default it writes only the lines someone has to act on; `--notices` adds what happened
 * to work nobody has to act on; `--protocol` writes every line, for a program that keeps
 * an open set (`attentionWatchReader`). In text each is one line that starts with its `needs`,
 * which every JSON line carries too. Exit 0 on a signal or closed stdout, 1 on other output
 * failures, and 4 on an `error` line: the stream's cursor (from `--after`, or the tail's own
 * position) is not one this install's store can read, so the fix is to rerun without it.
 * Read-only: stopping the stream affects no run.
 */
export async function workflowAttentionWatch(
  host: CliReaders,
  cwd: string,
  opts: WorkflowAttentionOptions,
  labels: AttentionQueueRequest['labels']
): Promise<CommandExit<'workflow attention'>> {
  const { scope, scopeFallback } = await attentionScope(host, cwd, opts);
  // On stderr in every form, since stdout is the stream and a quiet one may never write a line.
  if (scopeFallback) await writeStderr(`${SCOPE_FALLBACK_NOTE}\n`);
  let exitCode: CommandExit<'workflow attention'> = 0;
  let stopLimit: ReturnType<typeof setTimeout> | undefined;
  let resolveStopped!: () => void;
  const stopped = new Promise<void>(resolve => {
    resolveStopped = resolve;
  });
  const stop = (): void => {
    // A read that never returns would hold the start, the close and the database's own close.
    // The watch only reads, so ending the process in the middle of one loses nothing.
    stopLimit ??= setTimeout(() => process.exit(exitCode), WATCH_STOP_LIMIT_MS);
    resolveStopped();
  };
  const level: AttentionWatchLevel = opts.protocol
    ? 'protocol'
    : opts.notices
      ? 'notices'
      : 'quiet';
  const read = attentionWatchReader(level, { resumed: opts.after !== undefined });
  const write = (unclassified: AttentionStreamLine): Promise<void> => {
    const line = read(unclassified);
    if (line === undefined)
      // Whoever starts a text watch below the protocol is told it runs, off the stream itself.
      return unclassified.type === 'ready' && !opts.json
        ? writeStderr(`${watchStartText(scope)}\n`)
        : Promise.resolve();
    if (opts.json) return writeStdout(`${JSON.stringify(line)}\n`);
    if (line.type === 'error')
      return writeStderr(
        'The stream cursor is not one this install can read. Rerun without --after: the stream starts from the open set.\n'
      );
    if (line.type === 'ready') return writeStdout(`${watchStartText(scope)}\n`);
    const text = attentionStreamText(line);
    return text === undefined ? Promise.resolve() : writeStdout(`${text}\n`);
  };
  const listener = async (line: AttentionStreamLine): Promise<void> => {
    if (line.type === 'error') {
      exitCode = COMMAND_EXITS['workflow attention'].unreadableCursor.code;
      stop();
    }
    try {
      await write(line);
    } catch (error) {
      stop();
      if (error instanceof Error && 'code' in error && error.code === 'EPIPE') {
        getLog().debug({ err: error }, 'cli.workflow_attention_watch_stdout_closed');
        return;
      }
      exitCode = 1;
      getLog().error({ err: error as Error }, 'cli.workflow_attention_watch_write_failed');
      throw error;
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // A failed write also emits on the stream itself, after the write's own rejection that the
  // listener handles; unheard, that event ends the process as an uncaught error.
  process.stdout.on('error', stop);
  const stopReaderCheck = onStdoutReaderGone(stop);
  try {
    let watch: AttentionWatch;
    try {
      watch = await host.engine.watchAttention(listener, {
        scope,
        labels,
        ...(opts.after === undefined ? {} : { after: workflowEventCursor(opts.after) }),
      });
    } catch (error) {
      if (!(error instanceof WorkflowEventCursorError)) throw error;
      await listener({ type: 'error', error: 'cursor_invalid' });
      return exitCode;
    }
    await stopped;
    await watch.close();
    return exitCode;
  } finally {
    clearTimeout(stopLimit);
    stopReaderCheck();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.stdout.off('error', stop);
  }
}

type AttentionPlan =
  | { kind: 'watch'; labels: AttentionQueueRequest['labels'] }
  | { kind: 'run'; runId: string }
  | {
      kind: 'queue';
      labels: AttentionQueueRequest['labels'];
      order: AttentionQueueRequest['order'];
      countBy: AttentionQueueRequest['countBy'];
      since: Date | undefined;
    };

/** Check every option that needs no store read, before the read's try block. */
function planAttentionOptions(
  runId: string | undefined,
  opts: WorkflowAttentionOptions
): AttentionPlan {
  rejectConflictingAttentionOptions(runId, opts);
  if (opts.watch) {
    const { labels } = parseAttentionQueueRequest(opts);
    return { kind: 'watch', labels };
  }
  if (runId !== undefined) return { kind: 'run', runId };
  const { labels, order, countBy } = parseAttentionQueueRequest(opts);
  const since =
    opts.since === undefined ? undefined : resolveMetricsWindow({ since: opts.since }).since;
  if (opts.notices && since !== undefined && countBy?.by === 'answerer')
    throw new Error('A notice has no answerer to count by');
  return { kind: 'queue', labels, order, countBy, since };
}

/**
 * The attention queue as typed JSON for answerers outside Archon: the items in scope,
 * how many fall under each project or label value, or the one item a run stands for.
 * Read-only; answering goes through `answer`.
 */
export async function workflowAttentionCommand(
  host: CliReaders,
  cwd: string,
  runId: string | undefined,
  opts: WorkflowAttentionOptions
): Promise<CommandExit<'workflow attention'>> {
  let plan: AttentionPlan;
  try {
    plan = planAttentionOptions(runId, opts);
  } catch (error) {
    return attentionOptionFailure(error, runId, opts.json);
  }
  try {
    if (plan.kind === 'watch') return await workflowAttentionWatch(host, cwd, opts, plan.labels);
    // A CLI process wakes no runs, and cannot know whether a server runs `--no-wake`.
    const source = operatorAttentionQueue(host.deps.store, host.records.isolation, 'wakes_none');
    if (plan.kind === 'run')
      return await attentionRunCommand(host, cwd, source, plan.runId, opts.json);

    const scoped = await attentionScope(host, cwd, opts);
    const { scope } = scoped;
    if (scoped.scopeFallback && !opts.json) console.log(SCOPE_FALLBACK_NOTE);
    if (opts.notices && plan.since !== undefined)
      return await noticesCommand(host, scoped, plan.labels, plan.countBy, plan.since, opts.json);
    if (plan.since !== undefined && plan.countBy !== undefined) {
      return await renderAttentionCounts(
        await countAttentionWaitStarts(
          { store: host.deps.store },
          { scope, labels: plan.labels, countBy: plan.countBy, since: plan.since }
        ),
        scoped,
        opts.json,
        [],
        'No attention waits opened in that window.'
      );
    }
    const { items, degraded } = await readAttentionList(source, {
      scope,
      labels: plan.labels,
      order: plan.order,
    });
    if (plan.countBy !== undefined)
      return await renderAttentionCounts(
        countAttentionQueue(items, { scope, labels: plan.labels, countBy: plan.countBy }),
        scoped,
        opts.json,
        degraded
      );
    return await renderAttentionItems(
      items,
      scoped,
      opts.json,
      degraded,
      scopedHolds(await host.deps.store.listHolds(), scope)
    );
  } catch (error) {
    return attentionCommandFailure(error, runId, opts.json);
  }
}

/** A flag that only shapes another flag's mode is refused without it. */
function rejectFlagsWithoutTheirMode(opts: WorkflowAttentionOptions): void {
  const needs = (flag: string, mode: string): never => {
    throw new Error(`workflow attention ${flag} needs ${mode}`);
  };
  if (opts.protocol && !opts.watch) needs('--protocol', '--watch');
  if (opts.notices && !opts.watch && opts.since === undefined)
    needs('--notices', '--watch, or --since to list the notices of a window');
  if (opts.notices && opts.protocol)
    throw new Error('workflow attention --watch takes --notices or --protocol, not both');
  if (opts.after !== undefined && !opts.protocol) needs('--after', '--wait, or --watch --protocol');
  if (opts.after === '') throw new Error('--after needs a cursor from an earlier line');
  if (opts.since !== undefined && opts.countBy === undefined && !opts.notices)
    needs('--since', '--count-by or --notices');
}

/**
 * `workflow attention --notices --since <window>`: the notices runs emitted in the window,
 * oldest first, or how many fall under each project or label value.
 */
async function noticesCommand(
  host: CliReaders,
  scoped: ResolvedAttentionScope,
  labels: AttentionQueueItem['labels'],
  countBy: ReturnType<typeof parseAttentionQueueRequest>['countBy'],
  since: Date,
  json: boolean | undefined
): Promise<PlainExit> {
  const { scope } = scoped;
  const source = { store: host.deps.store };
  if (countBy !== undefined) {
    return await renderAttentionCounts(
      await countWorkflowNotices(source, { scope, labels, since, countBy }),
      scoped,
      json,
      [],
      'No notices in that window.'
    );
  }
  const notices = await listWorkflowNotices(source, { scope, labels, since });
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'attention',
      ...scoped,
      since: since.toISOString(),
      notices,
    });
    return 0;
  }
  for (const notice of notices) console.log(noticeText(notice));
  if (notices.length === 0) console.log('No notices in that window.');
  return 0;
}

function rejectConflictingAttentionOptions(
  runId: string | undefined,
  opts: WorkflowAttentionOptions
): void {
  rejectFlagsWithoutTheirMode(opts);
  const shaped = opts.sort !== undefined || opts.countBy !== undefined;
  if (opts.notices && !opts.watch && (runId !== undefined || opts.sort !== undefined))
    throw new Error('workflow attention --notices --since takes no run id or --sort');
  // The flags `--watch` does not read are refused before dispatch (`modeOf`).
  if (opts.watch && runId !== undefined)
    throw new Error('workflow attention --watch takes no run id');
  const scoped = opts.project !== undefined || opts.all || opts.labels.length > 0;
  if (runId !== undefined && (scoped || shaped))
    throw new Error(
      'workflow attention <run-id> takes no --project, --all, --label, --sort or --count-by'
    );
}

/** `workflow attention <run-id>`: the one item the run stands for, null when it needs none. */
async function attentionRunCommand(
  host: CliReaders,
  cwd: string,
  source: AttentionQueueSource,
  runId: string,
  json: boolean | undefined
): Promise<PlainExit> {
  const resolvedId = await resolveAttentionRunId(host, runId, cwd);
  const item = await readAttentionQueueItem(source, resolvedId);
  if (item === undefined) {
    const refusal = missingRunRefusal(runId, {});
    throw refused('workflow attention', refusal, {
      beside: { runId, action: 'attention' },
      text: refusal.message,
      to: 'stdout',
    });
  }
  if (json) await writeJsonLine({ ok: true, action: 'attention', runId: resolvedId, item });
  else if (item === null) console.log(`Run ${resolvedId} needs no attention now.`);
  else for (const line of attentionItemLines(item, 'full')) console.log(line);
  return 0;
}

function printAttentionDegraded(reports: readonly AttentionDegraded[]): void {
  for (const report of reports) {
    console.log(
      `Attention coverage incomplete: ${report.runId === undefined ? 'a paused run' : `run ${report.runId}`} could not be read. Check operator logs, repair the stored run, then read again.`
    );
  }
}

async function renderAttentionCounts(
  counts: AttentionQueueCounts,
  scoped: ResolvedAttentionScope,
  json: boolean | undefined,
  degraded: AttentionDegraded[],
  none = 'Nothing needs attention.'
): Promise<PlainExit> {
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'attention',
      ...scoped,
      counts,
      ...(degraded.length === 0 ? {} : { degraded }),
    });
    return 0;
  }
  printAttentionDegraded(degraded);
  const rows = attentionCountRows(counts);
  for (const [entry, name] of rows)
    console.log(
      `  ${String(entry.count).padStart(4)}  ${name}${recommendationText(entry.recommendations)}`
    );
  if (rows.length === 0)
    console.log(
      degraded.length === 0
        ? none
        : 'Nothing readable that matches needs attention; counts are incomplete.'
    );
  return 0;
}

type AttentionCountEntry = AttentionQueueCounts['counts'][number];

/** Each group of a count with the name it prints under. */
function attentionCountRows(counts: AttentionQueueCounts): [AttentionCountEntry, string][] {
  switch (counts.by) {
    case 'project':
      return counts.counts.map(entry => [entry, entry.project?.name ?? '(no project)']);
    case 'label':
      return counts.counts.map(entry => [entry, entry.value ?? `(no '${counts.key}' label)`]);
    case 'answerer':
      return counts.counts.map(entry => [
        entry,
        entry.answeredBy === null
          ? '(open, or answerer not recorded)'
          : // A count groups answers by name, not by how the name was established.
            claimHolderText(entry.answeredBy, null),
      ]);
  }
}

/** How a group's recommendations fared; empty when the count is of open items or none carried one. */
function recommendationText(totals: AttentionCountEntry['recommendations']): string {
  if (totals === undefined || totals.asked === 0) return '';
  return `  (${String(totals.asked)} with a recommendation: ${String(totals.answered)} answered, ${String(totals.followed)} as recommended)`;
}

/**
 * The holds and allows that bear on `scope`: every one for the install, else the install hold,
 * the run holds (a held run's resource slot can keep any project's starts), and those on the
 * project or its items. A hold is not an attention item, since it asks no question; it is
 * listed beside them so an operator reading the queue sees what keeps work out.
 */
function scopedHolds(holds: Holds, scope: AttentionQueueScope): Holds {
  if (scope.kind === 'all') return holds;
  const inScope = (target: HoldScope | HoldAllow['target']) =>
    target.scope === 'install' ||
    target.scope === 'run' ||
    (target.scope === 'project' ? target.projectKey : target.item.projectKey) === scope.project.key;
  return {
    holds: holds.holds.filter(hold => inScope(hold.target)),
    allows: holds.allows.filter(allow => inScope(allow.target)),
  };
}

async function renderAttentionItems(
  selected: AttentionQueueItem[],
  scoped: ResolvedAttentionScope,
  json: boolean | undefined,
  degraded: AttentionDegraded[],
  holds: Holds
): Promise<PlainExit> {
  if (json) {
    await writeJsonLine({
      ok: true,
      action: 'attention',
      ...scoped,
      items: selected,
      holds: holds.holds,
      allows: holds.allows,
      ...(degraded.length === 0 ? {} : { degraded }),
    });
    return 0;
  }
  printAttentionDegraded(degraded);
  for (const hold of holds.holds) console.log(`Held: ${describeHold(hold)}`);
  for (const allow of holds.allows)
    console.log(
      `Allowed: ${describeHoldScope(allow.target)} through ${describeHold(allow.excepts)}`
    );
  const { scope } = scoped;
  const where = scope.kind === 'all' ? 'this install' : `project ${scope.project.name}`;
  if (selected.length === 0) {
    console.log(
      degraded.length === 0
        ? `Nothing needs attention in ${where}.`
        : `Nothing readable that matches needs attention in ${where}; coverage is incomplete.`
    );
    return 0;
  }
  const blocks = attentionListBlocks(selected);
  console.log(`\n${String(blocks.length)} item(s) need attention in ${where}:\n`);
  for (const block of blocks) {
    for (const line of block) console.log(line);
    console.log('');
  }
  return 0;
}

async function writeAttentionFailureJson(
  runId: string | undefined,
  message: string
): Promise<PlainExit> {
  await writeJsonLine({
    ok: false,
    ...(runId ? { runId } : {}),
    action: 'attention',
    error: message,
  });
  return 1;
}

async function attentionOptionFailure(
  error: unknown,
  runId: string | undefined,
  json: boolean | undefined
): Promise<PlainExit> {
  if (!json) throw error;
  return writeAttentionFailureJson(runId, (error as Error).message);
}

async function attentionCommandFailure(
  error: unknown,
  runId: string | undefined,
  json: boolean | undefined
): Promise<PlainExit> {
  if (error instanceof CommandRefused) throw error;
  if (error instanceof RunIdRefusedError)
    throw refused('workflow attention', error.refusal, {
      beside: { runId, action: 'attention' },
      text: `Error: Failed to read the attention queue: ${error.message}`,
    });
  const err = error as Error;
  getLog().error({ err, runId }, 'cli.workflow_attention_failed');
  if (!json) throw new Error(`Failed to read the attention queue: ${err.message}`, { cause: err });
  return writeAttentionFailureJson(runId, err.message);
}

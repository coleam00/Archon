import { tellOperator } from '@archon/paths/operator-warning';
import { formatDuration } from '@archon/paths/duration';
import { eventWaitLine } from './event-wait-text';
import { toolCallDisplayName } from '@archon/provider-contract';
import {
  describeProviderSlotWait,
  providerSlotWaitEventDataSchema,
  describeOperatorMessage,
  describeStallMessage,
  operatorMessageEventDataSchema,
  stallMessageEventDataSchema,
  type WorkflowEventRow,
} from '@archon/workflows/schemas/workflow-event';
import { providerEventEnvelopeSchema } from '@archon/workflows/schemas/provider-event';
import type { WorkflowEmitterEvent } from '@archon/workflows/event-emitter';
import type { NodeExecutionMetadata } from '@archon/workflows/schemas/node-execution';
import { readNodeEmitterEvent } from '@archon/workflows/node-event-write';
import type { CliReaders } from '../utils/command-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { readRefusalsOf } from '@archon/core/workflows/run-facts';
import type { WorkflowRunSubscription } from '@archon/workflows/engine-port';
import { deadlineWaitCursor, resumeCursorMatches } from '@archon/workflows/store';
import type { ResolvedWorkflow, WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import type { CLIAdapter } from '../adapters/cli-adapter';
import { WorkflowRunFailedError } from '../utils/exit-codes';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { runStopRecordLines } from '@archon/workflows/attention-text';
import { pauseAnswer, queueItemPause } from '@archon/workflows/pause-answer';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import { formatSkipCause } from './workflow-node-summaries';
import { runNeeds } from './workflow-run-needs';
import { getLog, NAME_ITEM_HINT } from './workflow-shared';
import { pendingDurableWait, type PendingWaitContinuation } from './workflow-wait-continuation';

/**
 * Tool calls this subscription saw start and not yet close, keyed by attempt and call id,
 * so a completion line can name its tool and duration. One per run subscription.
 */
export type OpenToolCalls = Map<string, { name: string; observedAt: string }>;

/**
 * The wording of a node's progress lines. A foreground run renders them from persisted
 * event rows and `workflow logs --format text` from transcript rows; both call these so
 * the lines are worded alike. The label differs: the foreground names a command node by
 * its command, the transcript by its node id, which is all its failure and skip rows record.
 */
export const nodeLine = {
  started: (name: string, detail = ''): string => `[${name}] Started${detail}`,
  completed: (name: string, durationMs?: number): string =>
    `[${name}] Completed${durationMs === undefined ? '' : ` (${formatDuration(durationMs)})`}`,
  // The recorded failure kind is the name a `retry.on_error` policy targets, so it is shown.
  failed: (name: string, error: string, execution?: NodeExecutionMetadata): string => {
    // A transcript row is unvalidated JSON, so a row without a lifecycle prints no kind.
    const lifecycle = execution?.lifecycle as NodeExecutionMetadata['lifecycle'] | undefined;
    const kind = lifecycle?.status === 'failed' ? lifecycle.failureKind : undefined;
    return `[${name}] Failed${kind === undefined ? '' : ` (${kind})`}: ${error}`;
  },
  skipped: (name: string, why: string): string => `[${name}] Skipped (${why})`,
};

function nodeEventLine(event: WorkflowEmitterEvent): string | undefined {
  switch (event.type) {
    case 'node_started': {
      let suffix = '';
      if (event.provider !== undefined && event.model !== undefined) {
        const tierPart = event.tier !== undefined ? ` ← ${event.tier}` : '';
        suffix = `  (${event.provider}/${event.model}${tierPart})`;
      }
      return nodeLine.started(event.nodeName, suffix);
    }
    case 'node_completed':
      return nodeLine.completed(event.nodeName, event.duration);
    case 'node_failed':
      return nodeLine.failed(event.nodeName, event.error, event.execution);
    case 'node_skipped':
      return nodeLine.skipped(event.nodeName, formatSkipCause(event.cause));
    case 'node_skipped_prior_success':
      return nodeLine.skipped(event.nodeName, 'prior_success');
    default:
      return undefined;
  }
}

/** What a `stall_message` row says: the engine's message to a stalled session, or why there was none. */
export function stallMessageLine(row: WorkflowEventRow): string | undefined {
  // A row another build wrote and this one cannot read is skipped, as provider rows are.
  const parsed = stallMessageEventDataSchema.safeParse(row.data);
  if (!parsed.success) return undefined;
  return describeStallMessage(row.step_name ?? '?', row.workflow_run_id, parsed.data);
}

function containerLine(phase: string, data: Record<string, unknown>): string {
  const id = typeof data.containerId === 'string' ? data.containerId : '';
  const idPart = id ? ` ${id.slice(0, 12)}` : '';
  return `[container] ${phase}${idPart}`;
}

function toolLine(row: WorkflowEventRow, openToolCalls: OpenToolCalls): string | undefined {
  // A row this build cannot read (another build's provider events) is skipped, as the
  // transcript reader does; a throw here would only log once per row.
  const parsed = providerEventEnvelopeSchema.safeParse(row.data);
  if (!parsed.success) return undefined;
  const envelope = parsed.data;
  const providerEvent = envelope.event;
  // A call id is unique within its attempt; parallel nodes can repeat one.
  const callKey = JSON.stringify([
    envelope.attemptId,
    'toolCallId' in providerEvent ? providerEvent.toolCallId : '',
  ]);
  if (providerEvent.type === 'tool_call') {
    const name = toolCallDisplayName(providerEvent);
    openToolCalls.set(callKey, { name, observedAt: envelope.observedAt });
    return `[${row.step_name}] tool: ${name} (started, ${providerEvent.toolCallId})`;
  }
  if (providerEvent.type !== 'tool_call_update') return undefined;
  const started = openToolCalls.get(callKey);
  openToolCalls.delete(callKey);
  const duration =
    started === undefined
      ? ''
      : `${String(Date.parse(envelope.observedAt) - Date.parse(started.observedAt))}ms, `;
  const exitCode =
    providerEvent.exitCode !== undefined ? `, exit ${String(providerEvent.exitCode)}` : '';
  // A refusal names why the call was denied when the provider gave a reason; an ordinary
  // failure keeps the line it always printed.
  const reason =
    providerEvent.refused === true &&
    providerEvent.output !== undefined &&
    providerEvent.output !== ''
      ? `: ${providerEvent.output}`
      : '';
  return `[${row.step_name}] tool: ${started?.name ?? providerEvent.toolCallId} (${duration}${providerEvent.toolCallId}, ${providerEvent.refused === true ? 'refused' : providerEvent.status}${exitCode})${reason}`;
}

/** The progress line a persisted workflow event renders as, if any. */
export function workflowEventLine(
  row: WorkflowEventRow,
  verbose: boolean,
  openToolCalls: OpenToolCalls
): string | undefined {
  const nodeEvent = readNodeEmitterEvent(row);
  if (nodeEvent !== undefined) return nodeEventLine(nodeEvent);
  switch (row.event_type) {
    case 'workflow_started':
      return typeof row.data.transcriptPath === 'string'
        ? `[workflow] Transcript: ${row.data.transcriptPath}`
        : undefined;
    case 'pause_notice_undelivered':
      return `[${row.step_name}] Pause notice not delivered; the run is still waiting`;
    case 'container_created':
    case 'container_stopped':
    case 'container_resumed':
    case 'container_destroyed':
      return containerLine(row.event_type.slice('container_'.length), row.data);
    case 'writeback_requested':
    case 'writeback_applied':
    case 'writeback_discarded':
      return containerLine(row.event_type, row.data);
    case 'provider_event':
      return verbose ? toolLine(row, openToolCalls) : undefined;
    case 'stall_message':
      return stallMessageLine(row);
    case 'operator_message': {
      const parsed = operatorMessageEventDataSchema.safeParse(row.data);
      if (!parsed.success) return undefined;
      const line = describeOperatorMessage(row.step_name ?? '?', parsed.data);
      // The text is shown once, when it is recorded; the outcome names the same message.
      return parsed.data.state === 'requested' ? `${line}: ${parsed.data.text}` : line;
    }
    case 'provider_slot_wait': {
      const parsed = providerSlotWaitEventDataSchema.safeParse(row.data);
      return parsed.success
        ? describeProviderSlotWait(row.step_name ?? '?', parsed.data)
        : undefined;
    }
    default:
      // Workflow-level, loop, artifact, and cancelled events are intentionally not rendered.
      return undefined;
  }
}

/**
 * Print the run's progress lines, its sub-runs' included, from its committed rows. Returns what
 * prints the rows left once the run settled and stops. Neither can fail the run.
 */
export async function showRunProgress(
  host: Pick<WorkflowHost, 'engine'>,
  runId: string
): Promise<() => Promise<void>> {
  const openToolCalls: OpenToolCalls = new Map();
  let progress: WorkflowRunSubscription;
  try {
    progress = await host.engine.subscribe(runId, ({ event }) => {
      const line = workflowEventLine(event, false, openToolCalls);
      if (line !== undefined) process.stderr.write(`${line}\n`);
    });
  } catch (error) {
    getLog().warn({ err: error as Error, runId }, 'cli.workflow_progress_subscribe_failed');
    process.stderr.write(`[workflow] Progress output unavailable: ${(error as Error).message}\n`);
    return async () => undefined;
  }
  return () =>
    progress.close().catch((error: unknown) => {
      getLog().warn({ err: error as Error, runId }, 'cli.workflow_progress_drain_failed');
      process.stderr.write(
        `[workflow] Progress output may be incomplete: ${(error as Error).message}\n`
      );
    });
}

/** What a settled foreground run reports, and where. */
export interface RunResultPresentation {
  host: CliReaders;
  workflow: ResolvedWorkflow;
  result: WorkflowExecutionResult;
  adapter: CLIAdapter;
  conversationId: string;
  detachedProcessOwner: boolean;
}

/**
 * Report a settled run: its pause, its end by its own `cancel:` node, its completion with
 * a result card, or its failure, which throws. Returns the continuation when the run
 * paused on a wait whose deadline this process owns.
 */
export async function presentRunResult(
  input: RunResultPresentation
): Promise<PendingWaitContinuation | undefined> {
  const { host, workflow, result, adapter, conversationId, detachedProcessOwner } = input;
  if ('handedOff' in result) return presentHandoff(result, detachedProcessOwner);
  const run = await readRunForPresentation(host, result);

  // Check result and exit appropriately
  if ('paused' in result) {
    // A durable wait with a deadline (time, event or usage limit) is this process's own
    // cursor to wake; an `attention` pause stays with whoever answers it, or with the
    // wake pass that expires it.
    if (result.waitCursor !== undefined) {
      return presentDurableWait(host, result.workflowRunId, result.waitCursor);
    }
    // A paused run has no outcome: it is written only when the run completes.
    if (result.byOperator)
      console.log(
        `\nWorkflow paused by an operator. Resume: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', result.workflowRunId)}`
      );
    else await printPausedRun(host, run, result.workflowRunId);
  } else if ('cancelledByNode' in result) {
    console.log(`\n${cancelledByNodeLabel(result.cancelledByNode)}`);
    await printRunUsage(host, run);
  } else if (result.success) {
    // Surface workflow result to Web UI as a result card (as a chat-started run's result
    // card does, in core's workflows/run-result-message.ts).
    // Paused workflows are handled in the branch above and intentionally do not get a result card.
    if ('summary' in result && result.summary) {
      await sendResultCard(
        adapter,
        conversationId,
        workflow.name,
        result.workflowRunId,
        result.summary
      );
    }
    if (!printRunFacts(workflow, run, '\nWorkflow finished.')) {
      console.log('\nWorkflow completed successfully.');
    }
    await printRefusedStart(host, run);
    await printRunUsage(host, run);
  } else {
    await printRefusedStart(host, run);
    await printRunUsage(host, run);
    throw new WorkflowRunFailedError(failureReason(result), detachedProcessOwner);
  }
  return undefined;
}

async function printPausedRun(
  host: CliReaders,
  run: WorkflowRun | null,
  runId: string
): Promise<void> {
  const needs = run === null ? undefined : await runNeeds(host, run);
  // Answers printed here name the pause this launch showed by its ref; a later one is refused.
  const lines =
    run === null || needs === undefined
      ? []
      : runNeedLines(CLI_WORKFLOW_SURFACE, run, needs, { subRuns: 'when_quiet' });
  if (lines.length === 0) {
    // An unavailable row or unclassified pause must not invent a question.
    const detail = run === null ? ' — persisted pause details unavailable' : '';
    console.log(`\nWorkflow paused${detail}. Inspect: archon workflow get ${runId}`);
    return;
  }
  console.log('\nWorkflow paused.');
  for (const line of lines) console.log(`  ${line}`);
  // The queue entry holds the full question and the commands pinned to this occurrence.
  for (const item of needs?.items ?? [])
    if (item.kind === 'ask')
      console.log(
        `  Read the full question: ${pauseAnswer(CLI_WORKFLOW_SURFACE, queueItemPause(item)).see}`
      );
}

/** Why the run failed, with this surface's way to name an item when that was refused. */
function failureReason(result: Extract<WorkflowExecutionResult, { success: false }>): string {
  return 'continuedItemRefused' in result ? `${result.error} ${NAME_ITEM_HINT}` : result.error;
}

function presentHandoff(
  result: Extract<WorkflowExecutionResult, { handedOff: true }>,
  detachedProcessOwner: boolean
): undefined {
  console.log(
    `\nWorkflow execution handed off. Observed status: ${result.observedStatus ?? 'run removed'}.`
  );
  if (!result.success) throw new WorkflowRunFailedError(result.error, detachedProcessOwner);
  return undefined;
}

async function readRunForPresentation(
  host: CliReaders,
  result: WorkflowExecutionResult
): Promise<WorkflowRun | null> {
  if (
    result.success &&
    'paused' in result &&
    (result.waitCursor !== undefined || result.byOperator)
  )
    return null;
  const { workflowRunId } = result;
  if (workflowRunId === undefined) return null;
  try {
    return await host.deps.store.getWorkflowRun(workflowRunId);
  } catch (error) {
    getLog().warn({ err: error as Error, workflowRunId }, 'cli.workflow_summary_lookup_failed');
    return null;
  }
}

/** The outcome a completed run declared, which only the completing write records. */
function printRunFacts(workflow: ResolvedWorkflow, run: WorkflowRun | null, lead: string): boolean {
  if (workflow.result?.outcome === undefined) return false;
  if (run === null) {
    console.log(
      `${lead}\n  Status: completed\n  Authored outcome: unavailable — failed to read persisted run`
    );
    return true;
  }
  if (run.completed_outcome === null) return false;
  console.log(`${lead}\n  Status: ${run.status}\n  Authored outcome: ${run.completed_outcome}`);
  return true;
}

/** One read, so a present run and its report cannot be paired wrongly. */
async function printRunUsage(host: CliReaders, run: WorkflowRun | null): Promise<void> {
  const lines =
    run === null
      ? ['  Usage: unavailable (persisted run unavailable)']
      : formatUsageReport(await readRunUsageReport(host.deps.store, run));
  for (const line of lines) console.log(line);
}

/**
 * The run ended, but a start its end caused was refused, or a trigger file that may bind its end
 * did not read: say so, from what the run records of them (`readRefusalsOf`). Here and in
 * `workflow get`, which `trigger fire` points to for a detached run. It never throws: the run's own
 * end is what the caller reports.
 */
export async function refusedStartLines(host: CliReaders, run: WorkflowRun): Promise<string[]> {
  let lines: string[];
  try {
    lines = runStopRecordLines(run.id, await readRefusalsOf(host.deps.store, run));
  } catch (error) {
    getLog().warn({ err: error as Error, runId: run.id }, 'cli.workflow_refused_starts_failed');
    tellOperator(
      `Could not read the refused starts that run ${run.id} caused: ${(error as Error).message}`
    );
    lines = [
      'Whether a start this failure caused was refused could not be read; `archon workflow attention --all` lists it if so.',
    ];
  }
  return lines.map(line => `  ${line}`);
}

export async function printRefusedStart(host: CliReaders, run: WorkflowRun | null): Promise<void> {
  if (run !== null) for (const line of await refusedStartLines(host, run)) console.log(line);
}

async function presentDurableWait(
  host: CliReaders,
  runId: string,
  waitCursor: ReturnType<typeof deadlineWaitCursor>
): Promise<PendingWaitContinuation | undefined> {
  const pausedRun = await host.deps.store.getWorkflowRun(runId);
  if (pausedRun === null || !resumeCursorMatches(pausedRun, waitCursor)) return;
  const wait = pendingDurableWait(pausedRun);
  if (wait === undefined) return;
  console.log(
    `\nWorkflow paused — waiting for '${wait.stepName}' until ${wait.cursor.resumeAt}; ` +
      'this process resumes the run when it comes due.'
  );
  const signal = eventWaitLine(pausedRun);
  if (signal !== undefined) console.log(signal);
  return { run: pausedRun, wait: { ...wait, cursor: waitCursor } };
}

async function sendResultCard(
  adapter: CLIAdapter,
  conversationId: string,
  workflowName: string,
  runId: string,
  summary: string
): Promise<void> {
  try {
    await adapter.sendMessage(conversationId, summary, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: { workflowName, runId },
    });
  } catch (surfaceError) {
    getLog().warn(
      { err: surfaceError as Error, conversationId },
      'cli.workflow_result_surface_failed'
    );
  }
}

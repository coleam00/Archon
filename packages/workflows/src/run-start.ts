/** What a run records and tells the user as it starts, once its paths and source are ready. */
import { relative } from 'path';
import * as archonPaths from '@archon/paths';
import { captureWorkflowInvoked, createLogger } from '@archon/paths';
import { formatDeprecationNotice } from './deprecation';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import { getWorkflowEventEmitter } from './event-emitter';
import type { ExecuteWorkflowOptions } from './executor';
import { logStartNotice, logWorkflowResume, logWorkflowStart } from './logger';
import { misnamedPackSettingsMessage } from './pack-settings';
import { sendCriticalMessage, type SendMessageContext } from './platform-messages';
import type { RunDispatch } from './run-dispatch';
import {
  isExecNode,
  isLoopGroupNode,
  isLoopNode,
  runMayPersistSessions,
  type ResolvedWorkflow,
  type WorkflowRun,
} from './schemas';
import { workflowTelemetryShape } from './telemetry-shape';
import { workflowNoticeDataSchema } from './workflow-notice';

/** Lazy-initialized logger, under the executor name these events have always carried. */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/**
 * Log, register and announce the run: the log file, the live `workflow_started` event,
 * anonymous telemetry, the durable start events, and the user's startup message.
 */
export async function announceRunStart(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  userMessage: string,
  opts: ExecuteWorkflowOptions,
  dispatch: RunDispatch,
  paths: { logDir: string; outputRoot: string }
): Promise<void> {
  const { issueContext } = opts;
  getLog().info(
    {
      workflowName: workflow.name,
      workflowRunId: workflowRun.id,
      hasIssueContext: !!issueContext,
      issueContextLength: issueContext?.length ?? 0,
    },
    'workflow_starting'
  );
  // `isContinuation`, not `priorCompletedNodes`: a failed child re-entered without a
  // resumable snapshot is still a resume of an existing run.
  if (dispatch.isContinuation) {
    await logWorkflowResume(paths.logDir, workflowRun.id, workflow.name);
  } else {
    await logWorkflowStart(paths.logDir, workflowRun.id, workflow.name, userMessage);
  }

  // Register run with emitter and emit workflow_started
  const emitter = getWorkflowEventEmitter();
  emitter.registerRun(workflowRun.id, conversationId);

  const transcriptPath = archonPaths.getRunLogPathForRoot(paths.outputRoot, workflowRun.id);
  emitter.emit({
    type: 'workflow_started',
    runId: workflowRun.id,
    workflowName: workflow.name,
    conversationId: workflowRun.conversation_id,
    transcriptPath,
  });

  captureRunTelemetry(deps, platform, workflow, workflowRun, opts, dispatch);
  recordStartEvents(deps, platform, workflow, workflowRun, opts, dispatch, transcriptPath);
  const notices = [
    packSettingsNotice(cwd, workflow, dispatch),
    packDeprecationNotice(workflow, workflowRun, dispatch),
    // Last, so `workflow status`, which shows a run's latest notice, shows one of these.
    ...(opts.creationWarnings ?? []).map(creationWarningNotice),
  ].filter(notice => notice !== undefined);
  for (const notice of notices) await recordStartNotice(deps, workflowRun, notice, paths.logDir);
  await sendStartupMessage(
    platform,
    conversationId,
    cwd,
    workflow,
    workflowRun,
    opts,
    notices.map(notice => notice.text)
  );
}

/**
 * Fire-and-forget anonymous usage telemetry. Categorical only: bundled
 * workflows report their real name, custom ones report "custom". No PII —
 * descriptions/prompts/paths are never sent. Machine context + version ride
 * along as super-properties. Opt out: ARCHON_TELEMETRY_DISABLED=1 / DO_NOT_TRACK=1.
 */
function captureRunTelemetry(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  opts: ExecuteWorkflowOptions,
  dispatch: RunDispatch
): void {
  const { runSource } = dispatch;
  const telemetryNodes = workflow.nodes;
  captureWorkflowInvoked({
    runId: workflowRun.id,
    isChild: workflowRun.parent_run_id != null,
    workflowName: workflow.name,
    workflowSource: runSource,
    platform: platform.getPlatformType(),
    provider: dispatch.prepared.scope.provider,
    model: dispatch.prepared.scope.model,
    nodeCount: telemetryNodes.length,
    usesLoop: telemetryNodes.some(isLoopNode),
    usesLoopGroup: telemetryNodes.some(isLoopGroupNode),
    usesScript: telemetryNodes.some(n => isExecNode(n) && n.runtime !== 'sh'),
    usesBash: telemetryNodes.some(n => isExecNode(n) && n.runtime === 'sh'),
    usesOutputFormat: telemetryNodes.some(n => n.output_format !== undefined),
    usesOutputType: telemetryNodes.some(n => n.output_type !== undefined),
    usesPersistSession: runMayPersistSessions(workflow),
    usesMcp: telemetryNodes.some(n => n.mcp !== undefined),
    usesSkills: telemetryNodes.some(n => n.skills !== undefined),
    usesFreshContext: telemetryNodes.some(n => isLoopNode(n) && n.loop.fresh_context),
    usedIsolation: opts.isolationContext !== undefined,
    isResume: dispatch.isContinuation,
    ...workflowTelemetryShape(deps.providers, workflow, runSource),
  });
}

/** The run's durable start records. Each persists best-effort: a failed write is logged, never thrown. */
function recordStartEvents(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  opts: ExecuteWorkflowOptions,
  dispatch: RunDispatch,
  transcriptPath: string
): void {
  const { provider, model } = dispatch.prepared.scope;
  let isolationMode: 'container' | 'worktree' | 'in-place' = 'in-place';
  if (opts.execContext?.kind === 'container') {
    isolationMode = 'container';
  } else if (opts.isolationContext) {
    isolationMode = 'worktree';
  }

  deps.store
    .createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: 'workflow_started',
      data: {
        workflowName: workflow.name,
        defaultAssistant: dispatch.prepared.baseAiProfile.defaultProvider,
        provider,
        model: model ?? null,
        isolationMode,
        baseBranch: dispatch.baseBranch,
        userId: workflowRun.user_id ?? null,
        userMessage: workflowRun.user_message,
        origin: workflowRun.parent_run_id ? 'workflow' : platform.getPlatformType(),
        transcriptPath,
      },
    })
    .catch((err: Error) => {
      getLog().error(
        { err, workflowRunId: workflowRun.id, eventType: 'workflow_started' },
        'workflow_event_persist_failed'
      );
    });

  // Keys the engine dropped from this run's YAML (#2213). Recorded here rather
  // than at the chat/console dispatch site for two reasons: every run reaches
  // this line whatever surface started it (CLI and REST included, which have no
  // conversation to post into), and the record is therefore written by a path
  // that a failed `platform.sendMessage` cannot touch. That notification stays
  // best-effort; this is the durable trace behind it, readable via
  // `archon workflow get <id> --verbose` and the events API.
  const { parseWarnings } = opts;
  if (parseWarnings && parseWarnings.length > 0) {
    deps.store
      .createWorkflowEvent({
        workflow_run_id: workflowRun.id,
        event_type: 'workflow_parse_warnings',
        data: {
          workflowName: workflow.name,
          warnings: [...parseWarnings],
        },
      })
      .catch((err: Error) => {
        getLog().error(
          { err, workflowRunId: workflowRun.id, eventType: 'workflow_parse_warnings' },
          'workflow_event_persist_failed'
        );
      });
  }

  // Deprecated bundled default (#2781). Recorded here like the parse warnings
  // above so every run surface — REST/detached starts included, which have no
  // conversation to post into — carries the removal notice on its durable trace.
  // The chat/web message that mirrors this is best-effort; this record cannot fail.
  const deprecationNotice = formatDeprecationNotice(workflow);
  if (deprecationNotice) {
    deps.store
      .createWorkflowEvent({
        workflow_run_id: workflowRun.id,
        event_type: 'workflow_deprecation_notice',
        data: {
          workflowName: workflow.name,
          notice: deprecationNotice,
        },
      })
      .catch((err: Error) => {
        getLog().error(
          { err, workflowRunId: workflowRun.id, eventType: 'workflow_deprecation_notice' },
          'workflow_event_persist_failed'
        );
      });
  }
}

/**
 * What a fresh run tells the operator as it starts: in its startup message, in its
 * transcript, and as a `workflow_notice` with `labels`. `log` is the warning the log records
 * it under.
 */
interface StartNotice {
  readonly text: string;
  readonly labels: Readonly<{ kind: string } & Record<string, string>>;
  readonly log: { readonly event: string; readonly fields: Record<string, unknown> };
}

/**
 * The notice for a fresh run whose pack settings file is missing while one under another
 * key for the same pack exists (`RunDispatch.packSettingsMismatch`): the run starts without
 * the project's values, and the operator must learn which file it did not read.
 */
function packSettingsNotice(
  cwd: string,
  workflow: ResolvedWorkflow,
  dispatch: RunDispatch
): StartNotice | undefined {
  const mismatch = dispatch.packSettingsMismatch;
  if (mismatch === undefined || workflow.pack === undefined) return undefined;
  const read = relative(cwd, mismatch.read);
  const found = mismatch.found.map(path => relative(cwd, path));
  return {
    text: misnamedPackSettingsMessage(cwd, workflow.pack, mismatch),
    labels: { kind: 'pack_settings_misnamed', read, found: found[0] ?? '' },
    log: { event: 'pack_settings_file_misnamed', fields: { read, found } },
  };
}

/**
 * The pack's own `deprecated:` message, given once, when a top-level run starts. A resume
 * does not repeat it, and a `workflow:` child run does not give it: the operator started the
 * top-level run, and a child per stage would repeat the message for each one.
 */
function packDeprecationNotice(
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  dispatch: RunDispatch
): StartNotice | undefined {
  const pack = workflow.pack;
  if (dispatch.isContinuation || workflowRun.parent_run_id != null) return undefined;
  if (pack?.deprecated === undefined) return undefined;
  return {
    text: pack.deprecated,
    labels: { kind: 'pack_deprecated', pack: pack.key },
    log: { event: 'pack_deprecated', fields: { pack: pack.key } },
  };
}

/**
 * What creating the run's worktree left for the operator. A `workflow:` child gives it too:
 * the warning is about the child's own worktree.
 */
function creationWarningNotice(warning: string): StartNotice {
  return {
    text: warning,
    labels: { kind: 'worktree_creation_warning' },
    log: { event: 'worktree.creation_warning', fields: { warning } },
  };
}

/**
 * The notice's durable records: a row in the run's transcript, which a followed CLI run
 * prints, a `workflow_notice` on its attention stream, and a warning in the log. The startup
 * message carries the same text to whoever started the run. None of them can fail the start,
 * and the store write is not awaited.
 */
async function recordStartNotice(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  notice: StartNotice,
  logDir: string
): Promise<void> {
  const { text, labels, log } = notice;
  getLog().warn({ workflowRunId: workflowRun.id, ...log.fields }, log.event);
  await logStartNotice(logDir, workflowRun.id, text);
  const fitting = workflowNoticeDataSchema.safeParse({ text, node: null, labels });
  // Text or a label outside a notice's bounds, such as a long path, is not cut: the notice
  // names the transcript, which has the whole text.
  const data = fitting.success
    ? fitting.data
    : {
        text: `This run's start left a warning that does not fit a notice. Read it: archon workflow logs ${workflowRun.id}`,
        node: null,
        labels: { kind: labels.kind },
      };
  deps.store
    .createWorkflowEvent({
      workflow_run_id: workflowRun.id,
      event_type: 'workflow_notice',
      data,
    })
    .catch((err: Error) => {
      getLog().error(
        { err, workflowRunId: workflowRun.id, eventType: 'workflow_notice' },
        'workflow_event_persist_failed'
      );
    });
}

async function sendStartupMessage(
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  opts: ExecuteWorkflowOptions,
  notices: readonly string[]
): Promise<void> {
  // Context for error logging
  const workflowContext: SendMessageContext = {
    workflowId: workflowRun.id,
  };

  // Build startup message
  let startupMessage = '';

  // Add isolation context to startup message
  const { isolationContext } = opts;
  if (isolationContext) {
    const { branchName } = isolationContext;

    if (branchName) {
      const repoName = cwd.split(/[/\\]/).pop() || 'repository';
      await sendCriticalMessage(
        platform,
        conversationId,
        `📍 ${repoName} @ \`${branchName}\``,
        workflowContext,
        2,
        { category: 'isolation_context', segment: 'new' }
      );
    } else {
      getLog().warn(
        {
          workflowId: workflowRun.id,
          hasFields: { branchName: false },
        },
        'isolation_context_incomplete'
      );
    }
  }

  // Add workflow start message (step details omitted from text notification)
  // Strip routing metadata from description (Use when:, Handles:, NOT for:, Capability:, Triggers:)
  const cleanDescription = (workflow.description ?? '')
    .split('\n')
    .filter(
      line => !/^\s*(Use when|Handles|NOT for|Capability|Triggers)[:\s]/i.test(line) && line.trim()
    )
    .join('\n')
    .trim();
  const descriptionText = cleanDescription || workflow.name;
  startupMessage += `🚀 **Starting workflow**: \`${workflow.name}\`\n\n> ${descriptionText}`;
  for (const notice of notices) startupMessage += `\n\n⚠️ ${notice}`;

  // Send consolidated message - use critical send with limited retries (1 retry max)
  // to avoid blocking workflow execution while still catching transient failures
  const startupSent = await sendCriticalMessage(
    platform,
    conversationId,
    startupMessage,
    workflowContext,
    2, // maxRetries=2 means 2 total attempts (1 initial + 1 retry), 1s max delay
    { category: 'workflow_status', segment: 'new' }
  );
  if (!startupSent) {
    getLog().error(
      { workflowId: workflowRun.id, conversationId },
      'startup_message_delivery_failed'
    );
    // Continue anyway - workflow is already recorded in database
  }
}

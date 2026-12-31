/**
 * Helpers shared by the `archon workflow` command modules: the logger, run options,
 * run destination and run-id resolution.
 */
import {
  isFullRunId,
  type ProjectRunResolution,
  resolveProjectRun,
} from '@archon/core/workflows/run-id';
import { readChatProjectScope } from '../workflow-scope';

import type { Conversation } from '@archon/core/schemas/conversation';
import type { CliReaders } from '../utils/command-host';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import {
  workflowOperationErrorMessage,
  type ResumeRefusal,
} from '@archon/core/operations/workflow-operations';
import * as archonPaths from '@archon/paths';
import { createLogger } from '@archon/paths';
import type { ResumeRequestCursor } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { writeJsonLine } from '../utils/stdout';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.workflow');
  return cachedLog;
}

/**
 * The options of a run this process executes or traces: a resumed run (`continueResumedRun`,
 * and the continuation of its own durable wait), or a dry run. A start is not one: `workflow
 * run` records it through `runStart`, and the host's executor runs it.
 */
export interface WorkflowRunOptions {
  /** A resume's project, from its row; skips the lookup by working path. */
  codebaseId?: string;
  /**
   * Override the directory used for workflow YAML discovery. Pass `codebase.default_cwd` here
   * so the source repo is searched even when `working_path` is a worktree or workspace clone
   * that lacks the file.
   */
  discoveryCwd?: string;
  /**
   * The run being continued, when this invocation continues one.
   *
   * Resume and a wait's continuation re-enter through this command, and they must execute the
   * source the run FROZE — a workflow that lives only in the authoring checkout is not in
   * the target at all, and even when it is, re-discovering live resumes the run against a
   * different graph. The whole run is passed, not just its capture path, because
   * `resolveContinuationWorkflow` needs the recorded digest to verify against.
   *
   * Every resume passes it; a run executed here without it is refused, never live discovery.
   */
  continuationRun?: WorkflowRun;
  continuationCursor?: ResumeRequestCursor;
  quiet?: boolean;
  /** Print a dry run's trace as JSON. */
  json?: boolean;
  /** YAML mapping of node ids to scalar or structured simulated outputs. */
  stubsPath?: string;
  /** Write a YAML stub scaffold, omitting child-workflow nodes, and exit. */
  stubsInitPath?: string;
  /** Fill reached AI/bash/script nodes missing stubs with validated placeholders, except code under execCode. */
  defaultStubs?: boolean;
  /** Execute reached unstubbed bash/script nodes locally, even with defaultStubs; explicit stubs win. */
  execCode?: boolean;
  /**
   * A dry run's raw `--input name=value` assignments, one per occurrence of the flag, parsed
   * and validated against the workflow's declared `inputs:` as a start's are
   * (`parseInputAssignments` in `@archon/workflows`).
   */
  inputs?: string[];
  /** A dry run's `--input-file name=path`, each path resolved from `--cwd`; the value is the file's exact contents. */
  inputFiles?: Readonly<Record<string, string>>;
  /** A dry run's raw repeatable `--model name=spec` mappings. */
  modelAssignments?: string[];
  /** A dry run's local YAML file supplying a sparse configuration layer. */
  configPath?: string;
}

export type RunDestination =
  | { kind: 'conversation'; conversation: Conversation }
  | { kind: 'headless'; correlationId: string };

export function destinationCorrelationId(destination: RunDestination): string {
  return destination.kind === 'conversation'
    ? destination.conversation.platform_conversation_id
    : destination.correlationId;
}

/**
 * Where a resumed run reports: the conversation its row records, or headless under its own
 * id. Losing a recorded conversation refuses the resume rather than dropping its history.
 */
export async function resolveRunDestination(
  host: CliReaders,
  continuationRun: WorkflowRun
): Promise<RunDestination> {
  const storedConversationId =
    continuationRun.conversation_id ?? continuationRun.parent_conversation_id;
  if (storedConversationId === null) return { kind: 'headless', correlationId: continuationRun.id };
  let conversation;
  try {
    conversation = await host.records.conversations.getConversationById(storedConversationId);
  } catch (error) {
    getLog().error(
      {
        err: error as Error,
        runId: continuationRun.id,
        conversationId: storedConversationId,
      },
      'cli.workflow_continuation_conversation_lookup_failed'
    );
    throw new Error(
      `Failed to load conversation '${storedConversationId}' for workflow run '${continuationRun.id}': ${(error as Error).message}\n` +
        'The run was not resumed. Fix the conversation lookup problem, then retry.'
    );
  }
  if (!conversation) {
    getLog().error(
      { runId: continuationRun.id, conversationId: storedConversationId },
      'cli.workflow_continuation_conversation_not_found'
    );
    throw new Error(
      `Conversation '${storedConversationId}' for workflow run '${continuationRun.id}' no longer exists.\n` +
        'The run was not resumed. Restore the conversation, then retry.'
    );
  }
  return { kind: 'conversation', conversation };
}

export async function resolveRunTranscriptPath(
  host: CliReaders,
  run: WorkflowRun
): Promise<string | null> {
  const codebase = run.codebase_id
    ? await host.records.codebases.getCodebase(run.codebase_id)
    : null;
  const root = archonPaths.resolveRunStorageRoot(run, codebase);
  return root ? archonPaths.getRunLogPathForRoot(root, run.id) : null;
}

/**
 * How this surface names an item. The engine refuses a continuation that cannot stay on
 * the continued run's item without naming a flag, because chat and the API reach the same
 * refusal; the CLI adds its flag where it reports one.
 */
export const NAME_ITEM_HINT = 'Pass --item <key> to name the item of this run.';

/**
 * A resume refusal as the CLI reports it. Once the run was read, `workflowName` names it;
 * the CLI adds only its own next step to the refusal. When it adds nothing, the thrown error
 * is returned as is, so its type still classifies it; otherwise it is the new error's cause.
 */
export function cliResumeRefusalError(
  refusal: ResumeRefusal,
  cause: unknown,
  workflowName?: string
): unknown {
  const subject = (detail: string): string =>
    workflowName === undefined
      ? refusal.message
      : `Cannot resume workflow '${workflowName}'${detail}: ${refusal.message}`;
  let text: string;
  switch (refusal.kind) {
    case 'resource_busy':
    case 'item_held':
    case 'checkout_held':
    case 'run_limit_full':
    case 'held':
      text = subject(' now');
      break;
    case 'live_owner':
      // Cancel is not the next step: it records the run `cancelled`, which resume refuses.
      text = `${subject('')}\nResume it once that process no longer holds the run; cancel would end the run for good.`;
      break;
    case 'not_resumable':
    case 'awaiting_answer':
    case 'owner_unreachable':
    case 'already_continuing':
    case 'run_files_retired':
    case 'checkout_released':
    case 'checkout_missing':
    case 'outcome_unknown':
    case 'source_unavailable':
    case 'requirement_unmet':
      text = subject('');
      break;
    default: {
      const unhandled: never = refusal;
      throw new Error(`cliResumeRefusalError: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
  return text === refusal.message ? cause : new Error(text, { cause });
}

export function printJsonWriteError(runId: string, action: string, error: unknown): Promise<void> {
  return writeJsonLine(jsonWriteError(runId, action, error));
}

/** The `{ ok: false }` value a write command reports for a run it could not act on. */
export function jsonWriteError(runId: string, action: string, error: unknown) {
  return { ok: false, runId, action, error: workflowOperationErrorMessage(error) } as const;
}

export async function inheritedWorkflowCodebase(host: CliReaders, all?: boolean) {
  const scope = readChatProjectScope();
  if (scope === undefined) return undefined;
  if (all) throw new Error('--all cannot override the selected chat project.');
  const codebase = scope ? await host.records.codebases.getCodebase(scope) : null;
  if (!codebase) throw new Error(`--chat-project-id must name a registered project.`);
  return codebase;
}

export async function assertInheritedWorkflowCodebase(
  host: CliReaders,
  codebaseId: string | null | undefined
): Promise<void> {
  const selected = await inheritedWorkflowCodebase(host);
  if (selected && selected.id !== codebaseId) {
    throw new Error(
      'This operation is outside the selected chat project. Use /setproject to change projects.'
    );
  }
}

/** The chat project `--chat-project-id` limits run ids to, or undefined without the flag. */
export function chatProjectScope(): string | undefined {
  const scope = readChatProjectScope();
  if (scope === '') throw new Error(`--chat-project-id must name a registered project.`);
  return scope;
}

/** Why a run id does not name one run of its project. `candidates` holds every match. */
export type RunIdRefusal =
  | { code: 'unknown_run'; message: string }
  | { code: 'run_ambiguous'; message: string; candidates: string[] };

/**
 * A run id that does not name one run. The by-id reads answer with `refusal`; to any other
 * command it is an error like the rest.
 */
export class RunIdRefusedError extends Error {
  readonly refusal: RunIdRefusal;
  constructor(resolution: Exclude<ProjectRunResolution, { kind: 'found' }>) {
    const { message } = resolution;
    super(message);
    this.name = 'RunIdRefusedError';
    this.refusal =
      resolution.kind === 'none'
        ? { code: 'unknown_run', message }
        : { code: 'run_ambiguous', message, candidates: resolution.runIds };
  }
}

/** The refusal for a short run id prefix that has no project to resolve in. */
export function shortRunIdNeedsProject(runId: string): string {
  return (
    `Short run id '${runId}' resolves only in the run's project.\n` +
    'Run from the project directory, or pass the full run id.'
  );
}

/** What `resolveRunIdArg` does with a prefix it cannot resolve; see there. */
type PrefixMiss = 'pass-through' | 'require-match' | 'refuse-outside-project';

/** A prefix from a cwd in no registered project: refused, or passed on to the exact lookup. */
function prefixOutsideProject(runId: string, onPrefixMiss: PrefixMiss): string {
  if (onPrefixMiss === 'require-match') {
    throw new Error(`Cannot resolve run id prefix '${runId}' outside a registered project.`);
  }
  if (onPrefixMiss === 'refuse-outside-project') throw new Error(shortRunIdNeedsProject(runId));
  return runId;
}

/**
 * Resolve a run-id argument that may be the 8-char short id printed by
 * `workflow runs` into the full run id, through `resolveProjectRun` as every other
 * surface does: the lookup is scoped to the cwd's codebase, a unique match resolves,
 * and an ambiguous prefix errors.
 *
 * --chat-project-id requires a unique project-scoped match for every ID.
 * Without that explicit scope, full UUIDs skip resolution entirely: exact lookup
 * is global, so full ids keep working from any directory. A caller that already resolved a project can
 * provide its id; otherwise `cwd` is the project gate's effective directory, and the
 * project is looked up exactly as `findRunsCodebase` looks it up, so a prefix listed by
 * `workflow runs` resolves to the same run.
 *
 * `onPrefixMiss` says what happens to a prefix that does not resolve. By default an
 * omitted or unregistered cwd and an unmatched prefix pass through unchanged, so the
 * downstream exact lookup keeps its existing error surface. `require-match` refuses
 * both, for callers without a downstream lookup. `refuse-outside-project` refuses a
 * prefix from a cwd in no registered project, naming the full id: the by-id reads,
 * which run from any directory, use it so an existing run is not reported missing.
 */
export async function resolveRunIdArg(
  host: CliReaders,
  runId: string,
  cwd?: string,
  onPrefixMiss: PrefixMiss = 'pass-through',
  codebaseId?: string
): Promise<string> {
  const requirePrefixMatch = onPrefixMiss === 'require-match';
  const scope = chatProjectScope();
  if (scope !== undefined) return resolveProjectScopedRunId(host, runId, scope);
  if (isFullRunId(runId)) return runId;
  if (cwd === undefined && codebaseId === undefined) {
    if (requirePrefixMatch) {
      throw new Error(`Cannot resolve run id prefix '${runId}' without a project directory.`);
    }
    return runId;
  }
  const resolvedCodebaseId =
    codebaseId ??
    (cwd === undefined
      ? undefined
      : (await findCodebaseForCheckoutPath(cwd, host.records.codebases))?.id);
  if (!resolvedCodebaseId) return prefixOutsideProject(runId, onPrefixMiss);
  const resolution = await resolveProjectRun(host.deps.store, runId, resolvedCodebaseId);
  if (resolution.kind === 'found') return resolution.run.id;
  if (resolution.kind === 'none' && !requirePrefixMatch) return runId;
  throw new RunIdRefusedError(resolution);
}

async function resolveProjectScopedRunId(
  host: CliReaders,
  runId: string,
  codebaseId: string
): Promise<string> {
  const resolution = await resolveProjectRun(host.deps.store, runId, codebaseId);
  if (resolution.kind !== 'found') throw new RunIdRefusedError(resolution);
  return resolution.run.id;
}

export async function resolveDiscoveryCwdForCodebase(
  host: CliReaders,
  runId: string,
  codebaseId: string
): Promise<string> {
  try {
    const codebase = await host.records.codebases.getCodebase(codebaseId);
    if (!codebase) {
      throw new Error(
        `Workflow run '${runId}' references codebase '${codebaseId}', but that codebase no longer exists.\n` +
          'Cannot safely discover workflows from the run worktree because project workflow files may be missing.\n' +
          'Re-register the project or restore the codebase row, then retry.'
      );
    }
    return codebase.default_cwd;
  } catch (error) {
    const err = error as Error;
    if (err.message.includes('references codebase')) {
      throw err;
    }
    getLog().error(
      { err, errorType: err.constructor.name, runId, codebaseId },
      'cli.workflow_resume_codebase_lookup_failed'
    );
    throw new Error(
      `Failed to load codebase '${codebaseId}' for workflow run '${runId}': ${err.message}\n` +
        'Cannot safely discover workflows from the run worktree because project workflow files may be missing.\n' +
        'Fix the codebase lookup problem, then retry.'
    );
  }
}

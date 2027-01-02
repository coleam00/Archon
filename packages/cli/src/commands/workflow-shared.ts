/**
 * Helpers shared by the `archon workflow` command modules: the logger, the
 * chat project scope and run-id resolution.
 */
import {
  isFullRunId,
  type ProjectRunResolution,
  resolveProjectRun,
} from '@archon/core/workflows/run-id';
import { readChatProjectScope } from '../workflow-scope';

import type { CliReaders } from '../utils/command-host';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import * as archonPaths from '@archon/paths';
import { createLogger } from '@archon/paths';
import { getStartLogPath } from '@archon/paths/archon-paths';
import { stat } from 'node:fs/promises';
import { failedBeforeFirstStep } from '@archon/workflows/run-failure-reason';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.workflow');
  return cachedLog;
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

/** What is left to read of a run that failed before any step and wrote no transcript. */
export interface NoStepRan {
  error: string | undefined;
  /** The log of the process that executed the start, when it is on this machine. */
  startLog: string | undefined;
}

/**
 * Why `run` has nothing at `transcriptPath`, when that is because no step ran; undefined when a
 * step did or the file has content, as after a failed worktree setup. `events` are
 * `failedBeforeFirstStep`'s.
 */
export async function readNoStepRan(
  run: WorkflowRun,
  events: Parameters<typeof failedBeforeFirstStep>[1],
  transcriptPath: string
): Promise<NoStepRan | undefined> {
  if (!failedBeforeFirstStep(run, events) || (await fileSize(transcriptPath))) return undefined;
  const startLog = getStartLogPath(run.id);
  return {
    error: recordedRunError(run),
    startLog: (await fileSize(startLog)) === undefined ? undefined : startLog,
  };
}

/** The error `run` recorded, if any. */
export function recordedRunError({ metadata }: WorkflowRun): string | undefined {
  return typeof metadata.error === 'string' && metadata.error !== '' ? metadata.error : undefined;
}

/** The size of the file at `path`; undefined when there is none. */
async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * How this surface names an item. The engine refuses a continuation that cannot stay on
 * the continued run's item without naming a flag, because chat and the API reach the same
 * refusal; the CLI adds its flag where it reports one.
 */
export const NAME_ITEM_HINT = 'Pass --item <key> to name the item of this run.';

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
 * Resolve a run-id argument that may be a short id (the start of a run's id)
 * into the full run id, through `resolveProjectRun` as every other
 * surface does: the lookup is scoped to the cwd's codebase, a unique match resolves,
 * and an ambiguous prefix errors.
 *
 * --chat-project-id requires a unique project-scoped match for every ID.
 * Without that explicit scope, full UUIDs skip resolution entirely: exact lookup
 * is global, so full ids keep working from any directory. A caller that already resolved a project can
 * provide its id; otherwise `cwd` is the project gate's effective directory, and the
 * project is looked up as `workflow runs` looks it up (`runsProject`), so the start of an
 * id listed there resolves to the same run.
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

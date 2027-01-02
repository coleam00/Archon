/**
 * A restart: start a stopped run again from its record, fresh, without its completed nodes.
 * This module owns whether a run can be restarted and what start its record describes; the
 * `runRestart` operation writes that start as a receipt, and the host that drains it prepares
 * and admits it like any other resource start (`resource-start-host`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { JsonValue } from '@archon/workflows/output-ref';
import { START_AGAIN_WITH, supersedingStart } from '@archon/workflows/run-failed-text';
import {
  type CheckoutHandoffRunMetadata,
  readCheckoutHandoff,
  RESTART_BINDING_ID,
  RESTART_SOURCE_ACTOR,
  type PreparedWorkflowLaunch,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
} from '@archon/workflows/schemas/resource-start';
import { startAgainOf, type RunRecord } from '@archon/workflows/schemas/restart-from';
import type { RunDefinitions } from '@archon/workflows/schemas/run-definitions';
import { readWorkflowSourceState } from '@archon/workflows/schemas/run-metadata';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import { refusedForBaseChange } from '@archon/workflows/schemas/run-terminal-reason';
import {
  isContainerRun,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { parentStartAgain, type IWorkflowStore } from '@archon/workflows/store';
import type { IWorkflowHostStore } from './host-store';
import { givenToRun } from './start-files';

/** Why a run cannot be started again from its record. */
export type RestartRefusal = {
  code:
    | 'not_terminal'
    | 'sub_run'
    | 'pr_head'
    | 'source_unreadable'
    | 'source_missing'
    | 'project_missing'
    | 'no_start_user';
  message: string;
};

/** The start a run's record describes. */
export interface RunRestart {
  run: WorkflowRun;
  /**
   * The logical input values the run was given (`givenToRun`), so a number or boolean a binding
   * started it with stays one. A row that recorded only the text map gives its text, which
   * is what its first run saw.
   */
  inputs: Record<string, JsonValue>;
  /** The run's message, and the files sent with it, which the new run gets copies of. */
  message: string;
  files: StartOverrides['files'];
  /** Where the run read its definitions, when it recorded that. */
  definitions: RunDefinitions | undefined;
  /** The checkout another run handed the run, which the restart is handed again. */
  handoff: CheckoutHandoffRunMetadata | undefined;
}

/**
 * Why the record of `run` refuses a restart, whatever its status: the code and the words for what
 * `startAgainOf` decides. `parent` is the record of a sub-run's parent (`readParentRecord`), which
 * decides how the parent is started again, never the code.
 */
export function restartRefusalOf(
  run: RunRecord,
  parent: RunRecord | undefined
): RestartRefusal | undefined {
  const again = startAgainOf(run);
  switch (again.from) {
    case 'record':
      return undefined;
    case 'parent': {
      const { text, restartCommand } = parentStartAgain(again.parentRunId, parent);
      return {
        code: 'sub_run',
        message:
          `Run ${run.id} is a workflow: sub-run, and restarted alone it would run outside its parent. ` +
          (restartCommand === undefined
            ? `Instead, ${text}.`
            : `Restart its parent instead with runRestart; if the parent is a sub-run too, restart the top run (on the CLI: \`${restartCommand}\`).`),
      };
    }
    case 'binding':
    case 'operator':
      return {
        code: 'pr_head',
        message:
          `Run ${run.id} was started on a pull request's head, which a restart from its record cannot fetch. ` +
          `Start it again ${again.from === 'binding' ? 'from its binding' : `with ${START_AGAIN_WITH[again.from]}`}, which reads the head again.`,
      };
    case 'superseding_run':
      return {
        code: 'source_unreadable',
        message:
          `Run ${run.id}'s recorded workflow source cannot be read (${again.detail}), so where it was meant to start is not known. ` +
          `Start its work again with ${supersedingStart(run)}.`,
      };
  }
}

/**
 * The start `run`'s record describes, or why it cannot be started again from it. `parent` as
 * `restartRefusalOf` takes it.
 */
export function restartOfRun(
  run: WorkflowRun,
  parent: RunRecord | undefined
): { ok: true; restart: RunRestart } | { ok: false; refusal: RestartRefusal } {
  // The same test `resolveRunContinuation` puts to a run another one supersedes.
  if (!TERMINAL_WORKFLOW_STATUSES.includes(run.status))
    return {
      ok: false,
      refusal: {
        code: 'not_terminal',
        message: `Run ${run.id} is ${run.status}, not ended. Resume it, or abandon it before starting it again.`,
      },
    };
  const refusal = restartRefusalOf(run, parent);
  if (refusal !== undefined) return { ok: false, refusal };
  const source = readWorkflowSourceState(run.metadata);
  const given = givenToRun(run);
  return {
    ok: true,
    restart: {
      run,
      inputs: given.inputs,
      message: given.message,
      files: given.files,
      definitions: source.kind === 'recorded' ? source.record.definitions : undefined,
      handoff: readCheckoutHandoff(run),
    },
  };
}

export interface RestartStartDeps {
  store: Pick<IWorkflowStore, 'getItem' | 'getResourceStartRequest'>;
  codebases: Pick<IWorkflowHostStore['codebases'], 'getCodebase'>;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

type Refused = { ok: false; refusal: RestartRefusal };
const refused = (code: RestartRefusal['code'], message: string): Refused => ({
  ok: false,
  refusal: { code, message },
});

/**
 * The receipt that starts `restart` on host `hostId` as user `runAsUserId`: one matched
 * binding whose launch is the record's workflow, inputs and definitions source, on the run's
 * item and its project. Each restart is its own receipt, so a refused one is simply restarted
 * again.
 */
export async function restartStart(
  deps: RestartStartDeps,
  restart: RunRestart,
  { hostId, runAsUserId }: { hostId: string; runAsUserId: string | undefined }
): Promise<{ ok: true; acceptance: SourceReceiptAcceptance } | Refused> {
  const { run, handoff } = restart;
  if (runAsUserId === undefined)
    return refused(
      'no_start_user',
      `Run ${run.id} records no user to start it again as. Set ARCHON_USER_ID to the user it runs as.`
    );
  const request = await deps.store.getResourceStartRequest(run.id);
  const launch = await restartLaunch(deps, restart, request?.launch);
  if (!launch.ok) return launch;
  const binding: ResourceStartBindingIntent = {
    bindingId: RESTART_BINDING_ID,
    bindingRevision: null,
    hostId,
    runAsUserId,
    // A declared `workflow.resource` still wins at preparation.
    resource: request?.resource ?? run.workflow_name,
    overlap: 'queue',
    launch: launch.launch,
    ...(handoff === undefined
      ? {}
      : { checkoutFrom: { runId: handoff.runId, branch: handoff.branch, commit: handoff.commit } }),
    startOverrides: {
      restart: { runId: run.id },
      message: restart.message,
      ...(restart.files && { files: restart.files }),
      // A `continue` hand-off continues the checkout it was given; anything else replaces
      // the run, on a copy of the hand-off's commit when it was given one.
      continuation:
        handoff?.lane === 'continue'
          ? { runId: handoff.runId, mode: 'adopt' }
          : { runId: run.id, mode: 'supersede' },
      // A container run starts again in a container; any other run lets the workflow and
      // config decide, so a restart never drops a container they now ask for.
      ...(isContainerRun(run) ? { container: true } : {}),
    },
  };
  const item = run.item_id === null ? null : await deps.store.getItem(run.item_id);
  return {
    ok: true,
    acceptance: {
      receipt: restartReceipt(run, item?.key),
      outcome: 'matched',
      bindings: [binding],
    },
  };
}

/**
 * Where a restart starts and what it runs: the record's workflow and inputs, in the run's
 * project. A run whose definitions came from a directory starts there again (a source root it
 * discovers in, or the checkout it read in place), and one whose definitions came from a base
 * branch is cut from a base again (`restartBase`). `started` is the launch the run's own start
 * request holds. Refused when the project or that directory is gone.
 */
async function restartLaunch(
  deps: RestartStartDeps,
  { run, inputs, definitions }: RunRestart,
  started: PreparedWorkflowLaunch | undefined
): Promise<{ ok: true; launch: ResourceStartBindingIntent['launch'] } | Refused> {
  const project =
    run.codebase_id === null ? null : await deps.codebases.getCodebase(run.codebase_id);
  if (project === null)
    return refused('project_missing', `Run ${run.id} ran in a project that no longer exists.`);
  const directory =
    definitions?.from === 'source'
      ? definitions.root
      : definitions?.from === 'checkout'
        ? definitions.checkout
        : undefined;
  if (directory !== undefined && !(await isDirectory(directory)))
    return refused(
      'source_missing',
      `Run ${run.id} read its workflow from ${directory}, which is no longer a directory.`
    );
  return {
    ok: true,
    launch: {
      cwd: definitions?.from === 'checkout' ? definitions.checkout : project.default_cwd,
      workflowName: run.workflow_name,
      inputs,
      ...(definitions?.from === 'source' ? { discoveryCwd: definitions.root } : {}),
      isolation:
        definitions?.from === 'base'
          ? { kind: 'worktree', ...restartBase(run, definitions.branch, started) }
          : { kind: 'default' },
    },
  };
}

/**
 * The base a restart asks for: the branch the run read its definitions from (`read`), so the new
 * run stays on it. A run refused because its base was no longer that branch asks instead for the
 * base its own start asked for, or none, so the base is resolved again. The item's landing branch
 * outranks either (`landingLane`).
 */
function restartBase(
  run: WorkflowRun,
  read: string,
  started: PreparedWorkflowLaunch | undefined
): { baseOverride?: string } {
  if (!refusedForBaseChange(run.metadata)) return { baseOverride: read };
  if (started === undefined)
    throw new Error(
      `Run ${run.id} was refused because its base changed, but its start request is missing, so the base it asked for is not known.`
    );
  const { baseOverride } = started.execution.isolation;
  return baseOverride === undefined ? {} : { baseOverride };
}

/** The receipt of a restart of `run`, on its item `itemKey`, as `startCause` reads it back. */
function restartReceipt(run: WorkflowRun, itemKey: string | undefined): SourceReceiptInput {
  const id = randomUUID();
  return {
    id,
    sourceInstanceId: RESTART_SOURCE_ACTOR,
    deliveryId: null,
    contentDigest: createHash('sha256').update(id).digest('hex'),
    receivedAt: new Date().toISOString(),
    occurredAt: null,
    sourceActor: { source: RESTART_SOURCE_ACTOR, id: run.id },
    ...(itemKey === undefined ? {} : { itemKey }),
  };
}

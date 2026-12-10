import {
  type CheckoutHandoffRunMetadata,
  readCheckoutHandoff,
  readPrHead,
  restartFrom,
} from '@archon/workflows/schemas/resource-start';
import type { JsonValue } from '@archon/workflows/output-ref';
import {
  readSubrunMetadata,
  readWorkflowSourceState,
} from '@archon/workflows/schemas/run-metadata';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/**
 * Where a restart runs. A stage given another run's checkout gets the lane its start would
 * have: a `continue` hand-off adopts that run, and a `copy` hand-off supersedes the failed
 * run on a fresh worktree cut at the hand-off's commit, rather than adopting a checkout
 * that may since have moved. Any other run is superseded on a fresh worktree.
 */
export type RestartLane =
  | { kind: 'supersede'; runId: string; copyHandoff?: CheckoutHandoffRunMetadata }
  | { kind: 'adopt'; runId: string };

/** The start `workflow run --supersedes <id>` with no workflow name makes from a run's record. */
export interface RunRestart {
  workflowName: string;
  userMessage: string;
  /**
   * The run's logical input values (`readSubrunMetadata`), so a number or boolean a binding
   * started it with stays one. A row that recorded only the text map gives its text, which
   * is what its first run saw.
   */
  inputs: Record<string, JsonValue> | undefined;
  /** The explicit `--workflow-source` the run's definitions were read from, if any. */
  workflowSource: string | undefined;
  /** The base branch the run's definitions were read from, if they came from a base. */
  baseBranch: string | undefined;
  lane: RestartLane;
}

/**
 * The start a run's record describes. Throws when the record cannot say where the run was
 * meant to start: a malformed hand-off or an unreadable source record. Restarting without
 * them would run something other than what was started. A run started on a pull request's
 * head is refused too: a restart has no lane that fetches it, so it would run on the base
 * branch instead.
 */
export function restartOfRun(run: WorkflowRun): RunRestart {
  if (restartFrom(run) === 'binding') {
    const prHead = readPrHead(run);
    throw new Error(
      `Cannot restart run '${run.id}': it was started on pull request #${String(prHead?.pr.number)}'s head. ` +
        'Start it again from its binding, which reads the head again.'
    );
  }
  const handoff = readCheckoutHandoff(run);
  const source = readWorkflowSourceState(run.metadata);
  if (source.kind === 'unreadable') {
    throw new Error(
      `Cannot restart run '${run.id}': its recorded workflow source cannot be read (${source.detail}).`
    );
  }
  const definitions = source.kind === 'recorded' ? source.record.definitions : undefined;
  return {
    workflowName: run.workflow_name,
    userMessage: run.user_message ?? '',
    inputs: readSubrunMetadata(run.metadata).inputs,
    workflowSource: definitions?.from === 'source' ? definitions.root : undefined,
    baseBranch: definitions?.from === 'base' ? definitions.branch : undefined,
    lane:
      handoff?.lane === 'continue'
        ? { kind: 'adopt', runId: handoff.runId }
        : { kind: 'supersede', runId: run.id, ...(handoff ? { copyHandoff: handoff } : {}) },
  };
}

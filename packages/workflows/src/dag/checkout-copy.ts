/**
 * Which steps of a layer work in their own throwaway copy of the checkout, and for how long.
 * Steps that run side by side and may not write (`mutates_checkout: false`) each get one, so a
 * write shows in the writer's copy alone. Git writes each copy from one state of the checkout
 * (`@archon/git/checkout-state`), and the project's own worktree setup adds what Git ignores.
 * A step that cannot have a copy works in the checkout beside the others, and the run says why.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  addCheckoutCopy,
  failureReason,
  readCheckoutState,
  restoreCheckoutCopy,
  type CheckoutState,
} from '@archon/git/checkout-state';
import { GitFailure, toWorktreePath } from '@archon/git';
import { getRunScratchDir } from '@archon/paths/archon-paths';
import { isWorkflowExecutionInterruption } from '../execution-interruption';
import { logNotice } from '../logger';
import { releaseScratchWorktree } from '../run-scratch';
import {
  isAgentNode,
  isNodeContextResume,
  isNodeContextSame,
  nodeUsesPersistedScope,
  type DagNode,
} from '../schemas';
import {
  assertCheckoutUntouched,
  checkoutSnapshotExcludes,
  recordCheckoutViolation,
  snapshotGuardedNode,
} from './checkout-guard';
import { getLog } from './log';
import type { LayerNodeResult, RunLayersContext } from './run-context';

const quoted = (nodes: readonly DagNode[]): string => nodes.map(({ id }) => `\`${id}\``).join(', ');

/** One layer's copies: who gets one, and the state of the checkout all are made from. */
export class LayerCopies {
  private readonly unsettled: Set<string>;
  private readonly running: DagNode[] = [];
  private readonly allSettled = Promise.withResolvers<void>();
  private plan: Promise<ReadonlyMap<string, CheckoutState>> | undefined;

  constructor(
    private readonly ctx: RunLayersContext,
    layer: readonly DagNode[]
  ) {
    this.unsettled = new Set(layer.map(node => node.id));
  }

  /** Every node's admission passes here: a node whose siblings were all skipped runs alone. */
  async admit(
    node: DagNode,
    admission: () => Promise<LayerNodeResult | undefined>
  ): Promise<LayerNodeResult | undefined> {
    try {
      const settled = await admission();
      if (settled === undefined) this.running.push(node);
      return settled;
    } finally {
      this.unsettled.delete(node.id);
      if (this.unsettled.size === 0) this.allSettled.resolve();
    }
  }

  /**
   * The state `node` gets a copy of; undefined when it works in the checkout itself. No node
   * of the layer starts before the one read of that state has ended.
   */
  async stateFor(node: DagNode): Promise<CheckoutState | undefined> {
    return (await (this.plan ??= this.decide())).get(node.id);
  }

  private async decide(): Promise<ReadonlyMap<string, CheckoutState>> {
    await this.allSettled.promise;
    if (this.running.length < 2) return new Map();
    const tied = this.running.filter(node => sessionOutlivesStep(this.ctx, node));
    const copied = this.running.filter(node => !tied.includes(node));
    if (tied.length > 0)
      await this.sayShared(
        tied,
        'its agent session is used outside the step, and providers find a session by its folder'
      );
    if (copied.length === 0) return new Map();
    const state = await this.readState(copied);
    if (state === undefined) return new Map();
    await say(
      this.ctx,
      `Each of these steps works in its own copy of the checkout, so a change one makes fails only that step: ${quoted(copied)}. A file Git ignores is in a copy only when the project's worktree setup puts it there.`
    );
    return new Map(copied.map(node => [node.id, state]));
  }

  private async readState(steps: readonly DagNode[]): Promise<CheckoutState | undefined> {
    try {
      const read = await readCheckoutState(toWorktreePath(this.ctx.cwd), {
        exclude: checkoutSnapshotExcludes(this.ctx),
      });
      if (read.kind === 'state') return read.state;
      await this.sayShared(steps, `the checkout cannot be copied, because ${read.detail}`);
    } catch (error) {
      // No repository: the guard sees no change there either, so nothing is lost.
      if (error instanceof GitFailure && error.kind === 'not_repository') return undefined;
      getLog().warn({ err: error, cwd: this.ctx.cwd }, 'dag.checkout_copy_state_unread');
      await this.sayShared(steps, `the checkout could not be read (${failureReason(error)})`);
    }
    return undefined;
  }

  private sayShared(steps: readonly DagNode[], reason: string): Promise<void> {
    return say(
      this.ctx,
      `These steps work in the checkout itself, not in a copy of it: ${quoted(steps)}. The reason: ${reason}. A change any step makes there fails every step that runs beside it with \`mutates_checkout: false\`.`
    );
  }
}

function say(ctx: RunLayersContext, text: string): Promise<void> {
  return logNotice(ctx.logDir, ctx.workflowRun.id, text);
}

/** Whether the step continues a session made elsewhere, or a later step or run may continue its own. */
function sessionOutlivesStep(ctx: RunLayersContext, node: DagNode): boolean {
  return (
    isAgentNode(node) &&
    (isNodeContextResume(node.context) ||
      isNodeContextSame(node.context) ||
      (ctx.persistScope !== undefined &&
        nodeUsesPersistedScope(node, ctx.workflowPersistSessions)) ||
      ctx.forkableSessionNodeIds?.has(node.id) === true)
  );
}

/**
 * Dispatch `node` in its own copy of the checkout when it gets one, else in the checkout as
 * `ctx` has it. The checkout is watched as well: a step can still reach it by its full path,
 * and then fails like one that shares it.
 */
export async function runInCheckoutCopy(
  ctx: RunLayersContext,
  node: DagNode,
  copies: LayerCopies,
  dispatch: (ctx: RunLayersContext) => Promise<LayerNodeResult>
): Promise<LayerNodeResult> {
  const state = await copies.stateFor(node);
  if (state === undefined) return dispatch(ctx);
  // Not under `$NODE_SCRATCH_DIR`, which belongs to the step: it may empty it.
  const dir = join(getRunScratchDir(ctx.artifactsDir), 'checkouts', randomUUID());
  const release = (): Promise<void> =>
    releaseScratchWorktree(ctx.cwd, dir, { workflowRunId: ctx.workflowRun.id, nodeId: node.id });
  let cwd: string;
  try {
    cwd = await makeCopy(ctx, node, state, dir);
  } catch (error) {
    if (isWorkflowExecutionInterruption(error)) throw error;
    await release();
    getLog().warn({ err: error, nodeId: node.id }, 'dag.checkout_copy_failed');
    await say(
      ctx,
      `\`${node.id}\` works in the checkout itself: its own copy could not be made (${failureReason(error)}).`
    );
    return dispatch(ctx);
  }
  const copyCtx: RunLayersContext = {
    ...ctx,
    cwd,
    ownCopy: true,
    checkoutHold: 'own',
    besideOthers: () => false,
    guardedLayerSnapshots: undefined,
    guardedScratchCleanup: false,
  };
  const excludes = checkoutSnapshotExcludes(ctx);
  let interrupted = false;
  try {
    const before = await snapshotGuardedNode(ctx, node, excludes);
    const result = await dispatch(copyCtx);
    const output = await assertCheckoutUntouched(
      ctx,
      node,
      excludes,
      before,
      result.output,
      (violation, completed) => recordCheckoutViolation(ctx, node, violation, completed)
    );
    return { ...result, output };
  } catch (error) {
    interrupted = isWorkflowExecutionInterruption(error);
    throw error;
  } finally {
    // A failure thrown past the dispatch is recorded on `ctx`, as the attempt that had begun.
    ctx.currentExecution = copyCtx.currentExecution;
    ctx.nodeInvocation = copyCtx.nodeInvocation;
    // Something of an interrupted step may still write; run-end release removes its copy.
    if (!interrupted) await release();
  }
}

/** Make the copy at `dir` and return the folder in it that stands for `ctx.cwd`. */
async function makeCopy(
  ctx: RunLayersContext,
  node: DagNode,
  state: CheckoutState,
  dir: string
): Promise<string> {
  const copy = await addCheckoutCopy(toWorktreePath(ctx.cwd), state, dir);
  const warnings = await ctx.deps.setUpCheckoutCopy?.({
    run: ctx.workflowRun,
    environment: ctx.config,
    checkout: copy.source,
    copy: copy.root,
  });
  // Setup may have changed files Git sees; the step is to see the checkout's.
  await restoreCheckoutCopy(copy.root, state);
  for (const warning of warnings ?? []) await say(ctx, `In the copy of \`${node.id}\`: ${warning}`);
  return copy.path;
}

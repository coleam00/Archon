import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readlink, unlink } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'path';
import { isPathInside } from '@archon/paths';
import { execFileAsync } from '@archon/git';
import { type DagNode, isExecNode, isAgentNode } from '../schemas';
import type { NodeExecutionResult } from '../node-record-serialization';
import { recordNodeState } from '../node-event-write';
import { finishNodeExecution } from '../node-execution';
import type { RunLayersContext } from './run-context';
import { getLog } from './log';

/**
 * Absolute directories a run writes into by engine design (artifacts, state, logs).
 * Changes under them never count against a node's `mutates_checkout: false`
 * assertion (#2771) — extend here if another engine-write root appears.
 */
export function checkoutSnapshotExcludes(
  artifactsDir: string,
  stateDir: string,
  logDir: string
): readonly string[] {
  return [artifactsDir, stateDir, logDir].map(d => resolvePath(d));
}

export function isInsideAny(absPath: string, dirs: readonly string[]): boolean {
  return dirs.some(d => isPathInside(d, absPath, { includeRoot: true, lexical: true }));
}

type CheckoutContent =
  | { kind: 'file'; value: string }
  | { kind: 'symlink'; value: string }
  | { kind: 'missing' | 'other'; value: number };

interface CheckoutEntry {
  status: string;
  content: CheckoutContent;
  absolute: string;
}

type CheckoutSnapshot = ReadonlyMap<string, CheckoutEntry>;

/** A guarded node's pre-run observation: its dirty paths, and HEAD when cleanup may run. */
interface GuardBaseline {
  paths: CheckoutSnapshot;
  head: string | undefined;
}

async function fingerprint(path: string): Promise<CheckoutContent> {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing', value: 0 };
    }
    throw error;
  }
  if (stat.isSymbolicLink()) return { kind: 'symlink', value: await readlink(path) };
  if (!stat.isFile()) return { kind: 'other', value: stat.mode };
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { kind: 'file', value: hash.digest('hex') };
}

/**
 * Observe Git-visible dirty paths, excluding engine-owned roots. Unavailable Git
 * or filesystem observations skip the assertion rather than compare partial data.
 */
export async function snapshotCheckout(
  cwd: string,
  excludeDirs: readonly string[]
): Promise<CheckoutSnapshot | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd, timeout: 10_000 }
    );
    const snapshot = new Map<string, CheckoutEntry>();
    if (stdout === '') return snapshot;
    // Keep cwd's lexical spelling: Git's absolute root may resolve aliases such as
    // macOS /var, while the engine's excluded roots retain that alias.
    const { stdout: root } = await execFileAsync('git', ['rev-parse', '--show-cdup'], {
      cwd,
      timeout: 10_000,
    });
    const repositoryRoot = resolvePath(cwd, root.replace(/\r?\n$/, ''));
    const records = stdout.split('\0');
    for (let i = 0; i < records.length - 1; i++) {
      const record = records[i];
      const status = record.slice(0, 2);
      const paths = [record.slice(3)];
      // Porcelain -z places the destination first and the rename/copy source next.
      if (status.includes('R') || status.includes('C')) paths.push(records[++i]);
      for (const path of paths) {
        const absolute = resolvePath(repositoryRoot, path);
        if (isInsideAny(absolute, excludeDirs) || snapshot.has(path)) continue;
        snapshot.set(path, { status, content: await fingerprint(absolute), absolute });
      }
    }
    return snapshot;
  } catch (error) {
    // A partial observation cannot establish that the checkout stayed unchanged.
    getLog().warn({ cwd, err: error }, 'dag_checkout_snapshot_unavailable');
    return undefined;
  }
}

/**
 * Take a `mutates_checkout: false` node's pre-run snapshot and record it in its
 * concurrent layer's snapshot set, so a sibling's violation can name it. Returns
 * `undefined` for an undeclared node: nothing to assert.
 */
export async function snapshotGuardedNode(
  ctx: Pick<RunLayersContext, 'cwd' | 'guardedLayerSnapshots' | 'guardedScratchCleanup'>,
  node: DagNode,
  excludeDirs: readonly string[]
): Promise<GuardBaseline | undefined> {
  if (node.mutates_checkout !== false) return undefined;
  ctx.guardedLayerSnapshots?.add(node.id);
  const [paths, head] = await Promise.all([
    snapshotCheckout(ctx.cwd, excludeDirs),
    ctx.guardedScratchCleanup === true ? readHead(ctx.cwd) : undefined,
  ]);
  return paths === undefined ? undefined : { paths, head };
}

/**
 * The commit HEAD names. `undefined` for an unborn HEAD or a failed read: that only
 * withholds scratch cleanup, so the node is judged exactly as without it.
 */
async function readHead(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '-q', '--verify', 'HEAD^{commit}'],
      {
        cwd,
        timeout: 10_000,
      }
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The changed paths when the whole change is new scratch (#6750): HEAD was born and did
 * not move (so nothing was committed, including an untracking), and every changed path
 * was absent from the pre-run dirty set, is untracked now, and is a file or symlink.
 * Any other change — a deletion, a staged or renamed path, an edit to a file that was
 * already dirty or untracked, a directory — returns `undefined`.
 */
function scratchOnly(
  before: GuardBaseline,
  after: GuardBaseline,
  changed: readonly string[]
): string[] | undefined {
  if (before.head === undefined || before.head !== after.head) return undefined;
  const scratch = changed.every(path => {
    const entry = after.paths.get(path);
    return (
      !before.paths.has(path) &&
      entry?.status === '??' &&
      (entry.content.kind === 'file' || entry.content.kind === 'symlink')
    );
  });
  return scratch ? [...changed] : undefined;
}

/**
 * Move a guarded node's scratch out of the checkout into
 * `<artifactsDir>/checkout-scratch/<step>/<invocation>/<path>`. Every file is copied
 * before any is removed, and the warning is recorded before the first removal, so a
 * failure never leaves a removed file unreported. Returns whether every file left the
 * checkout; on `false` the caller fails the node as for any other change.
 */
async function moveScratch(
  ctx: Pick<RunLayersContext, 'deps' | 'artifactsDir'>,
  execution: NonNullable<NodeExecutionResult['execution']>,
  paths: readonly string[],
  after: GuardBaseline
): Promise<boolean> {
  const root = resolvePath(
    ctx.artifactsDir,
    'checkout-scratch',
    execution.path,
    execution.invocation.id
  );
  try {
    const moves = paths.map(path => {
      const source = after.paths.get(path)?.absolute;
      const dest = resolvePath(root, path);
      // Porcelain paths are repository-relative; confine the copy anyway.
      if (source === undefined || !isPathInside(root, dest, { lexical: true })) {
        throw new Error(`Scratch path '${path}' does not resolve inside ${root}`);
      }
      return { path, source, dest };
    });
    for (const { source, dest } of moves) {
      await mkdir(dirname(dest), { recursive: true });
      await cp(source, dest, { verbatimSymlinks: true, errorOnExist: true, force: false });
    }
    await ctx.deps.store.persistWorkflowEvent({
      workflow_run_id: execution.runId,
      event_type: 'workflow_cleanup_warning',
      step_name: execution.path,
      data: {
        warnings: moves.map(
          ({ path, dest }) =>
            `Node \`${execution.path}\` declared \`mutates_checkout: false\` and left the new untracked file \`${path}\`; moved it out of the checkout to \`${dest}\`.`
        ),
      },
    });
    for (const { source } of moves) await unlink(source);
  } catch (err) {
    getLog().error(
      { err, step: execution.path, paths },
      'dag_mutates_checkout_scratch_move_failed'
    );
    return false;
  }
  getLog().warn({ step: execution.path, paths }, 'dag_mutates_checkout_scratch_moved');
  return true;
}

/**
 * A node whose `mutates_checkout: false` the engine enforces: exec and agent nodes.
 * Every other node may write to the checkout as far as layer scheduling knows.
 */
export function isCheckoutGuarded(node: DagNode): boolean {
  return node.mutates_checkout === false && (isExecNode(node) || isAgentNode(node));
}

/**
 * Enforce a node's `mutates_checkout: false` declaration (#2771): when the node ran
 * successfully but the pre-run snapshot changed, rewrite its result to a failure that
 * names the node and lists what moved, and persist the standard `node_failed` event so
 * the violation surfaces like any other node failure. Applied OUTSIDE the retry loop so
 * the failure is non-retryable by construction — retrying a node that provably mutates
 * would only multiply the damage. A node that already failed keeps its own attributable
 * outcome; an absent snapshot (`undefined`) means the check could not run and is skipped.
 *
 * One exception (#6750): when the run may clean up (`guardedScratchCleanup`: it holds
 * its registered worktree alone) and no other guarded node ran in this layer, a change
 * made only of new scratch (`scratchOnly`) is moved out of the checkout with a
 * `workflow_cleanup_warning`, and the node stays completed.
 */
export async function assertCheckoutUntouched(
  ctx: Pick<
    RunLayersContext,
    'cwd' | 'deps' | 'logDir' | 'artifactsDir' | 'guardedLayerSnapshots' | 'guardedScratchCleanup'
  >,
  node: DagNode,
  excludeDirs: readonly string[],
  before: GuardBaseline | undefined,
  result: NodeExecutionResult
): Promise<NodeExecutionResult> {
  const { deps, logDir, guardedLayerSnapshots } = ctx;
  if (node.mutates_checkout !== false || before === undefined || result.state !== 'completed') {
    return result;
  }
  const [afterPaths, afterHead] = await Promise.all([
    snapshotCheckout(ctx.cwd, excludeDirs),
    before.head !== undefined ? readHead(ctx.cwd) : undefined,
  ]);
  if (afterPaths === undefined) return result;
  const after: GuardBaseline = { paths: afterPaths, head: afterHead };
  const changed = [...new Set([...before.paths.keys(), ...after.paths.keys()])].filter(path => {
    const a = before.paths.get(path);
    const b = after.paths.get(path);
    return (
      a === undefined ||
      b === undefined ||
      a.status !== b.status ||
      a.content.kind !== b.content.kind ||
      a.content.value !== b.content.value
    );
  });
  if (changed.length === 0) return result;
  const alone = [...(guardedLayerSnapshots ?? [])].every(id => id === node.id);
  const scratch = alone ? scratchOnly(before, after, changed) : undefined;
  if (
    scratch !== undefined &&
    result.execution !== undefined &&
    (await moveScratch(ctx, result.execution, scratch, after))
  ) {
    return result;
  }
  const changedPaths = changed.sort().slice(0, 10).join(', ');
  const concurrentGuardedSiblings = [...(guardedLayerSnapshots ?? [])].filter(id => id !== node.id);
  const error =
    concurrentGuardedSiblings.length === 0
      ? `Node \`${node.id}\` declared \`mutates_checkout: false\` but modified the working tree: ${changedPaths}`
      : `Node \`${node.id}\` declared \`mutates_checkout: false\`, and the working tree changed; the guarded siblings ${concurrentGuardedSiblings.map(id => `\`${id}\``).join(', ')} also ran in this parallel layer, so the change may not be this node's alone: ${changedPaths}`;
  getLog().error({ nodeId: node.id, changed: changedPaths }, 'dag_mutates_checkout_violation');
  if (result.execution === undefined) {
    throw new Error(`Node '${node.id}' completed without its execution record`);
  }
  // This amends an already-recorded attempt. Keep its facts without charging its spend twice.
  const amended = await recordNodeState(
    { store: deps.store, logDir },
    finishNodeExecution(
      { ...result.execution, accounting: 'amendment' },
      { status: 'failed', error, failureKind: 'output_contract' },
      {
        output: {
          text: result.output,
          structured: result.structuredOutput,
          declaredOutputPaths: result.declaredOutputPaths,
        },
      }
    )
  );
  // Retry accounting is the accumulated cost of all attempts, not only the amended last one.
  return {
    ...amended,
    costUsd: result.costUsd,
    costPartial: result.costPartial,
    tokens: result.tokens,
    tokensUnknown: result.tokensUnknown,
  };
}

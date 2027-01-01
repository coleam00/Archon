/**
 * The run state a DAG pass starts from: outputs of nodes a prior pass completed, the
 * cross-run session scopes (the launching thread's and the item's), and the provider sessions named resumes fork.
 */
import type { WorkflowDeps } from '../deps';
import type {
  DagNode,
  NodeOutput,
  ResolvedWorkflow,
  WorkflowRun,
  WorkflowRunNodeSession,
} from '../schemas';
import {
  definedOutputPaths,
  isLoopGroupNode,
  isNodeContextResume,
  isNodeContextSame,
  persistScopeKey,
  runMayPersistSessions,
} from '../schemas';
import type { PersistedNodeOutput } from '../store';
import { getLog } from './log';
import { exportCheckpointKey, exportableSources, exportedSessionKey } from './resume-lineage';
import type { PersistScope, SequentialSessionCursor } from './run-context';

export interface RestoredRunState {
  nodeOutputs: Map<string, NodeOutput>;
  persistScope: PersistScope | undefined;
  itemScope: PersistScope | undefined;
  forkableSessionNodeIds: ReadonlySet<string>;
  nodeSessionHandles: Map<string, SequentialSessionCursor>;
}

export function restoreRunState(
  store: WorkflowDeps['store'],
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput> | undefined,
  priorNodeSessions: readonly WorkflowRunNodeSession[] | undefined
): RestoredRunState {
  const nodeOutputs = priorNodeOutputs(workflow, workflowRun, priorCompletedNodes);
  const forkableSessionNodeIds = collectForkableSessionNodes(workflow.nodes);
  const nodeSessionHandles = new Map<string, SequentialSessionCursor>();
  for (const row of priorNodeSessions ?? []) {
    // The completed-output snapshot is the authority for which nodes actually
    // survived the previous pass. Never resurrect a handle without its completion.
    if (forkableSessionNodeIds.has(row.node_id) && nodeOutputs.has(row.node_id)) {
      nodeSessionHandles.set(row.node_id, handleOf(row));
    }
  }
  // A group's export belongs to the invocation whose completion published it.
  for (const [key, checkpointKey] of restorableExports(workflow.nodes, nodeOutputs)) {
    const row = priorNodeSessions?.find(candidate => candidate.node_id === checkpointKey);
    if (row !== undefined) nodeSessionHandles.set(key, handleOf(row));
  }
  return {
    nodeOutputs,
    persistScope: openPersistScope(store, workflow, workflowRun),
    itemScope: openItemScope(store, workflow, workflowRun),
    forkableSessionNodeIds,
    nodeSessionHandles,
  };
}

/**
 * A completed node's output as a fresh pass would have exposed it, rebuilt from its stored
 * result. `node` is undefined for a stored step the caller's node list does not hold, such as
 * a loop body row in a resumed run.
 *
 * The loaded definition owns the declared field paths, as it does at load time (#2091), also
 * over a row an older binary wrote with top-level fields only. The stored paths serve a step
 * whose definition states none: a `workflow:` node's contract is the CHILD's (#2453), and a
 * wait node's is fixed by the engine. A loop_group declares none; its `output_format` is
 * ignored.
 *
 * `structuredOutput` is the stored logical value (#2637). A row without one keeps the
 * text-parse fallback.
 */
export function restoredNodeOutput(
  node: DagNode | undefined,
  prior: PersistedNodeOutput
): NodeOutput {
  const declaredOutputPaths =
    (node !== undefined ? definedOutputPaths(node) : undefined) ?? prior.declaredOutputPaths;
  return {
    state: 'completed',
    output: prior.output,
    ...(prior.structuredOutput !== undefined ? { structuredOutput: prior.structuredOutput } : {}),
    ...(declaredOutputPaths !== undefined ? { declaredOutputPaths } : {}),
    ...(prior.execution !== undefined ? { execution: prior.execution } : {}),
  };
}

/**
 * Pre-populate nodeOutputs from prior run so already-completed nodes are
 * treated as done for trigger-rule and $nodeId.output substitution purposes.
 * Nodes flagged `always_run: true` are excluded — they re-execute on resume
 * and downstream consumers must see the fresh output, not the cached one.
 */
function priorNodeOutputs(
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  priorCompletedNodes: ReadonlyMap<string, PersistedNodeOutput> | undefined
): Map<string, NodeOutput> {
  const nodeOutputs = new Map<string, NodeOutput>();
  if (!priorCompletedNodes || priorCompletedNodes.size === 0) return nodeOutputs;
  const nodesById = new Map(workflow.nodes.map(n => [n.id, n]));
  let prepopulatedCount = 0;
  for (const [nodeId, prior] of priorCompletedNodes) {
    const node = nodesById.get(nodeId);
    if (node?.always_run) continue;
    nodeOutputs.set(nodeId, restoredNodeOutput(node, prior));
    prepopulatedCount++;
  }
  getLog().info(
    {
      workflowRunId: workflowRun.id,
      priorCompletedCount: priorCompletedNodes.size,
      prepopulatedCount,
      alwaysRunResumedCount: priorCompletedNodes.size - prepopulatedCount,
    },
    'dag.workflow_resume_prepopulated'
  );
  return nodeOutputs;
}

/**
 * Per-node session persistence across workflow re-runs, keyed by the thread that
 * launched the run (see `persistScopeKey`). An empty key would scope every invocation
 * to the same blank scope, so persistence is skipped in that case.
 */
function openPersistScope(
  store: WorkflowDeps['store'],
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun
): PersistScope | undefined {
  const key = persistScopeKey(workflowRun);
  if (!key || !runMayPersistSessions(workflow)) return undefined;
  return openScope(store, workflow.name, key);
}

/**
 * The run's item scope, which `context: same` nodes continue from across runs. A run
 * without an item has none: those nodes then continue only between loop rounds. The key
 * is prefixed so it never equals a thread scope key, which is a bare conversation id.
 */
function openItemScope(
  store: WorkflowDeps['store'],
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun
): PersistScope | undefined {
  if (workflowRun.item_id === null || !runMayContinueItemSessions(workflow.nodes)) return undefined;
  return openScope(store, workflow.name, `item:${workflowRun.item_id}`);
}

/** Read a scope's rows once, at run start (#2667). */
function openScope(store: WorkflowDeps['store'], workflowName: string, key: string): PersistScope {
  const sessionsAtStart = store.listWorkflowNodeSessions({
    workflow_name: workflowName,
    scope_key: key,
  });
  // A persisted node that never dispatches (skipped by `when:`, or after a failure)
  // never awaits this; a failed read must not become an unhandled rejection there.
  // Nodes that await it still see the rejection.
  sessionsAtStart.catch(() => undefined);
  return { key, workflowName, sessionsAtStart };
}

/**
 * True when some node, loop_group bodies included, declares `context: same`, or a
 * composed fan-out could, since its body resolves only when it runs.
 */
function runMayContinueItemSessions(nodes: readonly DagNode[]): boolean {
  return nodes.some(
    node =>
      node.kind === 'compose_fan_out' ||
      isNodeContextSame(node.context) ||
      (isLoopGroupNode(node) && runMayContinueItemSessions(node.loop_group.nodes))
  );
}

/**
 * Nodes whose completed provider session a `context: { resume }` node may fork, loop_group
 * bodies included: every named source, and every node that itself resumes one, since a
 * later resumer of the same source continues it (#6470).
 */
function collectForkableSessionNodes(nodes: readonly DagNode[]): Set<string> {
  const forkable = new Set<string>();
  const collect = (level: readonly DagNode[]): void => {
    for (const node of level) {
      if (isNodeContextResume(node.context)) {
        forkable.add(node.context.resume);
        forkable.add(node.id);
      }
      if (isLoopGroupNode(node)) collect(node.loop_group.nodes);
    }
  };
  collect(nodes);
  return forkable;
}

/**
 * Each export a completed top-level group's restored invocation may have published: its
 * handle key, and the checkpoint row that invocation would have written.
 */
function restorableExports(
  nodes: readonly DagNode[],
  nodeOutputs: ReadonlyMap<string, NodeOutput>
): Map<string, string> {
  const exports = new Map<string, string>();
  for (const node of nodes) {
    const invocationId = nodeOutputs.get(node.id)?.execution?.invocation.id;
    if (!isLoopGroupNode(node) || invocationId === undefined) continue;
    for (const sourceId of exportableSources(node)) {
      exports.set(
        exportedSessionKey(node.id, sourceId),
        exportCheckpointKey(node.id, sourceId, invocationId)
      );
    }
  }
  return exports;
}

function handleOf(row: WorkflowRunNodeSession): SequentialSessionCursor {
  return {
    sessionId: row.provider_session_id,
    provider: row.provider,
    ...(row.provider_turn_id ? { turnId: row.provider_turn_id } : {}),
  };
}

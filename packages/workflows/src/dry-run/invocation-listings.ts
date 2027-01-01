import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ARTIFACTS_ENGINE_SUBDIR } from '@archon/paths';
import { writeArtifactFile } from '../artifact-writes';
import { writeNodeArtifactsListing } from '../artifacts-index';
import type { InvocationListings } from '../invocation-listings';
import { templateToken, type TemplateToken } from '../output-ref';
import type { NodeOutput } from '../schemas';
import type { NodeOutcome } from '../schemas/node-outcomes';
import { nodeOutcomesListingSchema } from '../schemas/node-outcomes';
import { DRY_RUN_ID, simulatedNodePath, type DryRunContext } from './context';

/**
 * Why node `nodeId` gets no listings, or undefined when it gets them. Executed code never reads
 * a generated placeholder, and a listing that leaves one out is not what a run would hand over.
 * So once a reached node has a placeholder output, both files are withheld. `own` is the output
 * of a loop that is not recorded yet when its check runs.
 */
export function withheldListingsReason(
  ctx: DryRunContext,
  nodeId: string,
  own?: NodeOutput
): string | undefined {
  const unlisted = new Set(ctx.unlistedNodes);
  if (own !== undefined && ctx.generatedOutputs.has(own))
    unlisted.add(simulatedNodePath(nodeId, ctx));
  if (unlisted.size === 0) return undefined;
  return `$NODE_OUTCOMES_FILE and $TYPED_ARTIFACTS_FILE are empty for node '${nodeId}' because these nodes have a generated placeholder as output: ${[...unlisted].sort().join(', ')}. Write a stub for each if the code reads either file`;
}

/** Refuses executed text that names a listing file while the files are withheld. */
export function withheldListingToken(
  ctx: DryRunContext,
  nodeId: string,
  own?: NodeOutput
): TemplateToken {
  return templateToken(
    String.raw`\$(?:(?:TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\b|\{(?:TYPED_ARTIFACTS_FILE|NODE_OUTCOMES_FILE)\})`,
    () => {
      const withheld = withheldListingsReason(ctx, nodeId, own);
      if (withheld !== undefined) throw new Error(withheld);
      return '';
    }
  );
}

/** Writes the two listings executed code of node `nodeId` reads, or returns empty paths when withheld. */
export async function writeDryRunInvocationListings(
  ctx: DryRunContext,
  nodeId: string,
  own?: NodeOutput
): Promise<InvocationListings> {
  if (withheldListingsReason(ctx, nodeId, own) !== undefined)
    return { typedArtifactsFile: '', nodeOutcomesFile: '' };
  const typedArtifactsFile = await writeNodeArtifactsListing(ctx.artifactsDir, DRY_RUN_ID);
  const nodeOutcomesFile = join(
    ctx.artifactsDir,
    RUN_ARTIFACTS_ENGINE_SUBDIR,
    'node-outcomes',
    `${randomUUID()}.json`
  );
  const nodes = dryRunNodeOutcomes(ctx, nodeId);
  const listing = nodeOutcomesListingSchema.parse({
    run_id: DRY_RUN_ID,
    first_failed_node: nodes.find(node => node.state === 'failed')?.node_id ?? null,
    nodes,
  });
  await writeArtifactFile(nodeOutcomesFile, JSON.stringify(listing, null, 2));
  return { typedArtifactsFile, nodeOutcomesFile };
}

/**
 * The same observation a live run hands a node: every graph node starts pending, recorded
 * outcomes replace their entry, and the invocation that reads the listing is running, as is
 * each loop group around it. Without the pending entries a predicate over
 * `$NODE_OUTCOMES_FILE` takes a different route in a fixture than it does live.
 */
function dryRunNodeOutcomes(ctx: DryRunContext, nodeId: string): NodeOutcome[] {
  const nodes: NodeOutcome[] = ctx.workflow.nodes.map(node => ({
    node_id: node.id,
    state: 'pending',
  }));
  const index = new Map(nodes.map(node => [outcomeKey(node), node]));
  for (const outcome of ctx.nodeOutcomes) {
    const key = outcomeKey(outcome);
    const existing = index.get(key);
    if (existing === undefined) {
      nodes.push(outcome);
      index.set(key, outcome);
    } else {
      Object.assign(existing, outcome);
    }
  }
  for (const running of runningInvocations(ctx, nodeId)) {
    const existing = index.get(outcomeKey(running));
    if (existing === undefined) nodes.push(running);
    else Object.assign(existing, running);
  }
  return nodes;
}

/** The loop groups around node `nodeId`, outermost first, then the node itself. */
function runningInvocations(ctx: DryRunContext, nodeId: string): NodeOutcome[] {
  return [...ctx.loopGroupPath.map(frame => frame.groupId), nodeId].map((_, depth, ids) => ({
    node_id: ids.slice(0, depth + 1).join('.'),
    state: 'running',
    ...(depth > 0 ? { loop_group_path: ctx.loopGroupPath.slice(0, depth) } : {}),
  }));
}

function outcomeKey(outcome: Pick<NodeOutcome, 'node_id' | 'loop_group_path'>): string {
  return `${outcome.node_id}\u0000${JSON.stringify(outcome.loop_group_path ?? [])}`;
}

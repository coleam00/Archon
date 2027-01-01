import type { NodeFailureKind } from '../../../schemas/node-execution';
import type {
  ComposeFanOutNode,
  DagNode,
  IncludeDirective,
  ResolvedWorkflow,
} from '../../../schemas';
import { parseWholeInputsRef, type JsonValue } from '../../../output-ref';
import {
  readComposedMeta,
  readForwardedFanOutWith,
  type IncludeCommandContent,
} from '../../../compiled-command';
import {
  boundaryIdComponent,
  instantiateResolvedInclude,
  type PackIdentity,
} from '../../../include/inline';
import { buildInstanceSnapshots, type FanOutInstanceSnapshot } from '../../../fan-out-identity';
import { checkSettingInputs, settingProblemsText } from '../../../pack-setting-value';
import { checksSettings } from '../../../schemas/given-inputs';
import { getLog } from '../../log';
import { type RunLayersContext } from '../../run-context';
import { resolveFanOutStaticInputs } from '../fan-out-shared';

/** A composed fan-out failure: the error to record and its kind. */
export interface ComposeFanOutFailure {
  error: string;
  failureKind: NodeFailureKind;
}

function snapshotsDiffer(
  persisted: readonly FanOutInstanceSnapshot[],
  computed: readonly FanOutInstanceSnapshot[]
): boolean {
  return (
    persisted.length !== computed.length ||
    persisted.some((snapshot, index) => {
      const current = computed[index];
      return (
        snapshot.identity !== current?.identity ||
        JSON.stringify(snapshot.item) !== JSON.stringify(current?.item)
      );
    })
  );
}

/**
 * The instance set this pass executes. A fresh fan-out freezes every resolved binding
 * together with its item and persists the set before any instance starts, so a resumed
 * run never combines completed work from old bindings with a retried instance resolved
 * from changed upstream output. A value that a setting of the block's pack refuses fails the
 * node here, before any instance spends. Once a set is persisted it owns the instances; the
 * current items only feed a drift warning.
 */
export async function planComposeInstances(
  node: ComposeFanOutNode,
  ctx: RunLayersContext,
  fanOut: ComposeFanOutNode['fan_out'],
  fanOutScopeName: string,
  definition: ResolvedWorkflow,
  currentItems: { items: JsonValue[] } | { error: string },
  persistedSnapshots: readonly FanOutInstanceSnapshot[] | undefined
): Promise<{ snapshots: readonly FanOutInstanceSnapshot[] } | ComposeFanOutFailure> {
  const parentRun = ctx.workflowRun;
  if (persistedSnapshots !== undefined) {
    // Only compare item identity for drift diagnostics. The persisted input map is the
    // authority on resume, so current `with:` references are intentionally not resolved.
    const computed =
      'items' in currentItems
        ? buildInstanceSnapshots(currentItems.items, {}, fanOut.as)
        : [...persistedSnapshots];
    if (snapshotsDiffer(persistedSnapshots, computed)) {
      getLog().warn(
        { parentRunId: parentRun.id, nodeId: node.id },
        'workflow.compose_fan_out_using_persisted_instances'
      );
    }
    return { snapshots: persistedSnapshots };
  }

  // An implicit same-pack forward still standing as `$INPUTS.<name>` reaches the run's own
  // setting. It is left out of the snapshot, so each instance's same-pack instantiation
  // forwards it again as a reference, exactly as a static include does. Resolved here, its
  // value would be spliced into text surfaces at instantiation, and a `when:` such as
  // `$INPUTS.enabled == true` would become the unparseable `true == true`.
  const forwarded = readForwardedFanOutWith(node);
  const withMap = Object.entries(node.with ?? {}).filter(
    ([name, value]) =>
      !(
        forwarded.includes(name) &&
        typeof value === 'string' &&
        parseWholeInputsRef(value) === name
      )
  );
  const staticInputs = resolveFanOutStaticInputs(
    { id: node.id, with: Object.fromEntries(withMap) },
    ctx
  );
  if ('error' in staticInputs) {
    return {
      error: staticInputs.error,
      failureKind: 'config',
    };
  }
  if ('error' in currentItems) {
    throw new Error('unreachable: fresh composed fan-out has no resolved item list');
  }
  const snapshots: FanOutInstanceSnapshot[] = [];
  for (const snapshot of buildInstanceSnapshots(
    currentItems.items,
    staticInputs.inputs,
    fanOut.as
  )) {
    const { values, problems } = checkSettingInputs(snapshot.inputs, definition, () =>
      checksSettings(parentRun)
    );
    if (problems.length > 0) {
      return {
        error: `composed fan-out node '${node.id}', item ${String(snapshot.ordinal)}: the composed block '${definition.name}' reads settings of its pack: ${settingProblemsText(problems)}`,
        failureKind: 'config',
      };
    }
    snapshots.push({ ...snapshot, inputs: values });
  }
  try {
    await ctx.deps.store.persistWorkflowEvent({
      workflow_run_id: parentRun.id,
      event_type: 'fan_out_instances',
      step_name: fanOutScopeName,
      data: { instances: snapshots },
    });
  } catch (err) {
    const error =
      `composed fan-out node '${node.id}' could not persist its item snapshot before ` +
      `execution: ${(err as Error).message}`;
    return {
      error,
      failureKind: 'unknown',
    };
  }
  return { snapshots };
}

/**
 * Instantiate ONE composed fan-out item through the same narrow primitive used by a
 * static include. The target closure was already resolved and validated at load time;
 * only input materialization and instance namespacing vary per item.
 */
export function expandComposeInstance(
  node: ComposeFanOutNode,
  identity: string,
  inputs: Record<string, JsonValue>,
  definition: ResolvedWorkflow,
  commandContents: ReadonlyMap<string, IncludeCommandContent>,
  // The pack of the workflow that authored `node`, as its load-time instantiation saw it.
  includerPack: PackIdentity,
  includeId = `${boundaryIdComponent(node.id)}/${boundaryIdComponent(identity)}`
): { nodes: DagNode[]; primarySink: string } | { error: string } {
  const directiveId = `${node.id}__${identity}`;
  const directive: IncludeDirective = {
    id: directiveId,
    kind: 'include',
    include: node.include,
    ...(Object.keys(inputs).length > 0 ? { with: inputs } : {}),
  };
  // The directive id is generated per item; the inner nodes name the fan-out node's
  // authored include path instead, which an enclosing include already recorded on it.
  const origin = readComposedMeta(node);
  const expanded = instantiateResolvedInclude(directive, definition, {
    commandContents,
    includeId,
    includes: origin !== undefined ? [...origin.includes, origin.nodeId] : [node.id],
    includerPack,
    // The target was resolved for a run already going, by the catalog read as admitted.
    admittedRun: true,
  });
  const primarySink = expanded.primarySink;
  if (primarySink === '') {
    return { error: `composed block '${definition.name}' has no sink node` };
  }
  return { nodes: expanded.namespaced, primarySink };
}

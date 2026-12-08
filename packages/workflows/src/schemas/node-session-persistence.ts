import type { ProviderCapabilities } from '@archon/provider-contract';
import type { DagNode } from './dag-node';
import { isNodeContextSame } from './dag-node-base';
import type { IncludeDirective } from './include-node';
import { isIncludeDirective } from './node-guards';

/**
 * True for node types that invoke a provider and therefore participate in cross-run
 * session persistence (`persist_session`). exec, gate, halt, loop, and loop_group
 * nodes are excluded — they either make no provider call or manage their own
 * per-iteration sessions. Every caller that reasons about persistence eligibility
 * reads this, so the exclusion list lives in one place.
 */
export function isPersistableNode(node: DagNode): boolean {
  return node.kind === 'agent';
}

/**
 * True when a node participates in cross-run session persistence: a persistable node
 * whose context is neither `'fresh'` nor `'same'`, with `persist_session: true` set
 * directly or inherited from the workflow-level `persist_sessions` default. The session
 * capability check ({@link sessionCapabilityProblem}), the executor's session lookup and
 * upsert, the #1846 scope-artifact mirror, and `runMayPersistSessions` all gate on this
 * one predicate.
 */
export function nodeUsesPersistedScope(node: DagNode, workflowPersistSessions: boolean): boolean {
  if (!isPersistableNode(node)) return false;
  // `fresh` opts out of cross-run memory; `same` carries its own, scoped to the run's item.
  if (node.context === 'fresh' || node.context === 'same') return false;
  const nodePersist = 'persist_session' in node ? node.persist_session : undefined;
  return nodePersist ?? workflowPersistSessions;
}

/**
 * True when a run of this workflow may use cross-run session persistence: some node
 * uses it, or a composed fan-out could, since its body resolves only when it runs.
 * The executor's run-start session read, the scope-artifact dir, and run telemetry
 * all gate on this.
 */
export function runMayPersistSessions(workflow: {
  nodes: readonly (DagNode | IncludeDirective)[];
  persist_sessions?: boolean;
}): boolean {
  const workflowPersistSessions = workflow.persist_sessions === true;
  return workflow.nodes.some(
    node =>
      !isIncludeDirective(node) &&
      (node.kind === 'compose_fan_out' || nodeUsesPersistedScope(node, workflowPersistSessions))
  );
}

/**
 * What a provider does with a session an earlier run persisted. Only a fork gives the
 * run its own copy; a provider that resumes in place would let two concurrent runs
 * write into one conversation, so its node starts fresh instead (`'fresh'`). The
 * executor continues only on `'fork'`.
 */
export function persistedSessionHandling(
  caps: Pick<ProviderCapabilities, 'sessionResume' | 'sessionFork'>
): 'unsupported' | 'fresh' | 'fork' {
  if (!caps.sessionResume) return 'unsupported';
  return caps.sessionFork === true ? 'fork' : 'fresh';
}

/** What a node's session declaration meets on its resolved provider. */
interface SessionCapabilityProblem {
  level: 'error' | 'warning';
  message: string;
}

/**
 * Whether an agent node's `context: same` or cross-run `persist_session` can work on the
 * provider it resolves to: an error for a provider without session resume, a warning for
 * one that resumes in place (each run then starts fresh). The run's capability
 * preflight refuses on the error, the node's dispatch throws it, and `archon validate`
 * reports both; the provider is the resolved one, so a tier or `@alias` counts.
 */
export function sessionCapabilityProblem(
  node: DagNode,
  workflowPersistSessions: boolean,
  provider: string,
  caps: Pick<ProviderCapabilities, 'sessionResume' | 'sessionFork'>
): SessionCapabilityProblem | undefined {
  if (node.kind !== 'agent') return undefined;
  const same = isNodeContextSame(node.context);
  if (!same && !nodeUsesPersistedScope(node, workflowPersistSessions)) return undefined;
  const handling = persistedSessionHandling(caps);
  if (handling === 'fork') return undefined;
  if (same) {
    return handling === 'unsupported'
      ? {
          level: 'error',
          message: `Node '${node.id}' has context: same but resolved provider '${provider}' does not support sessionResume. Use another context, or a provider with sessionResume capability.`,
        }
      : {
          level: 'warning',
          message: `Node '${node.id}': provider '${provider}' cannot fork a session, so context: same continues the node's previous loop round but never a session from an earlier run; each run starts fresh.`,
        };
  }
  return handling === 'unsupported'
    ? {
        level: 'error',
        message: `Node '${node.id}' has persist_session: true but resolved provider '${provider}' does not support sessionResume. Remove persist_session, or use a provider with sessionResume capability.`,
      }
    : {
        level: 'warning',
        message: `Node '${node.id}': provider '${provider}' cannot fork a session, so persist_session never continues an earlier run's session and every run starts fresh. Use a provider with sessionFork, or pass state between runs through artifacts.`,
      };
}

/**
 * Whether a `context.resume` consumer on `provider` can fork its source's session: the
 * source must run on the same provider (`sourceProvider`, undefined when it is not known
 * yet), and that provider must fork sessions. Dispatch throws this message, and the run's
 * capability preflight and `archon validate` report it before the source runs.
 */
export function namedResumeProblem(
  nodeId: string,
  sourceLabel: string,
  sourceProvider: string | undefined,
  provider: string,
  caps: Pick<ProviderCapabilities, 'sessionResume' | 'sessionFork'>
): string | undefined {
  if (sourceProvider !== undefined && sourceProvider !== provider) {
    return `Node '${nodeId}' cannot resume ${sourceLabel}: source provider '${sourceProvider}' does not match resolved provider '${provider}'.`;
  }
  if (persistedSessionHandling(caps) !== 'fork') {
    return `Node '${nodeId}' cannot resume ${sourceLabel}: resolved provider '${provider}' does not support immutable session forks.`;
  }
  return undefined;
}

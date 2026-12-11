import type {
  AgentNode,
  DagNode,
  GateNode,
  IncludeDirective,
  LoopGroupNode,
  LoopNode,
} from '../schemas';
import { gateReworkNode } from '../gate-rework';
import { readComposedFanOutBody } from '../compiled-command';

/**
 * How a node can reach a provider. Agent and loop nodes invoke one; a loop_group scopes
 * the provider its body inherits; an approval gate reaches one only through its
 * `on_reject` rework turn, carried here as the agent node that turn runs. Every other
 * kind is execution or coordination and never calls a provider.
 *
 * This lives in its own module because it is the one owner of that classification and
 * both `capability-preflight.ts` and `provider-resolution.ts` read it: a node kind that
 * invokes a provider must still be refused for a capability it names, even when the
 * kind never applies the field itself.
 */
export type ProviderInvocation =
  | { kind: 'invokes'; node: AgentNode | LoopNode }
  | { kind: 'group'; node: LoopGroupNode }
  | { kind: 'gate_rework'; node: GateNode; rework: AgentNode }
  /** A composed fan-out: each instance runs `body` in the fan-out's own scope. */
  | { kind: 'composed'; body: readonly DagNode[] }
  | { kind: 'none' };

/**
 * The one classification both preflight walkers select nodes by: the capability walker
 * in `capability-preflight.ts` and the credential walker in `run-preflight.ts`. The
 * switch is exhaustive, so a new node kind does not compile until it is classified here.
 */
export function providerInvocation(node: DagNode | IncludeDirective): ProviderInvocation {
  switch (node.kind) {
    case 'agent':
    case 'loop':
      return { kind: 'invokes', node };
    case 'loop_group':
      return { kind: 'group', node };
    case 'gate': {
      const rework = node.decisions.find(d => d.rework !== undefined)?.rework;
      return rework
        ? { kind: 'gate_rework', node, rework: gateReworkNode(node, rework.prompt) }
        : { kind: 'none' };
    }
    case 'compose_fan_out': {
      const body = readComposedFanOutBody(node);
      return body ? { kind: 'composed', body } : { kind: 'none' };
    }
    case 'exec':
    case 'halt':
    case 'wait':
    case 'workflow':
    case 'include':
      return { kind: 'none' };
  }
}

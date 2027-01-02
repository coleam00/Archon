import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import type {
  AgentNode,
  AuthoredLoopGroupNode,
  AuthoredNode,
  DagNode,
  LoopGroupNode,
} from '../schemas';
import { readComposedFanOutBody } from '../compiled-command';

/**
 * How a node can reach a provider. Agent nodes invoke one; a loop scopes
 * the provider its body inherits. Every other kind is execution or coordination and
 * never calls a provider.
 *
 * This lives in its own module because it is the one owner of that classification and
 * both `capability-preflight.ts` and `provider-resolution.ts` read it: a node kind that
 * invokes a provider must still be refused for a capability it names, even when the
 * kind never applies the field itself.
 */
export type ProviderInvocation<Group extends AuthoredLoopGroupNode = LoopGroupNode> =
  | { kind: 'invokes'; node: AgentNode }
  | { kind: 'group'; node: Group }
  /** A composed fan-out: each instance runs `body` in the fan-out's own scope. */
  | { kind: 'composed'; body: readonly DagNode[] }
  | { kind: 'none' };

/**
 * The one classification both preflight walkers select nodes by: the capability walker
 * in `capability-preflight.ts` and the credential walker in `run-preflight.ts`. The
 * switch is exhaustive, so a new node kind does not compile until it is classified here.
 * Include expansion classifies authored nodes with it too; a group comes back as given, so
 * a resolved node's group is a resolved one.
 */
export function providerInvocation(node: DagNode): ProviderInvocation;
export function providerInvocation(node: AuthoredNode): ProviderInvocation<AuthoredLoopGroupNode>;
export function providerInvocation(node: AuthoredNode): ProviderInvocation<AuthoredLoopGroupNode> {
  switch (node.kind) {
    case 'agent':
      return { kind: 'invokes', node };
    case STORED_LOOP_KIND:
      return { kind: 'group', node };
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

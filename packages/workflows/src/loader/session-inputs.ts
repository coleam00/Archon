import { INPUTS_REF } from '../output-ref';
import { isIncludeDirective, isLoopGroupNode } from '../schemas';
import type { DagNode, IncludeDirective } from '../schemas';
import { visitNodeTemplateSlots } from '../template-walker';

/** The first session input `value` names, searching arrays and objects. */
export function referencedSessionInput(
  value: unknown,
  sessionInputs: ReadonlySet<string>
): string | undefined {
  if (typeof value === 'string') {
    for (const [, name] of value.matchAll(INPUTS_REF)) {
      if (name !== undefined && sessionInputs.has(name)) return name;
    }
  } else if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) {
      const name = referencedSessionInput(nested, sessionInputs);
      if (name !== undefined) return name;
    }
  }
  return undefined;
}

/** A node that reads a session input as a value, which no position may do. */
export function sessionValueError(
  nodes: readonly (DagNode | IncludeDirective)[],
  sessionInputs: ReadonlySet<string>
): string | null {
  if (sessionInputs.size === 0) return null;
  for (const node of nodes) {
    let error: string | null = null;
    const check = (value: unknown, path: string): void => {
      if (error !== null) return;
      const name = referencedSessionInput(value, sessionInputs);
      if (name !== undefined) {
        error = `Node '${node.id}' reads session input '${name}' in '${path}': a session input may be named only in context.resume or passed to another session input`;
      }
    };
    if (isIncludeDirective(node)) {
      check(node.when, 'when');
      // The target's input contract determines which with values are legal.
    } else {
      visitNodeTemplateSlots(node, slot => check(slot.value, slot.path), {
        recursive: false,
        bindingVisitor: binding => check(binding.value, binding.path),
        valueVisitor: slot => check(slot.value, slot.path),
      });
      if (error === null && isLoopGroupNode(node)) {
        error = sessionValueError(node.loop_group.nodes, sessionInputs);
      }
    }
    if (error !== null) return error;
  }
  return null;
}

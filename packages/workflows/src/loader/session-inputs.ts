import { readSessionArgument } from '../compiled-command';
import { INPUTS_REF, parseWholeInputsRef } from '../output-ref';
import { isIncludeDirective, isLoopGroupNode, isNodeContextResume } from '../schemas';
import type { DagNode, IncludeDirective } from '../schemas';
import { visitNodeTemplateSlots } from '../template-walker';

/** The subject of a resume error: the caller's session input when one chose the source. */
export function resumeSubject(node: DagNode | IncludeDirective): string {
  const argument = readSessionArgument(node);
  return argument === undefined
    ? `Node '${node.id}' context.resume`
    : `Node '${argument.include}' session input '${argument.input}' (resumed by '${node.id}')`;
}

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
        error = `Node '${node.id}' reads session input '${name}' in '${path}': a session input cannot be read as a value; pass it only to another session input or to context.resume`;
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

/**
 * A warning for each session input that no node resumes and no include passes on. Such
 * an input is still required, so every caller must pass a session that nothing uses.
 */
export function unusedSessionInputWarnings(
  workflowName: string,
  nodes: readonly (DagNode | IncludeDirective)[],
  sessionInputs: ReadonlySet<string>
): string[] {
  const unused = new Set(sessionInputs);
  const markUsed = (value: unknown): void => {
    const name = typeof value === 'string' ? parseWholeInputsRef(value) : undefined;
    if (name !== undefined) unused.delete(name);
  };
  const visit = (list: readonly (DagNode | IncludeDirective)[]): void => {
    for (const node of list) {
      if (isIncludeDirective(node)) {
        for (const value of Object.values(node.with ?? {})) markUsed(value);
        continue;
      }
      if (isNodeContextResume(node.context)) markUsed(node.context.resume);
      if (isLoopGroupNode(node)) visit(node.loop_group.nodes);
    }
  };
  if (unused.size > 0) visit(nodes);
  return [...unused].map(
    name =>
      `Workflow '${workflowName}': session input '${name}' is never resumed: no node's context.resume names $INPUTS.${name} and no include passes it on, but every caller must still pass it`
  );
}

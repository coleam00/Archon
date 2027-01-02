import { isWaitNode, type DagNode } from '../schemas';
import { waitCondition } from '../schemas/wait-node';
import { USER_CONTROLLED_VARIABLES } from '../user-controlled-variables';
import { ENGINE_CONTROLLED_VARIABLES } from '../engine-controlled-variables';
import { WAIT_QUESTION_VARIABLES } from '../workflow-variables';
import type { ResourceValidation } from './context';

const FILLED: ReadonlySet<string> = new Set(WAIT_QUESTION_VARIABLES);
const LITERAL_VARIABLES = [
  ...ENGINE_CONTROLLED_VARIABLES,
  ...USER_CONTROLLED_VARIABLES.flatMap(group => group.names),
].filter(name => !FILLED.has(name));

/** A variable the text names, except where a node of the same name makes it an output reference. */
const literalVariablesIn = (text: string): string[] =>
  LITERAL_VARIABLES.filter(name => new RegExp(`\\$${name}(?!\\w|\\.output)`).test(text));

/**
 * Each workflow variable a wait's question, a label or a named file's path names and does not fill. A warning: the
 * run works, and the person asked reads the variable's name where its value was meant, or a
 * named file is reported missing.
 */
export function validateWaitQuestion(validation: ResourceValidation, node: DagNode): void {
  if (!isWaitNode(node)) return;
  const condition = waitCondition(node.wait);
  if (condition.kind !== 'attention') return;
  const texts = [
    { field: 'wait.attention', where: 'the question', text: condition.message },
    ...Object.entries(condition.labels ?? {}).map(([key, text]) => ({
      field: 'wait.labels',
      where: `label '${key}'`,
      text,
    })),
    ...(Array.isArray(condition.artifacts) ? condition.artifacts : []).map(({ path }) => ({
      field: 'wait.artifacts',
      where: `the path '${path}'`,
      text: path,
    })),
  ];
  for (const { field, where, text } of texts)
    for (const name of literalVariablesIn(text))
      validation.issues.push({
        level: 'warning',
        nodeId: node.id,
        field,
        message: `$${name} is not filled in ${where} of a wait: whoever is asked reads '$${name}'`,
        hint: `A wait fills ${WAIT_QUESTION_VARIABLES.map(filled => `$${filled}`).join(', ')}. For another value, print it in an earlier step and use $<node>.output, or take it as an input and use $INPUTS.<name>.`,
      });
}

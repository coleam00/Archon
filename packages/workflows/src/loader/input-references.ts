/**
 * Refuses a workflow that reads a `$INPUTS.<name>` nothing can supply. It reads the nodes as
 * their file wrote them, before include expansion fills or forwards a reference. What counts
 * as declared is `inputDeclaration`'s to say; without `inputs:`, every name is accepted.
 */
import { commandFileUses } from '../command-file';
import type { IncludeCommandContent } from '../compiled-command';
import { execInputReferences, lineAt } from '../exec-input-references';
import { INPUTS_REF, missingInputMessage, type InputDeclaration } from '../output-ref';
import {
  isIncludeDirective,
  isLoopGroupNode,
  type AuthoredNode,
  type WorkflowDefinition,
} from '../schemas';
import type { NodeLoadProblem } from '../schemas/workflow';
import { visitNodeTemplateSlots, type TemplateSurface } from '../template-walker';
import { inputDeclaration } from '../workflow-inputs';

type InputContract = Pick<WorkflowDefinition, 'inputs' | 'pack' | 'nodes'>;

/** Every undeclared name the text of the workflow file reads, by node and field. */
export function undeclaredInputProblems(workflow: InputContract): NodeLoadProblem[] {
  const declaration = inputDeclaration(workflow);
  if (declaration.open) return [];
  const problems: NodeLoadProblem[] = [];
  const visit = (node: AuthoredNode, parents: string): void => {
    const nodeId = parents + node.id;
    const check = (field: string, text: string, surface: TemplateSurface): void => {
      for (const message of undeclaredReads(text, surface, declaration))
        problems.push({ nodeId, field, message });
    };
    if (isIncludeDirective(node)) {
      if (node.when !== undefined) check('when', node.when, 'condition');
      for (const [name, value] of Object.entries(node.with ?? {}))
        if (typeof value === 'string') check(`with.${name}`, value, 'value');
      return;
    }
    visitNodeTemplateSlots(node, slot => check(slot.path, slot.value, slot.surface), {
      recursive: false,
    });
    if (isLoopGroupNode(node))
      for (const child of node.loop_group.nodes) visit(child, `${nodeId}/`);
  };
  for (const node of workflow.nodes) visit(node, '');
  return problems;
}

/** The same for the command files the workflow's nodes name. */
export function undeclaredCommandInputProblems(
  workflow: InputContract,
  commandContents: ReadonlyMap<string, IncludeCommandContent>
): NodeLoadProblem[] {
  const declaration = inputDeclaration(workflow);
  if (declaration.open) return [];
  return commandFileUses(workflow.nodes).flatMap(({ nodeId, name, boundInputs }) => {
    const command = commandContents.get(name);
    if (command?.kind !== 'found') return [];
    return undeclaredReads(command.content, 'prompt', declaration, boundInputs).map(message => ({
      nodeId,
      field: 'command',
      message: `${command.path}: ${message}`,
    }));
  });
}

/** One message per undeclared name in `text`. `bound` are the names the node itself supplies. */
function undeclaredReads(
  text: string,
  surface: TemplateSurface,
  declaration: InputDeclaration,
  bound: readonly string[] = []
): string[] {
  const readable = new Set([...declaration.names, ...bound]);
  const messages = new Map<string, string>();
  for (const { name, offset } of inputReads(text, surface)) {
    if (readable.has(name) || messages.has(name)) continue;
    const line = text.includes('\n') ? `line ${String(lineAt(text, offset))}: ` : '';
    messages.set(name, line + missingInputMessage(name, declaration, bound));
  }
  return [...messages.values()];
}

/** The input names the engine reads from `text`, each with where it stands. */
function inputReads(
  text: string,
  surface: TemplateSurface
): readonly { name: string; offset: number }[] {
  switch (surface) {
    case 'shell':
      // A reference bash cannot deliver has its own refusal (`refusedInputReferences`).
      return execInputReferences({ text, runtime: 'sh' }).filter(({ delivered }) => delivered);
    case 'script':
      // `refusedInputReferences` refuses every reference in a script, declared or not.
      return [];
    default:
      return [...text.matchAll(INPUTS_REF)].map(({ index, 1: name = '' }) => ({
        name,
        offset: index,
      }));
  }
}

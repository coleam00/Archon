import type { AuthoredNode } from '../schemas';
import type { NodeLoadProblem } from '../schemas/workflow';
import { isValidCommandName } from '../command-validation';
import { collectFileBackedCommandNames, commandFileUses } from '../command-file';
import { parsePackagedResourceReference } from '../packaged-workflow';
import type { IncludeCommandContent } from '../compiled-command';
import { commandProblem, resolveCommand, type CommandResolution } from '../command-resolution';
import { assertCapturedFilesPresent, type WorkflowSourceRoots } from '../workflow-source';

/**
 * Resolve a command name to its file CONTENT with the lookup the validator and the run
 * share (`resolveCommand`). A flat name no candidate resolves is `null`; every other
 * outcome keeps its diagnostic, so the include expander and the flattened graph check
 * can refuse it.
 */
export async function resolveCommandContentForScan(
  roots: WorkflowSourceRoots,
  commandName: string
): Promise<IncludeCommandContent> {
  if (!isValidCommandName(commandName)) return null;
  return includeCommandContent(commandName, await resolveCommand(roots, commandName));
}

/** The include compiler's view of a resolved command. */
export function includeCommandContent(
  commandName: string,
  command: CommandResolution
): IncludeCommandContent {
  switch (command.kind) {
    case 'found':
      return command;
    case 'unreadable':
      return {
        kind: 'read_error',
        path: command.path,
        message: command.message,
        operation: command.operation,
        cause: command.cause,
      };
    case 'not_found':
      if (parsePackagedResourceReference(commandName) === null) return null;
      return { kind: 'not_found', message: commandProblem(commandName, command) };
    case 'empty':
      return { kind: 'empty', message: commandProblem(commandName, command) };
  }
}

/**
 * Every command use of a flattened workflow whose file is empty. Discovery refuses such a
 * workflow when it is admitted, so a run never spends on earlier nodes and then fails at
 * this one.
 */
export function emptyCommandProblems(
  nodes: readonly AuthoredNode[],
  contents: ReadonlyMap<string, IncludeCommandContent>
): NodeLoadProblem[] {
  return commandFileUses(nodes).flatMap(({ nodeId, field, name }) => {
    const content = contents.get(name);
    return content?.kind === 'empty' ? [{ nodeId, field, message: content.message }] : [];
  });
}

/**
 * Resolve the file contents of every file-backed command node (including `loop.command` and
 * loop_group bodies) of `workflows`, for each reader of included commands: discovery passes
 * its whole catalog, whose include expander compiles an included block's bodies from this map
 * and whose flattened graph check reads each remaining command's output references (#5706);
 * composed fan-out passes the block it materializes per item. `verifiedFiles` are the run's
 * verified capture, checked once every command is read.
 */
export async function resolveWorkflowCommandContents(
  roots: WorkflowSourceRoots,
  workflows: Iterable<{ readonly nodes: readonly AuthoredNode[] }>,
  verifiedFiles?: ReadonlySet<string>
): Promise<Map<string, IncludeCommandContent>> {
  const contents = new Map<string, IncludeCommandContent>();
  for (const workflow of workflows) {
    for (const commandName of collectFileBackedCommandNames(workflow.nodes)) {
      if (!contents.has(commandName)) {
        contents.set(commandName, await resolveCommandContentForScan(roots, commandName));
      }
    }
  }
  await assertCapturedFilesPresent(verifiedFiles);
  return contents;
}

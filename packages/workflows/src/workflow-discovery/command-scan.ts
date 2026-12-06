import type { DagNode, IncludeDirective, WorkflowDefinition } from '../schemas';
import type { NodeLoadProblem } from '../schemas/workflow';
import { isIncludeDirective, isLoopGroupNode, isLoopNode } from '../schemas';
import { isValidCommandName } from '../command-validation';
import { collectFileBackedCommandNames, getFileBackedCommandName } from '../command-file';
import { parsePackagedResourceReference } from '../packaged-workflow';
import { readComposedFanOutBody, type IncludeCommandContent } from '../compiled-command';
import { commandProblem, resolveCommand, type CommandResolution } from '../command-resolution';
import {
  assertCapturedFilesPresent,
  workflowSourceConfigForRoots,
  type WorkflowSourceRoots,
} from '../workflow-source';

/**
 * Command-resolution config that keeps the include safety scan at parity with the
 * runtime/validator command lookup: the configured extra `commandFolder` and the
 * `loadDefaultCommands` opt-out. Threaded from `discoverWorkflowsWithConfig` (which loads
 * `.archon/config.yaml`); direct `discoverWorkflows` callers get the defaults.
 */
export interface CommandScanConfig {
  commandFolder?: string;
  loadDefaultCommands?: boolean;
}

/**
 * Resolve a command name to its file CONTENT with the lookup the validator and the run
 * share (`resolveCommand`). A flat name no candidate resolves is `null`; every other
 * outcome keeps its diagnostic, so the include expander and the flattened graph check
 * can refuse it.
 */
export async function resolveCommandContentForScan(
  roots: WorkflowSourceRoots,
  commandName: string,
  config: CommandScanConfig
): Promise<IncludeCommandContent> {
  if (!isValidCommandName(commandName)) return null;
  return includeCommandContent(commandName, await resolveCommand(roots, commandName, config));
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
 * Every node of a flattened workflow whose command file is empty, loop_group bodies and
 * composed fan-out bodies included. Discovery refuses such a workflow when it is admitted,
 * so a run never spends on earlier nodes and then fails at this one.
 */
export function emptyCommandProblems(
  nodes: readonly (DagNode | IncludeDirective)[],
  contents: ReadonlyMap<string, IncludeCommandContent>
): NodeLoadProblem[] {
  const problems: NodeLoadProblem[] = [];
  const visit = (node: DagNode | IncludeDirective): void => {
    if (isIncludeDirective(node)) return;
    const name = getFileBackedCommandName(node);
    const content = name === undefined ? undefined : contents.get(name);
    if (content?.kind === 'empty') {
      const field = isLoopNode(node) ? 'loop.command' : 'command';
      problems.push({ nodeId: node.id, field, message: content.message });
    }
    if (isLoopGroupNode(node)) node.loop_group.nodes.forEach(visit);
    readComposedFanOutBody(node)?.forEach(visit);
  };
  nodes.forEach(visit);
  return problems;
}

/**
 * Pre-resolve command-file contents for every file-backed command node (including
 * `loop.command` and loop_group bodies) of every workflow in the catalog. The include
 * expander compiles an included block's command bodies from this map, and the flattened
 * graph check reads each remaining command node's body for its output references (#5706).
 */
export async function resolveCatalogCommandContents(
  roots: WorkflowSourceRoots,
  byName: ReadonlyMap<string, WorkflowDefinition>,
  config: CommandScanConfig
): Promise<Map<string, IncludeCommandContent>> {
  const contents = new Map<string, IncludeCommandContent>();
  for (const workflow of byName.values()) {
    for (const commandName of collectFileBackedCommandNames(workflow.nodes)) {
      if (!contents.has(commandName)) {
        contents.set(commandName, await resolveCommandContentForScan(roots, commandName, config));
      }
    }
  }
  return contents;
}

/**
 * Resolve file-backed command bodies for runtime composition from the same frozen
 * source roots discovery used. Static include expansion normally owns this step;
 * composed fan-out reuses it when materializing its load-resolved body per item.
 */
export async function resolveWorkflowCommandContents(
  roots: WorkflowSourceRoots,
  workflows: readonly {
    readonly nodes: readonly (DagNode | IncludeDirective)[];
  }[],
  verifiedFiles: ReadonlySet<string> | undefined
): Promise<Map<string, IncludeCommandContent>> {
  const sourceConfig = workflowSourceConfigForRoots(roots);
  const contents = new Map<string, IncludeCommandContent>();
  for (const workflow of workflows) {
    for (const commandName of collectFileBackedCommandNames(workflow.nodes)) {
      if (contents.has(commandName)) continue;
      contents.set(
        commandName,
        await resolveCommandContentForScan(roots, commandName, {
          commandFolder: sourceConfig.command_folder,
          loadDefaultCommands: sourceConfig.load_default_commands,
        })
      );
    }
  }
  await assertCapturedFilesPresent(verifiedFiles);
  return contents;
}

import { dirname } from 'path';
import type {
  AuthoredNode,
  DeclaredWorkflowConfig,
  ParsedWorkflowLoadError,
  ResolvedWorkflow,
  WorkflowDefinition,
  WorkflowLoadError,
  WorkflowWithSource,
} from '../schemas';
import { isIncludeDirective, isLoopGroupNode } from '../schemas';
import { undeclaredCommandInputProblems } from '../loader/input-references';
import { nodeProblemsText } from '../loader/node-problems';
import { collectLoopGroupSinkWarnings } from '../loader/parse-warnings';
import { withoutDisplayProblems } from '../loader/display-contract';
import { expandWorkflowIncludes } from '../include-expander';
import { droppedByIncludes } from '../include/workflow-scope';
import type { NodeLoadProblem } from '../schemas/workflow';
import { attachHomeMcpDirectory, type IncludeCommandContent } from '../compiled-command';
import { emptyCommandProblems, resolveWorkflowCommandContents } from './command-scan';
import type { DiscoveryContext } from './context';
import type { ScopeFile } from './load-dir';
import { validateNamedScripts } from './named-scripts';

/**
 * Final discovery step: inline every `include:` node (see include-expander.ts).
 * Resolves include targets against the full name map (bundled < global < project
 * precedence already applied to `files`), then swaps each workflow for
 * its flattened, namespaced form. A workflow that fails to expand is dropped and
 * its errors returned to the catalog. Only `.workflow` changes — `source` is kept.
 * `scopeErrors` are load errors only this scope's includes may name, such as an
 * installed pack's under the names its files declare.
 */
export async function expandScope(
  context: DiscoveryContext,
  files: Map<string, ScopeFile>,
  scopeErrors: readonly WorkflowLoadError[] = []
): Promise<{ workflows: WorkflowWithSource[]; errors: WorkflowLoadError[] }> {
  const errors: ParsedWorkflowLoadError[] = [];
  const namedScripts = await validateNamedScripts(context, files, errors);
  const duplicateNames = reportDuplicateNames(files, errors);
  attachGlobalMcpDirectories(files);

  const rawByName = new Map<string, WorkflowDefinition>();
  // Map workflow NAME → its real filename, so expansion errors (keyed by name inside the
  // pure expander) can be reported against the includer's actual file. Duplicate names
  // are excluded from expansion above, so first-seen is unambiguous for the rest.
  const filenameByName = new Map<string, string>();
  for (const [filename, { workflow }] of files) {
    if (duplicateNames.has(workflow.name)) continue; // ambiguous — errored above, excluded
    rawByName.set(workflow.name, workflow);
    if (!filenameByName.has(workflow.name)) filenameByName.set(workflow.name, filename);
  }
  // Pre-resolve every command node's file contents: the expander compiles included
  // blocks from them, and the flattened graph check reads their output references.
  const commandContents = await resolveWorkflowCommandContents(context.roots, rawByName.values());
  if (!context.admittedRun)
    errors.push(...refuseUndeclaredCommandInputs(rawByName, filenameByName, commandContents));
  const { workflows: expandedByName, errors: expansionErrors } = expandWorkflowIncludes(
    rawByName,
    commandContents,
    [...scopeErrors, ...context.allErrors, ...errors],
    namedScripts,
    context.admittedRun
  );
  // Re-key expansion errors from workflow name to the includer's real filename.
  errors.push(
    ...expansionErrors.map(e => ({
      ...e,
      workflowName: e.filename,
      filename: filenameByName.get(e.filename) ?? e.filename,
    }))
  );

  const result: WorkflowWithSource[] = [];
  for (const [filename, file] of files) {
    if (duplicateNames.has(file.workflow.name)) continue; // dropped as a duplicate-name collision
    const expanded = expandedByName.get(file.workflow.name);
    if (!expanded) continue; // expansion failed for this workflow — drop it
    // A run admitted before its command was emptied keeps its graph and fails at the node.
    const problems = context.admittedRun
      ? []
      : emptyCommandProblems(expanded.nodes, commandContents);
    if (problems.length > 0) {
      errors.push(problemsError(filename, file.workflow.name, problems));
      continue;
    }
    result.push(expandedWorkflow(file, expanded, rawByName));
  }
  return { workflows: result, errors };
}

function problemsError(
  filename: string,
  workflowName: string,
  problems: readonly NodeLoadProblem[]
): ParsedWorkflowLoadError {
  const error = nodeProblemsText(problems);
  return { filename, workflowName, error, errorType: 'validation_error', problems };
}

/**
 * Takes each workflow whose command files read an undeclared input out of `rawByName`, and
 * returns its error. Before expansion, so a workflow that includes it is told that it failed
 * to load.
 */
function refuseUndeclaredCommandInputs(
  rawByName: Map<string, WorkflowDefinition>,
  filenameByName: ReadonlyMap<string, string>,
  commandContents: ReadonlyMap<string, IncludeCommandContent>
): ParsedWorkflowLoadError[] {
  const errors: ParsedWorkflowLoadError[] = [];
  for (const [name, workflow] of rawByName) {
    const problems = undeclaredCommandInputProblems(workflow, commandContents);
    if (problems.length === 0) continue;
    errors.push(problemsError(filenameByName.get(name) ?? name, name, problems));
    rawByName.delete(name);
  }
  return errors;
}

/**
 * Overrides are by FILENAME, but include targets resolve by workflow NAME. Two
 * surviving files (after filename-precedence) declaring the same `name:` would
 * silently collapse in the name map — last-writer-wins, emitting the same expanded
 * workflow under both filenames with the wrong source label and making include
 * resolution order-dependent. Detect the collision and error the offending files
 * instead (resilient: drop only the colliding entries, keep discovering the rest).
 * Same-name shadowing was already ambiguous before `include:`; the name map just made
 * it load-bearing, so this hardens a pre-existing gap.
 */
function reportDuplicateNames(
  files: ReadonlyMap<string, ScopeFile>,
  errors: ParsedWorkflowLoadError[]
): Set<string> {
  const filenamesByName = new Map<string, string[]>();
  for (const [filename, { workflow }] of files) {
    const existing = filenamesByName.get(workflow.name);
    if (existing) existing.push(filename);
    else filenamesByName.set(workflow.name, [filename]);
  }
  const duplicateNames = new Set<string>();
  for (const [name, filenames] of filenamesByName) {
    if (filenames.length <= 1) continue;
    duplicateNames.add(name);
    for (const filename of filenames) {
      errors.push({
        filename,
        workflowName: name,
        error: `Duplicate workflow name '${name}' — also declared in ${filenames
          .filter(f => f !== filename)
          .join(
            ', '
          )}. Workflow names must be unique; same-name files do not override each other (overrides are by filename).`,
        errorType: 'validation_error',
      });
    }
  }
  return duplicateNames;
}

function attachGlobalMcpDirectories(files: ReadonlyMap<string, ScopeFile>): void {
  for (const { workflow, source, filePath } of files.values()) {
    if (source !== 'global' || filePath === undefined) continue;
    const attachDirectory = (nodes: readonly AuthoredNode[]): void => {
      for (const node of nodes) {
        if ('mcp' in node && node.mcp !== undefined)
          attachHomeMcpDirectory(node, dirname(filePath));
        if (!isIncludeDirective(node) && isLoopGroupNode(node))
          attachDirectory(node.loop_group.nodes);
      }
    };
    attachDirectory(workflow.nodes);
  }
}

function expandedWorkflow(
  { workflow, source, parseWarnings }: ScopeFile,
  expanded: ResolvedWorkflow,
  rawByName: ReadonlyMap<string, WorkflowDefinition>
): WorkflowWithSource {
  // Expansion collapses workflow-level node config onto the nodes and removes it
  // (#1764), so the RAW parse is the only place left that knows what the author
  // wrote. Captured here, where both forms are in hand, for display surfaces.
  const declared: DeclaredWorkflowConfig = {
    ...(workflow.provider !== undefined ? { provider: workflow.provider } : {}),
    ...(workflow.model !== undefined ? { model: workflow.model } : {}),
    ...(workflow.effort !== undefined ? { effort: workflow.effort } : {}),
  };
  // The loop_group sink-shape verdicts belong to the EXPANDED graph (#2756): a body
  // whose terminal sink arrives through `include:` is an opaque target name until
  // here, so judging it at parse time silently cleared shapes it could not see.
  // This is the check's only pass — a directly-authored sink keeps its id through
  // expansion, so it is reported here exactly once too.
  const warnings = [...parseWarnings];
  collectLoopGroupSinkWarnings(expanded.nodes, warnings);
  // The steps `display:` names are only known once includes are flattened (`display-contract.ts`).
  const words = withoutDisplayProblems(expanded);
  for (const warning of words.warnings) if (!warnings.includes(warning)) warnings.push(warning);
  const dropped = droppedByIncludes(workflow, rawByName);
  return {
    workflow: words.workflow,
    source,
    // Omitted rather than empty, matching the `errors` field on the same
    // surfaces: presence alone is the signal.
    ...(warnings.length > 0 ? { parseWarnings: warnings } : {}),
    ...(dropped.length > 0 ? { droppedByIncludes: dropped } : {}),
    ...(Object.keys(declared).length > 0 ? { declared } : {}),
  };
}

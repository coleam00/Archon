/**
 * Workflow loader - parses and validates a workflow YAML file
 */
import type { AuthoredNode, WorkflowDefinition, WorkflowLoadError } from './schemas';
import type { WorkflowPack } from './schemas/pack-settings';
import { sandboxSettingsSchema } from './schemas/dag-node';
import { webSearchModeSchema } from './schemas/workflow';
import { validateInlineExecInputs } from './exec-input-validation';
import { isIncludeDirective, isLoopGroupNode } from './schemas';
import { PACK_DIR_REFERENCE } from './workflow-variables';
import { getLog } from './loader/log';
import {
  validateNodeOutputFormats,
  validateRunBudgetShape,
  validateWorkflowResultContract,
} from './loader/contracts';
import {
  collectConditionalJoinWarnings,
  collectUnknownWorkflowKeys,
} from './loader/parse-warnings';
import {
  parseBetas,
  parseContainerPolicy,
  parseDeprecation,
  parseDisplay,
  parseFallbackModel,
  parseWorkflowModel,
  inputEnvKeyCollision,
  parseInputs,
  parseMutatesCheckout,
  parseOptionalField,
  parseWorkflowResource,
  parseRequires,
  parseObserves,
  parseReturns,
  parseRunBudget,
  parseTags,
  parseWorktreePolicy,
  parseWorkflowEffort,
} from './loader/workflow-fields';
import { parseDagNodes } from './loader/node-parse';
import { withoutDisplayProblems } from './loader/display-contract';
import { validateDagStructure } from './loader/dag-structure';
import { locateYamlError, numbersAsWritten, parseYaml } from './loader/yaml';
import { resolveNamedSchemas, type PackParseContext } from './pack-schemas';
import { isValidWorkflowName, WORKFLOW_NAME_RULE } from './command-validation';
import { declaredInputNames, sessionInputNames } from './workflow-inputs';
import { undeclaredInputProblems } from './loader/input-references';
import { nodeProblemsText } from './loader/node-problems';
import { sessionValueError, unusedSessionInputWarnings } from './loader/session-inputs';

export { parseYaml } from './loader/yaml';

export type ParseResult =
  | { workflow: WorkflowDefinition; error: null; warnings: string[] }
  | { workflow: null; error: WorkflowLoadError; warnings?: never };

/** What parsing a workflow needs to know about the caller, beyond the file itself. */
export interface ParseContext {
  /** Env names the exec env-read checker treats as supplied. */
  configuredEnvNames?: ReadonlySet<string>;
  /**
   * The workflow is read to continue a run already admitted. Its graph is returned as
   * recorded: a refusal newer than the run (an empty command file, a reference to a node
   * that is not upstream, `$INPUTS.<name>` in a script or with an undeclared name) is not
   * applied, and the run meets it at the node instead. An input declaration that cannot be
   * honoured is dropped with a warning.
   *
   * Older versions also dropped an input declared with nothing after its name. It is declared
   * now, so what its name newly conflicts with is not refused either: another input or pack
   * setting with the same env key, and an `INPUTS_*` read or a `with:` name the workflow does
   * not declare.
   */
  admittedRun?: boolean;
}

interface WorkflowHeader {
  readonly name: string;
  readonly description: string;
  readonly nodes: readonly unknown[];
}

/**
 * The fields every workflow must have, or the error for a document that is not a workflow:
 * not an object, a removed field, a missing name or description, legacy `steps:` or no `nodes:`.
 */
function parseWorkflowHeader(
  raw: Record<string, unknown>,
  filename: string
): WorkflowHeader | string {
  if (!raw || typeof raw !== 'object') {
    return 'YAML file is empty or does not contain an object';
  }

  if (Object.hasOwn(raw, 'thinking')) {
    return "'thinking:' has been removed; use 'effort:' instead";
  }
  if (Object.hasOwn(raw, 'modelReasoningEffort')) {
    return "'modelReasoningEffort:' has been removed; use 'effort:' instead";
  }
  if (Object.hasOwn(raw, 'outcome_field')) {
    return "'outcome_field:' has been removed; declare 'returns: { node: <id>, outcome: <field> }' instead";
  }
  if (Object.hasOwn(raw, 'evidence_policy')) {
    return "'evidence_policy:' has been removed; use a 'bash:' or 'script:' node that exits non-zero to fail the run instead";
  }

  // A load failure reaches the author through the returned `error`, which discovery
  // collects for `workflow list`, `validate workflows`, `workflow run`, and the API.
  // Like parse warnings, the log line is debug so a broken file is not repeated on
  // every discovery (#3444).
  if (!raw.name || typeof raw.name !== 'string') {
    getLog().debug({ filename }, 'workflow_missing_name');
    return "Missing required field 'name'";
  }
  if (!raw.description || typeof raw.description !== 'string') {
    getLog().debug({ filename }, 'workflow_missing_description');
    return "Missing required field 'description'";
  }

  if (Object.hasOwn(raw, 'steps')) {
    return '`steps:` format has been removed. Workflows must use `nodes:` (DAG) format. See https://archon.diy/reference/workflow-language/ for the workflow language reference.';
  }

  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    getLog().debug({ filename }, 'workflow_missing_nodes');
    return "Workflow must have 'nodes:' configuration";
  }
  return { name: raw.name, description: raw.description, nodes: raw.nodes };
}

/** The first graph-level error in the parsed nodes: structure, output formats, prose completion. */
function nodeGraphError(
  dagNodes: readonly AuthoredNode[],
  filename: string,
  sessionInputs: ReadonlySet<string>,
  admittedRun: boolean | undefined
): string | null {
  const structureError = validateDagStructure(dagNodes, { sessionInputs, admittedRun });
  if (structureError) {
    getLog().debug({ filename, structureError }, 'dag_structure_invalid');
    return structureError;
  }

  const outputFormatError = validateNodeOutputFormats(dagNodes);
  if (outputFormatError) {
    getLog().debug({ filename, outputFormatError }, 'output_format_rejected');
    return outputFormatError;
  }
  return null;
}

/**
 * Parse and validate a workflow YAML file. Whether a node's provider is installed is not a
 * load concern: `archon validate` warns about it and a run start refuses it.
 *
 * @param pack the pack the file was loaded from, set by discovery for a packaged workflow.
 *   Its settings count as declared inputs for the checks that need every input name.
 */
export function parseWorkflow(
  content: string,
  filename: string,
  context: ParseContext = {},
  pack?: PackParseContext
): ParseResult {
  try {
    const raw = parseYaml(content) as Record<string, unknown>;
    return parseWorkflowDocument(raw, content, filename, context, pack);
  } catch (error) {
    return yamlParseFailure(filename, content, error as Error);
  }
}

/** Header, nodes and graph first, then the workflow-level fields, then whole-workflow contracts. */
function parseWorkflowDocument(
  raw: Record<string, unknown>,
  content: string,
  filename: string,
  context: ParseContext,
  pack: PackParseContext | undefined
): ParseResult {
  // Every rejection of a document that declares a name carries it, so a lookup by that
  // name finds the error whatever the file is called.
  // `raw` is whatever the YAML held: the header rejects a document that is not an object.
  const declared = raw !== null && typeof raw === 'object' ? raw.name : undefined;
  const workflowName = typeof declared === 'string' && declared !== '' ? declared : undefined;
  const reject = (error: string, problems?: WorkflowLoadError['problems']): ParseResult => ({
    workflow: null,
    error: {
      filename,
      ...(workflowName !== undefined ? { workflowName } : {}),
      error,
      errorType: 'validation_error',
      ...(problems !== undefined ? { problems } : {}),
    },
  });

  const header = parseWorkflowHeader(raw, filename);
  if (typeof header === 'string') return reject(header);

  // The HTTP routes address a workflow by this rule, so a name they would refuse does not
  // load. The error carries the name so `workflow run --workflow <name>` finds it instead of
  // "not found".
  // An installed pack's workflow is addressed as `owner/pack:<manifest key>`, which the
  // manifest schema keeps valid; its `name:` only names it inside the pack.
  if (pack?.pack.source !== 'installed' && !isValidWorkflowName(header.name)) {
    getLog().debug({ filename }, 'workflow_invalid_name');
    return reject(`Invalid workflow name '${header.name}': ${WORKFLOW_NAME_RULE}`);
  }

  if (raw.interactive !== undefined) {
    return reject(
      `Workflow '${header.name}': workflow-level 'interactive:' was removed in 0.20. Remove the ` +
        'line: any workflow can start in the foreground, in the background or from a trigger. ' +
        "To ask for an answer, add a 'wait: { attention: <message>, form: approval }' node; a " +
        'pause waits in the attention queue until it is answered.'
    );
  }

  const schemaError = resolveNamedSchemas(header.nodes, pack);
  if (schemaError !== null) {
    // A surface that refuses the workflow (a definition validated through the API has
    // no pack to resolve names in) finds it by its declared name.
    return reject(schemaError);
  }
  const parsedNodes = parseDagNodes(header.nodes, filename);
  if ('error' in parsedNodes) return reject(parsedNodes.error, parsedNodes.problems);
  const { nodes: dagNodes, warnings: parseWarnings } = parsedNodes;

  const inputs = parseInputs(raw.inputs, filename, {
    settings: pack?.pack.settings,
    asWritten: numbersAsWritten(content),
    admittedRun: context.admittedRun,
  });
  if ('error' in inputs) return reject(inputs.error);
  const sessionInputs = sessionInputNames(inputs.value);
  const graphError =
    sessionValueError(dagNodes, sessionInputs) ??
    nodeGraphError(dagNodes, filename, sessionInputs, context.admittedRun);
  if (graphError !== null) return reject(graphError);

  parseWarnings.push(...unusedSessionInputWarnings(header.name, dagNodes, sessionInputs));
  collectConditionalJoinWarnings(dagNodes, parseWarnings);

  const fields = parseWorkflowFields(
    raw,
    header.name,
    dagNodes,
    filename,
    parseWarnings,
    inputs.value
  );
  if (typeof fields === 'string') return reject(fields);

  collectUnknownWorkflowKeys(raw, header.name, parseWarnings);

  const words = withoutDisplayProblems(
    buildWorkflowDefinition(header, dagNodes, fields, pack?.pack)
  );
  parseWarnings.push(...words.warnings);
  const workflow = words.workflow;
  const refusal = workflowRefusal(workflow, context, parseWarnings);
  if (refusal !== null) return reject(refusal.error, refusal.problems);

  return {
    workflow,
    error: null,
    warnings: parseWarnings,
  };
}

/** The workflow-level fields, each already validated, before they are assembled. */
interface WorkflowFields {
  readonly provider: string | undefined;
  readonly model: WorkflowDefinition['model'];
  readonly webSearchMode: WorkflowDefinition['webSearchMode'];
  readonly persistSessions: boolean;
  readonly mutatesCheckout: ReturnType<typeof parseMutatesCheckout>;
  readonly resource: WorkflowDefinition['resource'];
  readonly effort: ReturnType<typeof parseWorkflowEffort>;
  readonly fallbackModel: ReturnType<typeof parseFallbackModel>;
  readonly betas: ReturnType<typeof parseBetas>;
  readonly sandbox: WorkflowDefinition['sandbox'];
  readonly worktree: ReturnType<typeof parseWorktreePolicy>;
  readonly container: ReturnType<typeof parseContainerPolicy>;
  readonly budget: WorkflowDefinition['budget'];
  readonly tags: ReturnType<typeof parseTags>;
  readonly requires: ReturnType<typeof parseRequires>;
  readonly inputs: WorkflowDefinition['inputs'];
  readonly returns: WorkflowDefinition['returns'];
  readonly result: WorkflowDefinition['result'];
  readonly observes: boolean | undefined;
  readonly deprecated: WorkflowDefinition['deprecated'];
  readonly display: WorkflowDefinition['display'];
}

/**
 * Every workflow-level field, or the first error. Fields that are invalid but harmless
 * (`webSearchMode`, `sandbox` and the warn-only parsers) are
 * logged and ignored rather than rejected, as they always were.
 */
function parseWorkflowFields(
  raw: Record<string, unknown>,
  workflowName: string,
  dagNodes: readonly AuthoredNode[],
  filename: string,
  parseWarnings: string[],
  inputs: WorkflowDefinition['inputs']
): WorkflowFields | string {
  const provider =
    typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : undefined;
  const model = parseWorkflowModel(raw.model);
  if ('error' in model) return model.error;

  const persistSessions = raw.persist_sessions === true;

  const webSearchMode = parseOptionalField(
    raw.webSearchMode,
    webSearchModeSchema,
    filename,
    'invalid_web_search_mode',
    { valid: webSearchModeSchema.options }
  );

  const worktree = parseWorktreePolicy(raw.worktree, filename);
  const container = parseContainerPolicy(raw.container, filename);
  const budget = parseRunBudget(raw.budget);
  if ('error' in budget) return budget.error;
  const deprecated = parseDeprecation(raw.deprecated);
  if ('error' in deprecated) return deprecated.error;
  const mutatesCheckout = parseMutatesCheckout(raw.mutates_checkout, filename);
  const resource = parseWorkflowResource(raw.resource);
  if ('error' in resource) return resource.error;
  const tags = parseTags(raw.tags, filename);
  const requires = parseRequires(raw.requires, filename);
  const returns = parseReturns(raw.returns, dagNodes, filename);
  if ('error' in returns) return returns.error;
  const observes = parseObserves(raw.observes);
  if ('error' in observes) return observes.error;
  const display = parseDisplay(raw.display, workflowName, parseWarnings);
  const effort = parseWorkflowEffort(raw.effort, filename);
  const sandbox = parseOptionalField(
    raw.sandbox,
    sandboxSettingsSchema,
    filename,
    'invalid_workflow_sandbox_value_ignored'
  );

  return {
    provider,
    model: model.value,
    webSearchMode,
    persistSessions,
    mutatesCheckout,
    resource: resource.value,
    effort,
    fallbackModel: parseFallbackModel(raw.fallbackModel, filename),
    betas: parseBetas(raw.betas, filename),
    sandbox,
    worktree,
    container,
    budget: budget.value,
    tags,
    requires,
    inputs,
    returns: returns.value?.node,
    result: returns.value?.result,
    observes: observes.value,
    deprecated: deprecated.value,
    display,
  };
}

/** Unset optional fields are left out of the definition, except `provider` and `webSearchMode`. */
function buildWorkflowDefinition(
  header: WorkflowHeader,
  dagNodes: AuthoredNode[],
  fields: WorkflowFields,
  pack: WorkflowPack | undefined
): WorkflowDefinition {
  return {
    ...(pack !== undefined ? { pack: { ...pack, workflow: header.name } } : {}),
    name: header.name,
    description: header.description,
    provider: fields.provider,
    model: fields.model,
    webSearchMode: fields.webSearchMode,
    ...executionSettings(fields),
    nodes: dagNodes,
    ...runPolicies(fields),
  };
}

function executionSettings(fields: WorkflowFields): Partial<WorkflowDefinition> {
  return {
    ...(fields.mutatesCheckout !== undefined ? { mutates_checkout: fields.mutatesCheckout } : {}),
    ...(fields.resource !== undefined ? { resource: fields.resource } : {}),
    ...(fields.effort !== undefined ? { effort: fields.effort } : {}),
    ...(fields.fallbackModel !== undefined ? { fallbackModel: fields.fallbackModel } : {}),
    ...(fields.betas !== undefined ? { betas: fields.betas } : {}),
    ...(fields.sandbox !== undefined ? { sandbox: fields.sandbox } : {}),
    ...(fields.persistSessions ? { persist_sessions: true } : {}),
  };
}

function runPolicies(fields: WorkflowFields): Partial<WorkflowDefinition> {
  return {
    ...(fields.worktree ? { worktree: fields.worktree } : {}),
    ...(fields.container ? { container: fields.container } : {}),
    ...(fields.budget !== undefined ? { budget: fields.budget } : {}),
    ...(fields.tags !== undefined ? { tags: fields.tags } : {}),
    ...(fields.requires !== undefined ? { requires: fields.requires } : {}),
    ...(fields.inputs !== undefined ? { inputs: fields.inputs } : {}),
    ...(fields.returns !== undefined ? { returns: fields.returns } : {}),
    ...(fields.result !== undefined ? { result: fields.result } : {}),
    ...(fields.observes === true ? { observes: true } : {}),
    ...(fields.deprecated !== undefined ? { deprecated: fields.deprecated } : {}),
    ...(fields.display !== undefined ? { display: fields.display } : {}),
  };
}

/** What refuses a workflow whose fields all parsed: a broken contract, else undeclared inputs. */
function workflowRefusal(
  workflow: WorkflowDefinition,
  context: ParseContext,
  parseWarnings: string[]
): Pick<WorkflowLoadError, 'error' | 'problems'> | null {
  const error = workflowContractError(workflow, context, parseWarnings);
  if (error !== null) return { error };
  const problems = context.admittedRun ? [] : undeclaredInputProblems(workflow);
  return problems.length > 0 ? { error: nodeProblemsText(problems), problems } : null;
}

/** The first error in the contracts that span the whole workflow: exec inputs, outcome, budget. */
function workflowContractError(
  workflow: WorkflowDefinition,
  context: ParseContext,
  parseWarnings: string[]
): string | null {
  // A pack setting is delivered as an input, so it shares the inputs' env-key space. The
  // same name in both is the workflow overriding the pack's value, not a collision.
  if (workflow.pack?.settings !== undefined && context.admittedRun !== true) {
    const collision = inputEnvKeyCollision(declaredInputNames(workflow));
    if (collision !== null) return `${collision} (workflow inputs and pack settings)`;
  }
  const packDirInclude = includePassingPackDir(workflow.nodes);
  if (packDirInclude !== undefined) {
    return `Node '${packDirInclude}' passes $PACK_DIR through 'with:'. An included block resolves its text in its own pack, so the value would name the block's pack, not this file's. Reference $PACK_DIR inside the block instead.`;
  }
  const execInputValidation = validateInlineExecInputs(workflow, context);
  parseWarnings.push(...execInputValidation.warnings);
  if (execInputValidation.errors.length > 0) return execInputValidation.errors.join(' ');
  return validateWorkflowResultContract(workflow) ?? validateRunBudgetShape(workflow);
}

/**
 * The author-facing error for a workflow Bun's YAML parser rejected. Bun's YAML errors carry no
 * source position (their `line`/`column` are the JavaScript call site), so the `yaml` package
 * re-parses the text on this failure path only, and its structured error offset gives the
 * line and column.
 */
function yamlParseFailure(filename: string, content: string, err: Error): ParseResult {
  const location = locateYamlError(content);
  // Debug for the same reason as the validation failures above: the returned
  // parse_error is what the author sees, and discovery re-parses on every command.
  // The reason and source line stay out of the log: both can quote the file's text.
  getLog().debug({ filename, line: location?.line, col: location?.col }, 'workflow_parse_failed');
  // The two parsers can disagree. Bun decides whether a file loads, so when `yaml` accepts
  // what Bun rejected, report Bun's error without inventing a position.
  const error = location
    ? `${filename}:${location.line}:${location.col}: YAML syntax error: ${location.reason}\n  ${location.sourceLine}\n  ${' '.repeat(location.col - 1)}^`
    : `${filename}: YAML syntax error: ${err.message}`;
  return { workflow: null, error: { filename, error, errorType: 'parse_error' } };
}

/**
 * The id of an `include:` node whose `with:` passes `$PACK_DIR`. The value is spliced into
 * the block and resolved in the block's pack at run time, so it would silently name the
 * wrong pack; refusing it keeps "text resolves in the pack of the file that wrote it".
 */
function includePassingPackDir(nodes: readonly AuthoredNode[]): string | undefined {
  for (const node of nodes) {
    if (isIncludeDirective(node)) {
      // Stringified so a reference nested in an array or object value is caught too.
      const passes = Object.values(node.with ?? {}).some(value =>
        PACK_DIR_REFERENCE.test(JSON.stringify(value))
      );
      if (passes) return node.id;
    } else if (isLoopGroupNode(node)) {
      const nested = includePassingPackDir(node.loop_group.nodes);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

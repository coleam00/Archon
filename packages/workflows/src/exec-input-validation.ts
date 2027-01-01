import { INPUT_ENV_PREFIX } from '@archon/paths/credential-redaction';
import type { DagNode, ExecNode, WorkflowDefinition } from './schemas';
import { inputEnvKey, isExecNode, isIncludeDirective } from './schemas';
import { EXEC_NODE_ENVIRONMENT_NAMES } from './exec-environment';
import { readComposedMeta, type IncludeCommandContent } from './compiled-command';
import { commandFileUses } from './command-file';
import { execInputReferences, lineAt, refusedInputReferences } from './exec-input-references';
import { INPUTS_REF } from './output-ref';
import { declaredInputNames, sessionInputNames, type DeclaredInputs } from './workflow-inputs';
import { isInlineScript } from './executor-shared';
import type { TemplateSlot } from './template-walker';
import { visitNodeTemplateSlots } from './template-walker';

export interface ExecInputValidationTarget {
  readonly node: ExecNode;
  readonly slot: TemplateSlot;
  readonly bindingNames: readonly string[];
}

export interface ExecInputSource {
  readonly text: string;
  readonly label: string;
  readonly runtime: ExecNode['runtime'];
}

export interface ExecInputValidationResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface MutableTarget {
  node: ExecNode;
  slot: TemplateSlot;
  bindingNames: Set<string>;
}

export interface EnvironmentRead {
  name: string;
  offset: number;
  line: number;
  /**
   * `input` for `archon:script`'s `input('<name>')`, `env` for a direct environment read,
   * `reference` for a `$INPUTS.<name>` in a shell body, which is rendered as one.
   */
  via: 'env' | 'input' | 'reference';
}

/** What the exec input checks need to know about the caller. */
export interface ExecInputCheckContext {
  /** Env names the exec env-read checker treats as supplied. */
  readonly configuredEnvNames?: ReadonlySet<string>;
  /** See `ParseContext.admittedRun`: the node refuses its own `$INPUTS.<name>` instead. */
  readonly admittedRun?: boolean;
}

export function collectExecInputValidationTargets(
  workflow: WorkflowDefinition
): readonly ExecInputValidationTarget[] {
  const targets = new Map<ExecNode, MutableTarget>();

  for (const node of workflow.nodes) {
    if (isIncludeDirective(node)) continue;
    visitNodeTemplateSlots(
      node,
      slot => {
        if (slot.name !== 'exec.bash' && slot.name !== 'exec.script') return;
        if (!isExecNode(slot.owner)) return;
        targets.set(slot.owner, { node: slot.owner, slot, bindingNames: new Set() });
      },
      {
        bindingVisitor: binding => {
          if (isExecNode(binding.owner)) targets.get(binding.owner)?.bindingNames.add(binding.name);
        },
      }
    );
  }

  return [...targets.values()].map(target => ({
    node: target.node,
    slot: target.slot,
    bindingNames: [...target.bindingNames],
  }));
}

export function inlineExecInputSource(
  target: ExecInputValidationTarget
): ExecInputSource | undefined {
  if (target.slot.name === 'exec.bash') {
    return { text: target.slot.value, label: 'bash', runtime: 'sh' };
  }
  if (!isInlineScript(target.slot.value)) return undefined;
  return { text: target.slot.value, label: 'script', runtime: target.node.runtime };
}

function describeUnavailableEnvironmentRead(
  target: ExecInputValidationTarget,
  source: ExecInputSource,
  read: EnvironmentRead,
  availableNames: readonly string[],
  isInputsRead: boolean
): string {
  const location = `${source.label} line ${String(read.line)}`;
  const available =
    availableNames.length === 0 ? 'none' : availableNames.map(name => `'${name}'`).join(', ');

  if (isInputsRead) {
    const prefix =
      `Node '${target.node.id}' ${target.slot.path} (${location}) reads environment variable ` +
      `'${read.name}', which is not provided by its bindings, declared inputs, or the engine. ` +
      `Available bindings/inputs: ${available}.`;
    const fix =
      target.node.runtime === 'sh'
        ? ` Declare a workflow input that maps to '${read.name}'; bash nodes do not support node-local 'with:' bindings.`
        : ` Add a matching 'with:' binding or declare a workflow input that maps to '${read.name}'.`;
    return prefix + fix;
  }
  return (
    `Node '${target.node.id}' ${target.slot.path} (${location}) reads environment variable ` +
    `'${read.name}', which is not provided by its bindings, declared inputs, the engine, ` +
    '.archon/.env, or a configured env var. It might come from a source this check ' +
    'cannot see at validate time — for example, a codebase env var configured in the ' +
    `database — or it might be a typo. Available bindings/inputs: ${available}.`
  );
}

/** The `$INPUTS.<name>` references a body may not make: no value reaches them, or no such input. */
function inputReferenceErrors(
  workflow: Pick<WorkflowDefinition, 'inputs'>,
  nodeId: string,
  source: ExecInputSource,
  declaredInputs: readonly string[]
): string[] {
  const refused = refusedInputReferences(nodeId, source);
  if (workflow.inputs === undefined) return refused;
  const declared = declaredInputs.map(name => `'${name}'`).join(', ') || 'none';
  const undeclared = execInputReferences(source)
    .filter(({ name, delivered }) => delivered && !declaredInputs.includes(name))
    .map(
      ({ name, offset }) =>
        `Node '${nodeId}' (${source.label} line ${String(lineAt(source.text, offset))}) uses ` +
        `'$INPUTS.${name}', which the workflow does not declare. Declared inputs: ${declared}. ` +
        "Correct the name, or declare it under 'inputs:'."
    );
  return [...refused, ...undeclared];
}

function sessionInputEnvironment(inputs: DeclaredInputs): ReadonlyMap<string, string> {
  return new Map([...sessionInputNames(inputs)].map(name => [inputEnvKey(name), name]));
}

function validateTargetEnvironmentReads(
  workflow: Pick<WorkflowDefinition, 'inputs' | 'pack'>,
  target: ExecInputValidationTarget,
  source: ExecInputSource,
  declaredInputs: readonly string[],
  sessionEnv: ReadonlyMap<string, string>,
  configuredEnvNames: ReadonlySet<string>
): ExecInputValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const availableNames = [...new Set([...target.bindingNames, ...declaredInputs])].sort();
  const availableEnv = new Set(EXEC_NODE_ENVIRONMENT_NAMES);
  for (const name of availableNames) availableEnv.add(inputEnvKey(name));

  for (const read of scanEnvironmentReads(source.text, source.runtime)) {
    const session = sessionEnv.get(read.name);
    if (session !== undefined) {
      errors.push(
        `Node '${target.node.id}' reads '${read.name}' in ${source.label}, but '${session}' is a session input and cannot be read as a value`
      );
      continue;
    }
    // `inputReferenceErrors` holds a reference to its exact name.
    if (read.via === 'reference' || availableEnv.has(read.name)) continue;
    const isInputsRead = read.name.startsWith(INPUT_ENV_PREFIX);
    if (isInputsRead && workflow.inputs === undefined) continue;
    if (configuredEnvNames.has(read.name)) continue;
    const diagnostic = describeUnavailableEnvironmentRead(
      target,
      source,
      read,
      availableNames,
      isInputsRead
    );
    if (isInputsRead) errors.push(diagnostic);
    else warnings.push(diagnostic);
  }
  return { errors, warnings };
}

export function validateExecInputTargets(
  workflow: Pick<WorkflowDefinition, 'inputs' | 'pack'>,
  targets: readonly ExecInputValidationTarget[],
  resolveSource: (target: ExecInputValidationTarget) => ExecInputSource | undefined,
  { configuredEnvNames = new Set(), admittedRun }: ExecInputCheckContext = {}
): ExecInputValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  // A pack setting reaches every node of the pack's workflows as an input when the
  // workflow runs directly. Included from another pack, the block reads only what its
  // includer passes: `findUnpassedPackSettingReads` checks that at include expansion.
  const sessionEnv = sessionInputEnvironment(workflow.inputs);
  const declaredInputs = [...new Set(declaredInputNames(workflow))].filter(
    name => !sessionEnv.has(inputEnvKey(name))
  );

  for (const target of targets) {
    const source = resolveSource(target);
    if (source === undefined) continue;

    if (admittedRun !== true)
      errors.push(...inputReferenceErrors(workflow, target.node.id, source, declaredInputs));
    const result = validateTargetEnvironmentReads(
      workflow,
      target,
      source,
      declaredInputs,
      sessionEnv,
      configuredEnvNames
    );
    errors.push(...result.errors);
    warnings.push(...result.warnings);
  }

  return { errors, warnings };
}

export function validateInlineExecInputs(
  workflow: WorkflowDefinition,
  context: ExecInputCheckContext = {}
): ExecInputValidationResult {
  const result = validateExecInputTargets(
    workflow,
    collectExecInputValidationTargets(workflow),
    inlineExecInputSource,
    context
  );
  const sessionsByEnv = sessionInputEnvironment(workflow.inputs);
  const errors = [...result.errors];
  for (const node of workflow.nodes) {
    if (isIncludeDirective(node)) continue;
    visitNodeTemplateSlots(node, slot => {
      if (slot.name !== 'loop.until_bash' && slot.name !== 'loop_group.until_bash') return;
      if (context.admittedRun !== true) {
        const source: ExecInputSource = { text: slot.value, label: slot.path, runtime: 'sh' };
        errors.push(...refusedInputReferences(slot.owner.id, source));
      }
      for (const read of scanEnvironmentReads(slot.value, 'sh')) {
        const session = sessionsByEnv.get(read.name);
        if (session !== undefined) {
          errors.push(
            `Node '${slot.owner.id}' reads '${read.name}' in ${slot.path}, but '${session}' is a session input and cannot be read as a value`
          );
        }
      }
    });
  }
  return { ...result, errors };
}

/** A raw `INPUTS_<NAME>` read of a pack setting that nothing passes to the included node. */
export interface UnpassedPackSettingRead {
  readonly nodeId: string;
  readonly path: string;
  readonly location: string;
  readonly envName: string;
  readonly setting: string;
}

/**
 * Raw `INPUTS_<NAME>` reads, in an included block's own nodes, of the block's pack
 * settings that neither the includer (`passed`) nor the node's own `with:` supplies.
 * At run time such a read gets the INCLUDING run's value. Across packs that is the wrong
 * pack's value, so it is refused at load like the `$INPUTS.<name>` form; from the same
 * pack the read is forwarded instead (`include/inline.ts`). Nodes that arrived through a
 * deeper include carry composed metadata and were checked against their own file when
 * that include was expanded.
 * A named script with no source in `namedScripts` (a flat name discovery did not
 * resolve) cannot be read here and is not checked.
 */
export function findUnpassedPackSettingReads(
  nodes: readonly DagNode[],
  settingNames: readonly string[],
  passed: (name: string) => boolean,
  namedScripts: ReadonlyMap<string, ExecInputSource>
): readonly UnpassedPackSettingRead[] {
  const settingByEnv = new Map(settingNames.map(name => [inputEnvKey(name), name]));
  const found: UnpassedPackSettingRead[] = [];
  for (const node of nodes) {
    visitNodeTemplateSlots(node, slot => {
      if (slot.surface !== 'shell' && slot.surface !== 'script') return;
      if (readComposedMeta(slot.owner) !== undefined) return;
      const source = execSlotSource(slot, namedScripts);
      if (source === undefined) return;
      const owner = slot.owner;
      const bound = ownEnvBindings(owner);
      for (const read of scanEnvironmentReads(source.text, source.runtime)) {
        const setting = settingByEnv.get(read.name);
        if (setting === undefined || passed(setting) || bound.has(read.name)) continue;
        found.push({
          nodeId: owner.id,
          path: slot.path,
          location: `${source.label} line ${String(read.line)}`,
          envName: read.name,
          setting,
        });
      }
    });
  }
  return found;
}

/**
 * Mirrors inputEnvVars: only a non-shell exec node's own `with:` reaches its env, under the
 * variable `inputEnvKey` names, so `with: { my_policy }` replaces setting `my-policy`.
 */
function ownEnvBindings(owner: TemplateSlot['owner']): ReadonlySet<string> {
  const names = isExecNode(owner) && owner.runtime !== 'sh' ? Object.keys(owner.with ?? {}) : [];
  return new Set(names.map(inputEnvKey));
}

/**
 * The settings of `settingNames` that a flattened workflow reads where the engine can see
 * it: `$INPUTS.<name>` in any template slot or command-file body, or a literal
 * `INPUTS_<NAME>` (or `input('<name>')`) read in a bash or script body, unless the node's
 * own `with:` binds that name (a binding that passes `$INPUTS.<name>` counts as its
 * template). Every node of the run counts, composed ones included. A body that cannot be read (a command with no
 * readable file, a named script discovery did not resolve) counts as reading every name:
 * the check this feeds refuses a start, so an unknown read errs toward checking.
 */
export function packSettingReads(
  nodes: readonly DagNode[],
  settingNames: readonly string[],
  namedScripts: ReadonlyMap<string, ExecInputSource>,
  commandContents: ReadonlyMap<string, IncludeCommandContent>
): Set<string> {
  const settings = new Set(settingNames);
  const settingByEnv = new Map(settingNames.map(name => [inputEnvKey(name), name]));
  const reads = new Set<string>();
  const readAll = (): void => {
    for (const name of settingNames) reads.add(name);
  };
  const scanTemplate = (text: string): void => {
    for (const match of text.matchAll(INPUTS_REF)) {
      const name = match[1];
      if (name !== undefined && settings.has(name)) reads.add(name);
    }
  };
  for (const node of nodes) {
    visitNodeTemplateSlots(node, slot => {
      scanTemplate(slot.value);
      if (slot.surface !== 'shell' && slot.surface !== 'script') return;
      const source = execSlotSource(slot, namedScripts);
      if (source === undefined) {
        if (slot.surface === 'script' && !isInlineScript(slot.value)) readAll();
        return;
      }
      const bound = ownEnvBindings(slot.owner);
      for (const read of scanEnvironmentReads(source.text, source.runtime)) {
        const setting = settingByEnv.get(read.name);
        if (setting !== undefined && !bound.has(read.name)) reads.add(setting);
      }
    });
  }
  for (const { name, compiledPrompt, inFanOutBody } of commandFileUses(nodes)) {
    // A fan-out body receives only what its fan-out node's `with:` passes, and that
    // binding was scanned above with the node's other slots.
    if (inFanOutBody) continue;
    if (compiledPrompt !== undefined) {
      scanTemplate(compiledPrompt);
      continue;
    }
    const body = commandContents.get(name);
    if (body?.kind === 'found') scanTemplate(body.content);
    else readAll();
  }
  return reads;
}

/**
 * The body a shell or script slot runs: a bash body, an inline script, or a named script
 * `namedScripts` resolves. Undefined for any other slot, or a named script it lacks.
 */
function execSlotSource(
  slot: TemplateSlot,
  namedScripts: ReadonlyMap<string, ExecInputSource>
): ExecInputSource | undefined {
  if (slot.surface === 'shell') return { text: slot.value, label: 'bash', runtime: 'sh' };
  if (!isExecNode(slot.owner)) return undefined;
  if (isInlineScript(slot.value))
    return { text: slot.value, label: 'script', runtime: slot.owner.runtime };
  return namedScripts.get(slot.value);
}

/**
 * The environment variables `source` reads, in order. A Python or Bun body is scanned for
 * every name it reads; a shell body only for the input variables, since a shell reads
 * ambient variables everywhere, or only for `shellKeys` when given. A `$INPUTS.<name>` in a
 * shell body counts as a read of the variable it is rendered as.
 */
export function scanEnvironmentReads(
  source: string,
  runtime: ExecNode['runtime'],
  shellKeys?: readonly string[]
): readonly EnvironmentRead[] {
  const shellNames =
    shellKeys === undefined
      ? `${INPUT_ENV_PREFIX}[A-Z0-9_]+`
      : `(?:${shellKeys.map(key => key.replace(/[^A-Za-z0-9_]/g, '\\$&')).join('|')})`;
  const matches: Omit<EnvironmentRead, 'line'>[] = [];
  const collect = (
    pattern: RegExp,
    nameIndex: number,
    envName: (name: string) => string = name => name,
    via: EnvironmentRead['via'] = 'env'
  ): void => {
    for (const match of source.matchAll(pattern)) {
      const name = match[nameIndex];
      if (name !== undefined) matches.push({ name: envName(name), offset: match.index, via });
    }
  };

  if (runtime === 'uv') {
    collect(/\bos\.environ\s*\[\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]/g, 2);
    collect(/\bos\.environ\.get\s*\(\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\1(?=\s*(?:,|\)))/g, 2);
  } else if (runtime === 'bun') {
    collect(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g, 1);
    collect(/\bprocess\.env\s*\[\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]/g, 2);
    // `input('<name>')` from `archon:script` reads the same variable. Only a literal name
    // can be checked: a computed one is the script's own lookup, like `process.env[key]`.
    if (/(["'])archon:script\1/.test(source))
      collect(/(?<![\w.$])input\s*\(\s*(["'])([A-Za-z0-9_-]+)\1\s*\)/g, 2, inputEnvKey, 'input');
  } else {
    // `${NAME}`, its length `${#NAME}` and every operator form (`${NAME:-x}`, `${NAME?}`)
    // read the variable.
    collect(new RegExp(`\\$\\{#?(${shellNames})(?![A-Za-z0-9_])`, 'g'), 1);
    collect(new RegExp(`\\$(${shellNames})\\b`, 'g'), 1);
    matches.push(...shellReferenceReads(source));
  }

  matches.sort((left, right) => left.offset - right.offset || left.name.localeCompare(right.name));
  const seen = new Set<string>();
  const reads: EnvironmentRead[] = [];
  for (const match of matches) {
    const line = lineAt(source, match.offset);
    const key = `${match.name}\u0000${String(line)}\u0000${match.via}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reads.push({ ...match, line });
  }
  return reads;
}

function shellReferenceReads(text: string): Omit<EnvironmentRead, 'line'>[] {
  return execInputReferences({ text, runtime: 'sh' })
    .filter(reference => reference.delivered)
    .map(({ name, offset }) => ({ name: inputEnvKey(name), offset, via: 'reference' }));
}

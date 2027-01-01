import { z } from 'zod';
import Ajv from 'ajv';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validateNodeOutput } from '../structured-output';
import { canonicalValueText, COMPOSITION_KEYWORDS } from '../output-ref';
import {
  isHaltNode,
  isComposeFanOutNode,
  isLoopGroupNode,
  definedOutputPaths,
  isLoopNode,
  isWaitNode,
  isWorkflowNode,
  type DagNode,
  type NodeOutput,
  type ResolvedWorkflow,
} from '../schemas';
import { checkLoopCompletion } from '../dag/loop-completion';
import { isRecord } from '@archon/paths/record';

export const dryRunStubValueSchema = z.union([
  z.string(),
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type DryRunStubValue = z.infer<typeof dryRunStubValueSchema>;
export const dryRunStubsSchema = z.unknown().transform((value, ctx) => {
  if (!isRecord(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'expected a mapping of node ids to outputs',
    });
    return z.NEVER;
  }

  const entries: [string, DryRunStubValue][] = [];
  let invalid = false;
  for (const [id, candidate] of Object.entries(value)) {
    const result = dryRunStubValueSchema.safeParse(candidate);
    if (!result.success) {
      invalid = true;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [id],
        message: result.error.issues.map(issue => issue.message).join('; '),
      });
      continue;
    }
    // Validation establishes the union; retaining the raw value preserves own keys
    // such as `__proto__` across the YAML → Zod boundary.
    entries.push([id, candidate as DryRunStubValue]);
  }
  return invalid ? z.NEVER : Object.fromEntries(entries);
});
export type DryRunStubs = z.infer<typeof dryRunStubsSchema>;

export const dryRunIterationStubsSchema = z.unknown().transform((value, ctx) => {
  if (!isRecord(value)) {
    ctx.addIssue({
      code: 'custom',
      message: 'expected a mapping of node ids to iteration outputs',
    });
    return z.NEVER;
  }
  const entries: [string, DryRunStubValue[]][] = [];
  for (const [id, candidate] of Object.entries(value)) {
    if (!isIterationSequence(candidate)) {
      ctx.addIssue({
        code: 'custom',
        path: [id],
        message: 'expected a nonempty array of iteration outputs',
      });
      continue;
    }
    entries.push([id, candidate]);
  }
  return Object.fromEntries(entries);
});
export type DryRunIterationStubs = z.infer<typeof dryRunIterationStubsSchema>;

export function assertDisjointStubs(
  stubs: DryRunStubs,
  iterationStubs: DryRunIterationStubs
): void {
  for (const id of Object.keys(iterationStubs)) {
    if (Object.hasOwn(stubs, id)) {
      throw new Error(`Node '${id}' has both a static stub and fixture.iteration-stubs`);
    }
  }
}

/** Reserved keys of the `.stubs.yaml` fixture format (#2772); `loadDryRunStubs` rejects them so a fixture file is never mis-read as plain stubs. */
export const RESERVED_FIXTURE_KEYS = new Set(['fixture', 'exec-code']);

function isStubValue(value: unknown): value is DryRunStubValue {
  return dryRunStubValueSchema.safeParse(value).success;
}

/** Own indexes only. `every` skips holes, and `Array.from` follows a custom iterator. */
function isIterationSequence(candidate: unknown): candidate is DryRunStubValue[] {
  if (!Array.isArray(candidate) || candidate.length === 0) return false;
  for (let index = 0; index < candidate.length; index += 1) {
    if (!Object.hasOwn(candidate, index) || !isStubValue(candidate[index])) return false;
  }
  return true;
}

function objectPlaceholder(
  schema: Record<string, unknown>,
  rootSchema: Record<string, unknown>
): Record<string, unknown> {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === 'string')
    : [];
  return Object.fromEntries(
    required.map(name => [name, schemaPlaceholder(properties[name], rootSchema)])
  );
}

function nonnegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.max(0, value) : 0;
}

function composedPlaceholderSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const branches = COMPOSITION_KEYWORDS.flatMap(keyword => {
    const values = schema[keyword];
    if (!Array.isArray(values)) return [];
    // One deterministic candidate, not a search over branch combinations. The original
    // schema still validates the result and rejects candidates we cannot satisfy.
    return keyword === 'allOf' ? values : values.slice(0, 1);
  });
  if (branches.length === 0) return schema;
  const parts = [schema, ...branches.filter(isRecord).map(composedPlaceholderSchema)];
  const merged: Record<string, unknown> = Object.assign({}, ...parts);
  if (!parts.some(part => isRecord(part.properties))) return merged;
  const properties = new Map<string, unknown>();
  for (const part of parts) {
    for (const [key, value] of Object.entries(isRecord(part.properties) ? part.properties : {})) {
      properties.set(key, properties.has(key) ? { allOf: [properties.get(key), value] } : value);
    }
  }
  const required = parts.flatMap(part =>
    Array.isArray(part.required)
      ? part.required.filter((key): key is string => typeof key === 'string')
      : []
  );
  return {
    ...merged,
    type: merged.type ?? 'object',
    properties: Object.fromEntries(properties),
    required: [...new Set(required)],
  };
}

function schemaPointer(input: unknown, target: object, path = ''): string | undefined {
  if (input === target) return path;
  if (input === null || typeof input !== 'object') return undefined;
  for (const [key, child] of Object.entries(input)) {
    const segment = encodeURIComponent(key.replaceAll('~', '~0').replaceAll('/', '~1'));
    const found = schemaPointer(child, target, `${path}/${segment}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

function candidateSatisfiesSchema(
  value: unknown,
  schema: Record<string, unknown>,
  rootSchema: Record<string, unknown>
): boolean | undefined {
  // Compile the candidate inside the original resource so local references keep
  // their root. AJV's fragment validator checks only the candidate, not root constraints.
  let key = 'archonPlaceholder';
  while (Object.hasOwn(rootSchema, key)) key += '_';
  const pointer = schemaPointer(rootSchema, schema);
  const context = pointer === undefined ? { ...rootSchema, [key]: schema } : rootSchema;
  const fragment = pointer ?? `/${key}`;
  const ajv = new Ajv({ strict: false });
  try {
    ajv.addSchema(context, 'archon-placeholder');
    return ajv.getSchema(`archon-placeholder#${fragment}`)?.(value) === true;
  } catch {
    // Candidate selection may fall back; final full-schema certification reports
    // an invalid or uncompilable output_format to the operator.
    return undefined;
  }
}

function schemaPlaceholder(input: unknown, rootSchema: Record<string, unknown>): unknown {
  if (!isRecord(input)) return 'TODO';
  const value = placeholderFromSchema(input, rootSchema);
  if (
    !COMPOSITION_KEYWORDS.some(keyword => Array.isArray(input[keyword])) ||
    candidateSatisfiesSchema(value, input, rootSchema) === true
  ) {
    return value;
  }
  return placeholderFromSchema(composedPlaceholderSchema(input), rootSchema);
}

function placeholderFromSchema(
  schema: Record<string, unknown>,
  rootSchema: Record<string, unknown>
): unknown {
  if ('const' in schema) return structuredClone(schema.const);
  if ('default' in schema) return structuredClone(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return structuredClone(schema.enum[0]);
  }

  // A nullable type such as [object, 'null'] stubs as its one non-null type, so the
  // simulation follows the path where a value exists, and as null when the property's
  // own schema rejects that value. A list with two or more non-null types keeps the
  // 'TODO' default. generatedStubFor still certifies the result against the whole output.
  if (Array.isArray(schema.type)) {
    const valueTypes: unknown[] = schema.type.filter(member => member !== 'null');
    if (valueTypes.length <= 1) {
      const value = placeholderForType(valueTypes[0], schema, rootSchema);
      return schema.type.includes('null') &&
        candidateSatisfiesSchema(value, schema, rootSchema) !== true
        ? null
        : value;
    }
  }
  return placeholderForType(schema.type, schema, rootSchema);
}

function placeholderForType(
  type: unknown,
  schema: Record<string, unknown>,
  rootSchema: Record<string, unknown>
): unknown {
  switch (type) {
    case 'object':
      return objectPlaceholder(schema, rootSchema);
    case 'array': {
      const minItems = nonnegativeInteger(schema.minItems);
      return Array.from({ length: minItems }, () => schemaPlaceholder(schema.items, rootSchema));
    }
    case 'boolean':
      return false;
    case 'integer':
      return typeof schema.minimum === 'number' ? Math.ceil(schema.minimum) : 0;
    case 'number':
      return typeof schema.minimum === 'number' ? schema.minimum : 0;
    case 'null':
      return null;
    case 'string': {
      const minLength = nonnegativeInteger(schema.minLength);
      return minLength > 4 ? 'T'.repeat(minLength) : 'TODO';
    }
    default:
      return 'TODO';
  }
}

export function generatedStubFor(node: DagNode): DryRunStubValue {
  if (node.output_format === undefined) {
    return 'TODO';
  }
  if (node.output_format.$async === true) {
    throw new Error(
      `Cannot generate dry-run stub for node '${node.id}': asynchronous output_format schemas are unsupported`
    );
  }

  const value = schemaPlaceholder(node.output_format, node.output_format);
  if (isLoopNode(node) && node.loop.until_field !== undefined) {
    if (!isRecord(value)) {
      throw new Error(
        `Cannot generate dry-run stub for node '${node.id}': loop.until_field requires an object-typed output_format`
      );
    }
    value[node.loop.until_field] = true;
  }

  let compileError: string | undefined;
  const validation = validateNodeOutput(node, value, message => {
    compileError = message;
  });
  if (compileError !== undefined) {
    throw new Error(
      `Cannot generate dry-run stub for node '${node.id}': output_format could not be compiled (${compileError})`
    );
  }
  if (!validation.valid) {
    throw new Error(
      `Cannot generate schema-valid dry-run stub for node '${node.id}': ${validation.errors.join('; ')}`
    );
  }
  if (!isStubValue(value)) {
    throw new Error(
      `Cannot generate dry-run stub for node '${node.id}': output_format produced a placeholder of an unsupported type`
    );
  }
  return typeof value === 'string' ? JSON.stringify(value) : value;
}

async function stubSatisfiesNode(node: DagNode, stub: DryRunStubValue): Promise<boolean> {
  try {
    assertAuthoredStubSatisfiesSchema(node, stub);
  } catch {
    return false;
  }
  if (isLoopNode(node)) {
    const output = completedOutput(node, stub);
    const completion = await checkLoopCompletion<never>(node.loop, {
      payload: 'structuredOutput' in output ? output.structuredOutput : undefined,
      // A scaffold is made without running code, so the check is assumed to pass.
      runUntilBash: () => Promise.resolve(true),
    });
    return completion.kind === 'checked' && completion.checks.some(({ completed }) => completed);
  }
  return true;
}

/**
 * An authored stub stands in for a node's real output, so it owes the same contract.
 *
 * The generated-scaffold route already validates its placeholder against
 * `output_format` (`generatedStubFor` throws on a schema it cannot satisfy); this is
 * that check for a value a fixture wrote by hand, which otherwise reached
 * `completedOutput` unexamined. Without it a fixture keeps passing while the schema it
 * stands in for moves, and the suite's green stops meaning the real run would certify.
 * Throwing here is what the surrounding catch turns into a failed node, so the fixture
 * names the node whose stub is wrong rather than a downstream symptom. The message leaves
 * the errors out: they can quote the stub, whose contents stay out of a fixture report.
 *
 * `stubFor` runs this check for every authored stub except those of time and event waits,
 * which `stubWaitResult` in `dry-run/nodes/wait.ts` judges alone. The check sat at the two
 * hydration sites first and one of them was missed — the loop one, which is the one that
 * matters most: `loop:` is how a workflow declares an iterated verdict, so its schema is
 * usually the contract a composition is built on.
 */
export function assertAuthoredStubSatisfiesSchema(node: DagNode, stub: DryRunStubValue): void {
  if (node.output_format === undefined) return;
  // A string stub stands in for what the node PRINTS, which the engine parses before
  // it validates; a non-string stub already is the structured value. Parse the first
  // the way `certifyExecOutput` does, so a fixture may keep writing either form and
  // both are held to the same contract.
  let value: unknown = stub;
  if (typeof stub === 'string') {
    try {
      value = JSON.parse(stub);
    } catch {
      throw new Error(
        `Stub for node '${node.id}' declares output_format but is not one JSON document`
      );
    }
  }
  let compileError: string | undefined;
  const validation = validateNodeOutput(node, value, message => {
    compileError = message;
  });
  if (compileError !== undefined) {
    throw new Error(
      `Stub for node '${node.id}' cannot be checked: its output_format could not be ` +
        `compiled (${compileError})`
    );
  }
  if (!validation.valid) {
    throw new Error(`Stub for node '${node.id}' does not satisfy its output_format`);
  }
}

function collectsStub(node: DagNode): boolean {
  // `include:` is no longer a DagNode member (#2486) — it never reaches this function.
  return !(
    isWaitNode(node) ||
    isHaltNode(node) ||
    isWorkflowNode(node) ||
    isComposeFanOutNode(node) ||
    isLoopGroupNode(node)
  );
}

/** Build the complete static stub map for an already-expanded workflow definition. */
export async function createDryRunStubScaffold(workflow: ResolvedWorkflow): Promise<DryRunStubs> {
  const stubs = new Map<string, { candidates: DryRunStubValue[]; consumers: DagNode[] }>();
  const visit = (nodes: readonly DagNode[]): void => {
    for (const node of nodes) {
      if (collectsStub(node)) {
        const generated = generatedStubFor(node);
        const existing = stubs.get(node.id);
        if (existing === undefined) {
          stubs.set(node.id, { candidates: [generated], consumers: [node] });
        } else {
          existing.candidates.push(generated);
          existing.consumers.push(node);
        }
      }
      if (isLoopGroupNode(node)) visit(node.loop_group.nodes);
    }
  };
  visit(workflow.nodes);
  const scaffold: [string, DryRunStubValue][] = [];
  for (const [id, { candidates, consumers }] of stubs) {
    const value = await sharedStub(candidates, consumers);
    if (value === undefined) {
      throw new Error(
        `Cannot generate dry-run scaffold: nodes sharing stub key '${id}' require incompatible values`
      );
    }
    scaffold.push([id, value]);
  }
  return Object.fromEntries(scaffold);
}

/** The first candidate that every node reading the stub accepts. */
async function sharedStub(
  candidates: readonly DryRunStubValue[],
  consumers: readonly DagNode[]
): Promise<DryRunStubValue | undefined> {
  for (const candidate of candidates) {
    const accepted = await Promise.all(consumers.map(node => stubSatisfiesNode(node, candidate)));
    if (accepted.every(Boolean)) return candidate;
  }
  return undefined;
}

/** Write a scaffold without ever overwriting an existing fixture. */
export async function writeDryRunStubScaffold(
  workflow: ResolvedWorkflow,
  path: string
): Promise<DryRunStubs> {
  const stubs = await createDryRunStubScaffold(workflow);
  await mkdir(dirname(path), { recursive: true });
  let handle;
  try {
    handle = await open(path, 'wx');
    await handle.writeFile(Bun.YAML.stringify(stubs, null, 2));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'EEXIST') {
      throw new Error(`Dry-run stub scaffold already exists: ${path}`);
    }
    throw error;
  } finally {
    await handle?.close();
  }
  return stubs;
}

export async function loadDryRunStubs(path?: string): Promise<DryRunStubs> {
  if (!path) return {};
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`Dry-run stub file not found: ${path}`);
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(await file.text());
  } catch (error) {
    throw new Error(`Failed to parse dry-run stub file '${path}': ${(error as Error).message}`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid dry-run stub file '${path}': expected one YAML mapping of node ids to outputs`
    );
  }
  const reservedHit = Object.keys(parsed as Record<string, unknown>).find(key =>
    RESERVED_FIXTURE_KEYS.has(key)
  );
  if (reservedHit !== undefined) {
    throw new Error(
      `Invalid dry-run stub file '${path}': contains the fixture key '${reservedHit}' — this is a fixture file; run it with 'workflow test'`
    );
  }
  const result = dryRunStubsSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid dry-run stub file '${path}': ${issues}`);
  }
  return result.data;
}

export function completedOutput(node: DagNode, stub: DryRunStubValue): NodeOutput {
  const declaredOutputPaths = definedOutputPaths(node);
  const contract = declaredOutputPaths !== undefined ? { declaredOutputPaths } : {};
  if (typeof stub === 'string') {
    const structuredOutput: unknown =
      node.output_format === undefined ? undefined : JSON.parse(stub);
    return {
      state: 'completed',
      output: node.output_format === undefined ? stub : canonicalValueText(structuredOutput),
      ...(node.output_format === undefined ? {} : { structuredOutput }),
      ...contract,
    };
  }
  return {
    state: 'completed',
    output: JSON.stringify(stub),
    structuredOutput: stub,
    ...contract,
  };
}

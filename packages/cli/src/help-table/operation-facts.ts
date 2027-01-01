/**
 * What help says from the operator table: the text of each input flag, from the operation's
 * schema, and in the help of one operator command who may use the operation, what it deletes,
 * how it can refuse and what it returns.
 *
 * The one help module that imports the table, which loads every operation's implementation.
 * Only `routes/context.ts` loads it, when the help or usage it prints needs one of the two.
 */
import {
  type AnyOperation,
  operationRefusals,
  PERMISSION_PHRASES,
} from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { inputDescription } from '@archon/core/orchestrator/operation-tools';
import { z } from 'zod';
import { formatSpecLine, type HelpOperation, type HelpSection } from '../help';
import { callerRefusalRows } from './command-refusals';
import type { OperationInput } from './types';

/** Why a permission that names other people does not stop the reader at a terminal. */
const CLI_CALLER =
  'The CLI acts as the operator, who may; in a chat turn it acts as the user who sent the message.';

/** What an operation's input means, as its schema describes it for every surface. */
export function inputText({ operation, key }: OperationInput): string {
  return inputDescription(operatorOperations[operation], key);
}

/** The sections of one operation, each titled with the mode that runs it. */
export function operationFacts({ name, mode }: HelpOperation): HelpSection[] {
  const operation: AnyOperation = operatorOperations[name];
  const { permission, deletes, result } = operation;
  const suffix = mode === undefined ? '' : ` ${mode}`;
  const who = PERMISSION_PHRASES[permission];
  return [
    {
      title: `Who may use it${suffix}:`,
      lines: [`  ${who}.${permission === 'anyone' ? '' : ` ${CLI_CALLER}`}`],
    },
    ...(deletes
      ? [{ title: `Deletes${suffix}:`, lines: deletes.split('\n').map(line => `  ${line}`) }]
      : []),
    {
      title: `Refusals${suffix} (refusal.code):`,
      lines: [
        ...operationRefusals(operation).map(({ code, meaning }) => formatSpecLine(code, meaning)),
        ...callerRefusalRows(operation.readOnly ? [] : ['dry_run']),
      ],
    },
    {
      title: `Result${suffix} (--json prints it whole, beside ok: true):`,
      lines: resultOutline(result).map(({ field, holds }) => formatSpecLine(field, holds)),
    },
  ];
}

/** The parts of a JSON Schema the outline reads; every other keyword only narrows a value. */
interface JsonSchema {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
}

/** One top-level field of a result: its name, `?` when a result can lack it, and what it holds. */
export interface ResultField {
  field: string;
  holds: string;
}

/**
 * A result in a few rows: its top-level fields and, where one holds objects, their field names.
 * Nothing deeper, so that a long result stays short here and is read from `--json`.
 */
export function resultOutline(result: z.ZodType): ResultField[] {
  // An empty registry inlines the named schemas, so nothing here is a reference.
  const schema = z.toJSONSchema(result, { metadata: z.registry() }) as JsonSchema;
  return fieldsOf(variantsOf(schema)).map(({ name, always, schemas }) => ({
    field: always ? name : `${name}?`,
    holds: describe(schemas),
  }));
}

interface Field {
  name: string;
  /** Every variant has it, and requires it. */
  always: boolean;
  /** Every variant has it, required or not. */
  shared: boolean;
  schemas: JsonSchema[];
}

/** The alternatives of `schema`, none of them a choice or an intersection itself. */
function variantsOf(schema: JsonSchema): JsonSchema[] {
  const choice = schema.anyOf ?? schema.oneOf;
  if (choice !== undefined) return choice.flatMap(variantsOf);
  // `type: ['string', 'null']` states the same choice as an `anyOf` of the two.
  if (Array.isArray(schema.type)) return schema.type.map(type => ({ ...schema, type }));
  if (schema.allOf === undefined) return [schema];
  return schema.allOf
    .map(variantsOf)
    .reduce((parts, next) => parts.flatMap(left => next.map(right => merged(left, right))));
}

/** One object with the fields of both. */
function merged(left: JsonSchema, right: JsonSchema): JsonSchema {
  if (left.properties === undefined || right.properties === undefined)
    throw new Error('A result intersects something other than objects with fields');
  return {
    type: 'object',
    properties: { ...left.properties, ...right.properties },
    required: [...(left.required ?? []), ...(right.required ?? [])],
  };
}

/** The fields of object variants, in the order they first appear. */
function fieldsOf(variants: readonly JsonSchema[]): Field[] {
  const names = new Set(variants.flatMap(({ properties = {} }) => Object.keys(properties)));
  return [...names].map(name => {
    const schemas = variants.flatMap(({ properties }) => properties?.[name] ?? []);
    return {
      name,
      always: variants.every(({ required = [] }) => required.includes(name)),
      shared: schemas.length === variants.length,
      schemas,
    };
  });
}

/** What a value of any of `schemas` is, in a few words. */
function describe(schemas: readonly JsonSchema[]): string {
  const variants = schemas.flatMap(variantsOf);
  const objects = variants.filter(({ properties }) => properties !== undefined);
  const others = variants.filter(({ properties }) => properties === undefined).map(describeOther);
  return [...new Set([...(objects.length > 0 ? [describeObjects(objects)] : []), ...others])].join(
    ' | '
  );
}

/** The names of the fields every object variant has, then `...` when some have more. */
function describeObjects(objects: readonly JsonSchema[]): string {
  const fields = fieldsOf(objects);
  const shared = fields.filter(field => field.shared);
  const names = shared.map(({ name, always }) => (always ? name : `${name}?`));
  return `{ ${[...names, ...(shared.length < fields.length ? ['...'] : [])].join(', ')} }`;
}

function describeOther(schema: JsonSchema): string {
  const { type, items } = schema;
  if ('const' in schema) return JSON.stringify(schema.const);
  if (schema.enum !== undefined) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
  switch (type) {
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return type;
    case 'array':
      return `list of ${items === undefined ? 'any JSON value' : describe([items])}`;
    case 'object':
      return 'map';
    case undefined:
      if (Object.keys(schema).every(key => key === '$schema' || key === 'description'))
        return 'any JSON value';
  }
  throw new Error(`The help cannot outline this result schema: ${JSON.stringify(schema)}`);
}

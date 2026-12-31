/**
 * The request block of `archon forge <operation> --help`, derived from the operation's
 * caller-written JSON Schema so the help cannot drift from what the host parses.
 */
import { convertOutputSchema } from '@archon/workflows/output-types/schema-to-ts';
import type { HelpRequest } from './types';

function isSchema(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The placeholder that offers `values` for `name`, such as `<kind: issue|pr>`. */
function choiceTemplate(name: string, values: unknown[]): string {
  return `<${name}: ${values.join('|')}>`;
}

/** A field of an object template: its name and the templates of its value. */
type FieldTemplates = [string, string[]];

/** Every object that takes one template for each field, in field order. */
function objectTemplates(fields: FieldTemplates[]): string[] {
  return fields
    .reduce<string[][]>(
      (combined, [property, templates]) =>
        combined.flatMap(prefix =>
          templates.map(template => [...prefix, `${JSON.stringify(property)}:${template}`])
        ),
      [[]]
    )
    .map(chosen => `{${chosen.join(',')}}`);
}

/**
 * The required fields and their templates, for alternatives that require the same properties
 * with the same templates and differ at most in the `const` of one property, which becomes
 * the choice between them. Undefined otherwise.
 */
function mergedAlternatives(alternatives: unknown[]): FieldTemplates[] | undefined {
  const objects = alternatives.filter(
    (alternative): alternative is Record<string, unknown> =>
      isSchema(alternative) &&
      isSchema(alternative.properties) &&
      Array.isArray(alternative.required)
  );
  const required = objects[0]?.required as string[] | undefined;
  if (objects.length !== alternatives.length || !required) return undefined;
  const sameFields = objects.every(({ required: own }) => {
    const fields = own as string[];
    return fields.length === required.length && required.every(field => fields.includes(field));
  });
  if (!sameFields) return undefined;
  const merged: FieldTemplates[] = [];
  let choices = 0;
  for (const property of required) {
    const schemas = objects.map(object => (object.properties as Record<string, unknown>)[property]);
    if (schemas.every(schema => isSchema(schema) && 'const' in schema)) {
      const values = [...new Set(schemas.map(schema => (schema as { const: unknown }).const))];
      if (values.length > 1) choices += 1;
      const template =
        values.length === 1 ? JSON.stringify(values[0]) : choiceTemplate(property, values);
      merged.push([property, [template]]);
      continue;
    }
    const templates = schemas.map(schema => exampleTemplates(schema, property));
    const first = JSON.stringify(templates[0]);
    if (templates.some(other => JSON.stringify(other) !== first)) return undefined;
    merged.push([property, templates[0]]);
  }
  // Two choices filled in independently would admit pairs that no alternative allows.
  if (choices > 1) return undefined;
  return merged;
}

/**
 * The templates of the requests `schema` admits with only their required properties and
 * one item in each array. Alternatives that all differ only in the `const` of one property,
 * such as a subject's `kind`, print once, with that property as the choice `<kind: issue|pr>`.
 * Otherwise each alternative prints its own templates, and a template two of them share
 * prints once. A `null` alternative prints none.
 * Every value the caller supplies is a bare token outside JSON quotes, `<name>`, or
 * `<name: type>` and `<name: a|b>` when it is not a free string, so a template with any
 * value left unfilled is not JSON and the CLI refuses it before dispatch. Only a `const`,
 * which the template's alternative fixes, prints as JSON. Throws on a schema shape it
 * cannot build from rather than printing a wrong template.
 */
export function exampleTemplates(schema: unknown, name = 'value'): string[] {
  if (!isSchema(schema)) throw new Error(`request schema at '${name}' is not an object`);
  if ('const' in schema) return [JSON.stringify(schema.const)];
  if (Array.isArray(schema.enum)) return [choiceTemplate(name, schema.enum)];
  // `type: ['string', 'null']` states the same choice as an `anyOf` of the two.
  const alternatives =
    schema.anyOf ??
    schema.oneOf ??
    (Array.isArray(schema.type) ? schema.type.map(type => ({ ...schema, type })) : undefined);
  if (Array.isArray(alternatives)) {
    // A `null` alternative adds no template: the request type above the example shows `| null`.
    const valued = alternatives.filter(
      alternative => !isSchema(alternative) || alternative.type !== 'null'
    );
    const merged = mergedAlternatives(valued);
    if (merged) return objectTemplates(merged);
    return [...new Set(valued.flatMap(alternative => exampleTemplates(alternative, name)))];
  }
  switch (schema.type) {
    case 'object': {
      const properties = isSchema(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      return objectTemplates(
        required.map(property => [property, exampleTemplates(properties[property], property)])
      );
    }
    case 'array':
      return exampleTemplates(schema.items, name).map(item => `[${item}]`);
    case 'string':
      return [`<${name}>`];
    case 'integer':
    case 'number':
    case 'boolean':
    case 'null':
      return [`<${name}: ${schema.type}>`];
    default:
      throw new Error(`request schema at '${name}' has no type an example can be built from`);
  }
}

const MAY_BE_EMPTY = 'May be empty.';

/**
 * Every described property as `dotted.path: description`, from all alternatives, once each.
 * An array that may be empty says so, because its template shows one item. An array's items
 * share its path, so an array inside an array adds no such note.
 */
function fieldNotes(
  schema: unknown,
  path: string,
  notes: Map<string, string>,
  isItem = false
): void {
  if (!isSchema(schema)) return;
  if (path && typeof schema.description === 'string') notes.set(path, schema.description);
  for (const alternative of [schema.anyOf, schema.oneOf].flat())
    if (alternative !== undefined) fieldNotes(alternative, path, notes, isItem);
  if (isSchema(schema.properties))
    for (const [property, child] of Object.entries(schema.properties))
      fieldNotes(child, path ? `${path}.${property}` : property, notes);
  if (schema.items !== undefined) fieldNotes(schema.items, path, notes, true);
  if (!isItem) noteMayBeEmpty(schema, path, notes);
}

/**
 * Ends the note of a list field that can be empty with "May be empty.", unless the note
 * already ends with it.
 */
function noteMayBeEmpty(
  schema: Record<string, unknown>,
  path: string,
  notes: Map<string, string>
): void {
  const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0;
  if (!path || schema.type !== 'array' || minItems !== 0) return;
  const note = notes.get(path);
  if (!note?.endsWith(MAY_BE_EMPTY))
    notes.set(path, note ? `${note} ${MAY_BE_EMPTY}` : MAY_BE_EMPTY);
}

/** The request type, its field notes and the template `--data` values for one operation. */
export function forgeRequestHelp(op: string, schema: unknown): HelpRequest {
  const notes = new Map<string, string>();
  fieldNotes(schema, '', notes);
  return {
    type: convertOutputSchema(schema).type,
    notes: [...notes].map(([path, description]) => `${path}: ${description}`),
    examples: exampleTemplates(schema).map(template => `archon forge ${op} --data '${template}'`),
  };
}

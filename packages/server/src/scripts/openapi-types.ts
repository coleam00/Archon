/**
 * Turns the server's OpenAPI document into the TypeScript declarations the console imports
 * (`paths` and `components`). Pure; `generate-api-types.ts` reads the document and writes the file.
 *
 * It covers what `@hono/zod-openapi` writes for our routes, not all of OpenAPI. The document is
 * parsed with strict schemas, so a keyword or a combination it does not cover fails the
 * generation with its place in the document: a schema it half understood would reach the console
 * as a wrong or empty type. To cover a new form, add the keyword below and say what it means in
 * `typeOf`.
 *
 * `unknown` appears only where the document says "any value": a schema with no constraint
 * (`z.unknown()`), or `additionalProperties: true`.
 */
import { z } from '@hono/zod-openapi';

const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'] as const;
type TypeName = (typeof TYPES)[number];

/** What a comment is made of; it stands on a schema, an operation, a response or a parameter. */
interface Described {
  summary?: string;
  description?: string;
  format?: string;
  default?: unknown;
  enum?: readonly unknown[];
  type?: TypeName | readonly TypeName[];
  nullable?: boolean;
}

interface Schema extends Described {
  $ref?: string;
  enum?: (string | number | boolean | null)[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
}

const schemaObject: z.ZodType<Schema> = z.lazy(() =>
  z.strictObject({
    $ref: z.string().optional(),
    type: z.union([z.enum(TYPES), z.array(z.enum(TYPES)).nonempty()]).optional(),
    nullable: z.boolean().optional(),
    enum: z
      .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .nonempty()
      .optional(),
    properties: z.record(z.string(), schemaObject).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.union([z.boolean(), schemaObject]).optional(),
    items: schemaObject.optional(),
    oneOf: z.array(schemaObject).nonempty().optional(),
    anyOf: z.array(schemaObject).nonempty().optional(),
    allOf: z.array(schemaObject).nonempty().optional(),
    description: z.string().optional(),
    default: z.unknown().optional(),
    format: z.string().optional(),
    // Read, but without a TypeScript form: every variant already names its discriminator value,
    // and TypeScript has no type for a range, a length or a pattern.
    discriminator: z.unknown().optional(),
    pattern: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    exclusiveMinimum: z.boolean().optional(),
    exclusiveMaximum: z.boolean().optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    minItems: z.number().optional(),
    maxItems: z.number().optional(),
  })
);

const content = z.record(z.string(), z.strictObject({ schema: schemaObject }));

const LOCATIONS = ['query', 'header', 'path', 'cookie'] as const;
const parameter = z.strictObject({
  name: z.string(),
  in: z.enum(LOCATIONS),
  required: z.boolean().optional(),
  description: z.string().optional(),
  schema: schemaObject,
});

const operation = z.strictObject({
  tags: z.array(z.string()).optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  parameters: z.array(parameter).optional(),
  requestBody: z
    .strictObject({
      description: z.string().optional(),
      required: z.boolean().optional(),
      content,
    })
    .optional(),
  responses: z.record(
    z.string(),
    z.strictObject({ description: z.string(), content: content.optional() })
  ),
  'x-archon-who-may-use': z.unknown().optional(),
});
type Operation = z.infer<typeof operation>;

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const document = z.object({
  paths: z.record(z.string(), z.partialRecord(z.enum(METHODS), operation)),
  components: z.strictObject({
    schemas: z.record(z.string(), schemaObject),
    // Schemas are the only shared component our routes register.
    parameters: z.strictObject({}).optional(),
  }),
});

const REF = '#/components/schemas/';

/** The forms a schema can take; one that mixes two is not covered. */
const FORMS = ['$ref', 'oneOf', 'anyOf', 'allOf'] as const;

const name = (key: string): string => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key));

/** `members` between braces, one to a line; Biome lays out the rest. */
const braces = (members: readonly string[]): string => `{\n${members.join('\n')}\n}`;

const unionOf = (types: readonly string[]): string => [...new Set(types)].join(' | ');

/** The JSDoc block above a member, or nothing. */
function comment(of: Described): string {
  const lines: string[] = [];
  if (of.summary !== undefined) lines.push(of.summary);
  if (of.format !== undefined) lines.push(`Format: ${of.format}`);
  if (of.description) lines.push(`@description ${of.description.trim()}`);
  if (of.default !== undefined) lines.push(`@default ${JSON.stringify(of.default)}`);
  if (of.enum !== undefined)
    lines.push(`@enum {${String(of.type)}${of.nullable === true ? '|null' : ''}}`);
  if (lines.length === 0) return '';
  const text = lines.map(line => line.replaceAll('*/', '*\\/').replaceAll('\n', '\n *     '));
  return text.length === 1 && !text[0].includes('\n')
    ? `/** ${text[0]} */\n`
    : `/**\n * ${text.join('\n * ')}\n */\n`;
}

/** The declarations for `source`, an OpenAPI 3.0 document. Unformatted. */
export function openApiTypes(source: unknown): string {
  const { paths, components } = document.parse(source);

  /** One type of a schema, `null` left out. `listed`: the schema names it among several types. */
  function plainType(schema: Schema, type: TypeName, listed: boolean, at: string): string {
    switch (type) {
      case 'string':
      case 'boolean':
      case 'null':
        return type;
      case 'number':
      case 'integer':
        return 'number';
      case 'array':
        if (schema.items !== undefined) return `(${typeOf(schema.items, `${at}/items`)})[]`;
        if (listed) return 'unknown[]';
        throw new Error(`${at}: an array without items`);
      case 'object':
        return objectType(schema, at);
    }
  }

  function objectType(schema: Schema, at: string): string {
    const { properties = {}, required = [], additionalProperties: more } = schema;
    const own = Object.entries(properties).map(
      ([key, value]) =>
        `${comment(value)}${name(key)}${required.includes(key) ? '' : '?'}: ${typeOf(value, `${at}/${key}`)};`
    );
    const undeclared = required.find(key => !(key in properties));
    if (undeclared !== undefined)
      throw new Error(`${at}: requires ${undeclared}, which it does not declare`);
    const rest =
      more === undefined || more === false
        ? []
        : [`[key: string]: ${more === true ? 'unknown' : typeOf(more, `${at}/*`)};`];
    // An index signature must cover the named fields too, so the two stand beside each other.
    const parts = [own, rest].filter(members => members.length > 0).map(braces);
    return parts.length === 0 ? 'Record<string, never>' : parts.join(' & ');
  }

  /**
   * The branches of a union. One that says only `nullable` is `null`: that is how `z.null()`
   * and `.nullable()` on a union are written. `z.unknown()` is written the same way, so a route
   * must not put it in a union, where it would mean nothing. Any other branch that allows every value would swallow the rest.
   */
  function branches(schemas: readonly Schema[], at: string): string {
    return unionOf(
      schemas.map((branch, index) => {
        const { description: _, ...said } = branch;
        if (said.nullable === true && Object.keys(said).length === 1) return 'null';
        const type = typeOf(branch, `${at}/${String(index)}`);
        if (type === 'unknown') throw new Error(`${at}/${String(index)}: any value in a union`);
        return type;
      })
    );
  }

  function referenced(ref: string, at: string): string {
    const target = ref.startsWith(REF) ? ref.slice(REF.length) : undefined;
    if (target === undefined || !(target in components.schemas))
      throw new Error(`${at}: ${ref} is not a schema of this document`);
    return `components['schemas'][${JSON.stringify(target)}]`;
  }

  /** A schema that names no form and no type: any value, unless it constrains one. */
  function anyValue(schema: Schema, at: string): string {
    const constraint = Object.keys(schema).find(
      key => !['nullable', 'description', 'default'].includes(key)
    );
    if (constraint !== undefined) throw new Error(`${at}: ${constraint} without a type`);
    return 'unknown';
  }

  /** The type of a schema before its own `nullable`. */
  function formType(schema: Schema, at: string): string {
    const { $ref, allOf, oneOf, anyOf, type } = schema;
    if ($ref !== undefined) return referenced($ref, at);
    if (allOf !== undefined)
      return `(${allOf.map((part, index) => `(${typeOf(part, `${at}/${String(index)}`)})`).join(' & ')})`;
    const union = oneOf ?? anyOf;
    if (union !== undefined) return branches(union, at);
    if (schema.enum !== undefined)
      return unionOf(
        schema.enum.filter(value => value !== null).map(value => JSON.stringify(value))
      );
    if (type === undefined) return anyValue(schema, at);
    return typeof type === 'string'
      ? plainType(schema, type, false, at)
      : unionOf(type.map(listed => plainType(schema, listed, true, at)));
  }

  function typeOf(schema: Schema, at: string): string {
    const forms = FORMS.filter(form => schema[form] !== undefined);
    if (forms.length > 1 || (forms.length === 1 && (schema.type ?? schema.enum) !== undefined))
      throw new Error(`${at}: ${forms.join(' and ')} beside another form`);
    const type = formType(schema, at);
    const isNull = schema.nullable === true || schema.enum?.includes(null) === true;
    if (!isNull || type === 'unknown') return type;
    return type === '' ? 'null' : `${type} | null`;
  }

  const contentType = (body: z.infer<typeof content>, at: string): string =>
    braces(
      Object.entries(body).map(
        ([media, { schema }]) => `${name(media)}: ${typeOf(schema, `${at} ${media}`)};`
      )
    );

  function operationType(of: Operation, at: string): string {
    const parameters = LOCATIONS.map(location => {
      const here = (of.parameters ?? []).filter(entry => entry.in === location);
      if (here.length === 0) return `${location}?: never;`;
      const members = here.map(
        entry =>
          `${comment(entry)}${name(entry.name)}${entry.required === true ? '' : '?'}: ${typeOf(entry.schema, `${at} ${entry.name}`)};`
      );
      return `${location}${here.some(entry => entry.required) ? '' : '?'}: ${braces(members)};`;
    });
    const body = of.requestBody;
    const responses = Object.entries(of.responses).map(([status, response]) => {
      const members = [
        'headers: {\n[name: string]: unknown;\n};',
        response.content === undefined
          ? 'content?: never;'
          : `content: ${contentType(response.content, `${at} ${status}`)};`,
      ];
      return `${comment(response)}${status}: ${braces(members)};`;
    });
    return braces([
      `parameters: ${braces(parameters)};`,
      body === undefined
        ? 'requestBody?: never;'
        : `${comment(body)}requestBody${body.required === true ? '' : '?'}: ${braces([`content: ${contentType(body.content, `${at} body`)};`])};`,
      `responses: ${braces(responses)};`,
    ]);
  }

  const pathMembers = Object.entries(paths).map(([path, methods]) => {
    const members = METHODS.map(method => {
      const of = methods[method];
      return of === undefined
        ? `${method}?: never;`
        : `${comment({ summary: of.summary, description: of.description })}${method}: ${operationType(of, `${method} ${path}`)};`;
    });
    const none = LOCATIONS.map(location => `${location}?: never;`);
    return `${JSON.stringify(path)}: ${braces([`parameters: ${braces(none)};`, ...members])};`;
  });
  const schemaMembers = Object.entries(components.schemas).map(
    ([key, schema]) => `${comment(schema)}${name(key)}: ${typeOf(schema, key)};`
  );

  return [
    "/**\n * Generated from the server's OpenAPI document by `bun run generate:api-types`.\n * Do not make direct changes to the file.\n */\n",
    `export interface paths ${braces(pathMembers)}`,
    `export interface components ${braces([`schemas: ${braces(schemaMembers)};`])}`,
    '',
  ].join('\n');
}

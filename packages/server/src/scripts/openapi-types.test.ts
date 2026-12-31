import { describe, expect, test } from 'bun:test';
import { formatApiTypes } from './generate-api-types';
import { openApiTypes } from './openapi-types';

const generate = (schemas: Record<string, unknown>, paths: Record<string, unknown> = {}): string =>
  formatApiTypes(openApiTypes({ openapi: '3.0.0', info: {}, paths, components: { schemas } }));

/** What `schema` turns into, as the type of a member named `Subject`. */
const typeOf = (schema: unknown): string =>
  /^    Subject: (.*);\n  \};\n\}\n$/ms.exec(generate({ Subject: schema }))?.[1] ?? 'no type';

const text = { type: 'string' };
const nothing = { nullable: true };

describe('a schema', () => {
  test('an array of a union puts the whole union in the array', () => {
    expect(typeOf({ type: 'array', items: { anyOf: [text, { type: 'integer' }] } })).toBe(
      '(string | number)[]'
    );
    expect(typeOf({ type: 'array', items: { type: 'string', enum: ['a', 'b'] } })).toBe(
      "('a' | 'b')[]"
    );
  });

  test('a union with null keeps its other branches', () => {
    expect(typeOf({ anyOf: [text, nothing] })).toBe('string | null');
    expect(typeOf({ anyOf: [text, { type: 'object', nullable: true, enum: [null] }] })).toBe(
      'string | null'
    );
  });

  test('null is written once when both the enum and nullable say it', () => {
    expect(typeOf({ type: 'string', nullable: true, enum: ['a', null] })).toBe("'a' | null");
  });

  test('a union inside an intersection keeps its grouping, and null applies to the whole', () => {
    const allOf = [{ oneOf: [text, { type: 'number' }] }, { type: 'boolean' }];
    expect(typeOf({ allOf })).toBe('(string | number) & boolean');
    expect(typeOf({ allOf, nullable: true })).toBe('((string | number) & boolean) | null');
  });

  test('named fields and other keys stand beside each other', () => {
    const type = typeOf({
      type: 'object',
      properties: { id: text, 'x-y': text },
      required: ['id'],
      additionalProperties: { type: 'number' },
    });
    expect(type.replace(/\s+/g, ' ')).toBe(
      "{ id: string; 'x-y'?: string; } & { [key: string]: number; }"
    );
  });

  test('any value is unknown, and an object with no fields has none', () => {
    expect(typeOf(nothing)).toBe('unknown');
    expect(typeOf({ type: 'object', properties: {} })).toBe('Record<string, never>');
  });
});

test('an operation carries its parameters, body, responses and comments', () => {
  const json = (schema: unknown): unknown => ({ 'application/json': { schema } });
  const generated = generate(
    { Run: { type: 'object', properties: { id: text }, required: ['id'] } },
    {
      '/api/runs/{id}': {
        post: {
          summary: 'Change a run */ now',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: text },
            { name: 'limit', in: 'query', schema: { type: 'integer' } },
          ],
          requestBody: { required: true, content: json({ $ref: '#/components/schemas/Run' }) },
          responses: {
            200: { description: 'The run', content: json(text) },
            204: { description: '' },
          },
        },
      },
    }
  ).replace(/\s+/g, ' ');
  expect(generated).toContain('/** Change a run *\\/ now */ post: {');
  expect(generated).toContain('query?: { limit?: number; };');
  expect(generated).toContain('path: { id: string; };');
  expect(generated).toContain(
    "requestBody: { content: { 'application/json': components['schemas']['Run']; }; };"
  );
  expect(generated).toContain('/** @description The run */ 200: {');
  expect(generated).toContain('204: { headers: { [name: string]: unknown; }; content?: never; };');
});

describe('a form the generator does not cover fails, naming its place', () => {
  test.each([
    ['a keyword', { type: 'object', patternProperties: {} }, 'patternProperties'],
    ['a type', { type: 'date' }, 'Subject'],
    ['a union beside a type', { ...text, oneOf: [text] }, 'Subject: oneOf beside another form'],
    ['a constraint without a type', { pattern: 'a' }, 'Subject: pattern without a type'],
    ['an array without items', { type: 'array' }, 'Subject: an array without items'],
    ['any value in a union', { anyOf: [text, {}] }, 'Subject/1: any value in a union'],
    ['a missing schema', { $ref: '#/components/schemas/Gone' }, 'Gone is not a schema'],
    [
      'a nested form',
      { type: 'object', properties: { a: { type: 'array' } } },
      'Subject/a: an array without items',
    ],
  ])('%s', (_form, schema, message) => {
    expect(() => generate({ Subject: schema })).toThrow(message);
  });
});

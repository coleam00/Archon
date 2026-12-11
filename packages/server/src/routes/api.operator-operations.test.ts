/**
 * A new operation gets its HTTP route and OpenAPI from its table entry alone: the `echo`
 * fixture has no code in the server, and is served at its address with its refusals'
 * statuses and its refusal set's error component.
 */
import { describe, expect, test } from 'bun:test';
import { echoOperations } from '@archon/core/operations/operation.test-fixture';
import { httpSurface, operationApp } from '../test-support/operation-surface';

describe('an operation the server has no code for', () => {
  test('answers its result, its typed refusal and its input refusal', async () => {
    // The surface checks each refusal's status against its kind and its body's `error`.
    const surface = httpSurface(echoOperations, {});
    expect(await surface.call('echo', { value: 'x' })).toEqual({
      ok: true,
      result: { value: 'x' },
    });
    expect(await surface.call('echo', { value: 'no' })).toEqual({
      ok: false,
      refusal: { code: 'echo_refused', message: "The echo refuses 'no'." },
    });
    expect(await surface.call('echo', { value: '' })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });

  test('is in the OpenAPI document with its statuses and its refusal component', () => {
    const document = operationApp(echoOperations, {}).getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'Echo', version: '1' },
    });
    const route = document.paths?.['/api/test/echo']?.post;
    expect(route?.summary).toBe('Echo a value');
    expect(Object.keys(route?.responses ?? {}).sort()).toEqual(['200', '400', '409', '500']);
    expect(route?.responses['409']).toEqual({
      description: 'The echo refused this value',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/EchoRefusalError' } },
      },
    });
    expect(document.components?.schemas).toHaveProperty('EchoRefusal');
  });
});

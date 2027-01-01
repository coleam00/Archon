/**
 * A new operation gets its HTTP route and OpenAPI from its table entry alone: the `echo`
 * fixture has no code in the server, and is served at its address with its refusals'
 * statuses and its refusal set's error component.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { echoOperations } from '@archon/core/operations/operation.test-fixture';
import { operatorOperations, type OperatorDeps } from '@archon/core/operations/operator-operations';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { OpenAPIHono } from '@hono/zod-openapi';
import { attentionInstall } from '../test-support/attention-install';
import { httpSurface, operationApp } from '../test-support/operation-surface';
import { operatorRoutes } from '../services/operator-routes';
import { registerApiRoutes } from './api';
import { validationErrorHook } from './openapi-defaults';

/** Registering `/mcp` asks the attention store for its signal; every `run` here is stubbed. */
const registrationDeps = () => ({ queue: attentionInstall().queue }) as OperatorDeps;

describe('an operation the server has no code for', () => {
  test('answers its result, its typed refusal and its input refusal', async () => {
    // The surface checks each refusal's status against its kind and its body's `error`.
    const surface = httpSurface(echoOperations, operationApp(echoOperations, {}), {
      echo_refused: 409,
      input_invalid: 400,
    });
    expect(await surface.call('testEcho', { value: 'x' })).toEqual({
      ok: true,
      result: { value: 'x' },
    });
    expect(await surface.call('testEcho', { value: 'no' })).toEqual({
      ok: false,
      refusal: { code: 'echo_refused', message: "The echo refuses 'no'." },
    });
    expect(await surface.call('testEcho', { value: '' })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });

  // A body the client left out, with no Content-Type, is validated like any other: it never
  // reaches `run` as an unchecked `{}`.
  test('refuses a POST with no body as input_invalid, and documents the body as required', async () => {
    const app = operationApp(echoOperations, {});
    const response = await app.request('/api/test/echo', { method: 'POST' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ refusal: { code: 'input_invalid' } });
    const document = app.getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'Echo', version: '1' },
    });
    expect(document.paths?.['/api/test/echo']?.post?.requestBody).toMatchObject({ required: true });
  });

  test('is in the OpenAPI document with its statuses and its refusal component', () => {
    const document = operationApp(echoOperations, {}).getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'Echo', version: '1' },
    });
    const route = document.paths?.['/api/test/echo']?.post;
    expect(route?.summary).toBe('Echo a value');
    expect(Object.keys(route?.responses ?? {}).sort()).toEqual(['200', '400', '409', '415', '500']);
    expect(route?.responses['409']).toEqual({
      description: '- `echo_refused`: The echo refuses this value.',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/TestRefusalError' } },
      },
    });
    expect(route?.responses['400']).toMatchObject({
      description: expect.stringMatching(/^- `input_invalid`: /),
    });
    expect(document.components?.schemas).toHaveProperty('TestRefusal');
  });

  test('documents a failed refusal beside the server error it shares 500 with', () => {
    const document = operationApp(operatorOperations, {} as OperatorDeps).getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'Operations', version: '1' },
    });
    const { path } = operatorOperations.isolationComplete.http;
    expect(document.paths?.[path]?.post?.responses['500']).toMatchObject({
      description: expect.stringMatching(
        /^- `removal_incomplete`: .+\n\nWithout a refusal: a server error\.$/
      ),
    });
  });
});

test('an attention read whose store fails answers 500 with its own message', async () => {
  const run = spyOn(operatorOperations.attentionGet, 'run').mockRejectedValue(
    new Error('store down')
  );
  try {
    // `run` is stubbed, so nothing reads the deps.
    const app = operationApp(operatorOperations, {} as OperatorDeps);
    const response = await app.request('/api/attention/get?ref=ask:a1');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to get the attention item' });
  } finally {
    run.mockRestore();
  }
});

test('the API serves the operations over the deps the server gives it', async () => {
  const refusal = { code: 'config_refused', message: 'Not here.' } as const;
  const set = spyOn(operatorOperations.capacitySet, 'run').mockImplementation(async () => ({
    ok: false,
    refusal,
  }));
  try {
    const operatorDeps = registrationDeps();
    const app = new OpenAPIHono({ defaultHook: validationErrorHook });
    registerApiRoutes(app, {} as never, {} as never, undefined, undefined, {}, undefined, {
      operator: operatorRoutes(operatorDeps),
    });
    const response = await app.request('/api/capacity/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resource: 'checks', limit: 2 }),
    });
    expect(response.status).toBe(409);
    expect(set.mock.calls[0]?.[1]).toEqual({ resource: 'checks', limit: 2 });
    expect(set.mock.calls[0]?.[0]).toBe(operatorDeps);
  } finally {
    set.mockRestore();
  }
});

test('a run starts through runStart at /api/run/start; the old run route is gone', async () => {
  const started: RunStarted = {
    startId: null,
    receiptId: 'r1',
    workflowName: 'build',
    status: 'admitted',
    runId: 'run-1',
    start: { receiptId: 'r1', outcome: 'matched', bindings: [] },
  };
  const start = spyOn(operatorOperations.runStart, 'run').mockImplementation(async () => ({
    ok: true,
    result: started,
  }));
  try {
    const app = new OpenAPIHono({ defaultHook: validationErrorHook });
    registerApiRoutes(app, {} as never, {} as never, undefined, undefined, {}, undefined, {
      operator: operatorRoutes(registrationDeps()),
    });
    const post = (path: string, body: object) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const response = await post('/api/run/start', { workflow: 'build', project: 'p' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(started);
    expect((await post('/api/workflows/build/run', { message: 'go' })).status).toBe(404);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    start.mockRestore();
  }
});

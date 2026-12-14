import { expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { observingResponseSchema, registerObservingRoute } from './api.observing';

test('the read serves the observing sources with their reads and the recorded last pass', async () => {
  const app = new OpenAPIHono();
  const lastPass = { at: '2026-11-24T12:00:00Z', pid: 7, ok: true, parts: {} };
  registerObservingRoute(app, {
    observing: [
      {
        sourceInstanceId: 'forge',
        everySeconds: 30,
        labels: [
          { bindingId: 'b1', repo: { host: 'example.test', path: 'o/r' }, label: 'go' },
          {
            bindingId: 'b3',
            repo: { host: 'example.test', path: 'o/r' },
            label: 'ship',
            labellers: ['maintainer'],
          },
        ],
        openedIssues: [],
        unservedBindings: [{ bindingId: 'b2', reason: 'names no label' }],
        wakes: [],
        pastDeadlineWakes: [],
      },
    ],
    lastPass: async () => ({ kind: 'read', pass: lastPass }),
  });
  const body = observingResponseSchema.parse(await (await app.request('/api/observing')).json());
  expect(body.sources[0]).toMatchObject({ source: 'forge', everySeconds: 30 });
  expect(body.sources[0]?.labels).toEqual([
    { bindingId: 'b1', repo: { host: 'example.test', path: 'o/r' }, label: 'go' },
    {
      bindingId: 'b3',
      repo: { host: 'example.test', path: 'o/r' },
      label: 'ship',
      labellers: ['maintainer'],
    },
  ]);
  expect(body.sources[0]?.unserved.map(binding => binding.bindingId)).toEqual(['b2']);
  expect(body.lastPass?.at).toBe(lastPass.at);
});

test('with no sources and no recorded pass the read says so', async () => {
  const app = new OpenAPIHono();
  registerObservingRoute(app, { observing: [], lastPass: async () => ({ kind: 'none' }) });
  expect(await (await app.request('/api/observing')).json()).toEqual({
    sources: [],
    lastPass: null,
    lastPassUnreadable: null,
  });
});

test('a last-pass record that does not read is reported as unreadable, not as no pass', async () => {
  const app = new OpenAPIHono();
  registerObservingRoute(app, {
    observing: [],
    lastPass: async () => ({ kind: 'unreadable', reason: 'ok: expected boolean' }),
  });
  expect(await (await app.request('/api/observing')).json()).toEqual({
    sources: [],
    lastPass: null,
    lastPassUnreadable: 'ok: expected boolean',
  });
});

test('the OpenAPI document declares the optional labellers of a label read', () => {
  const app = new OpenAPIHono();
  registerObservingRoute(app, { observing: [], lastPass: async () => ({ kind: 'none' }) });
  const document = app.getOpenAPIDocument({
    openapi: '3.0.0',
    info: { title: 'Observing', version: '1' },
  });
  const observing = document.components?.schemas?.Observing as {
    properties: {
      sources: {
        items: {
          properties: {
            labels: { items: { properties: Record<string, unknown>; required: string[] } };
          };
        };
      };
    };
  };
  const labelRead = observing.properties.sources.items.properties.labels.items;
  expect(labelRead.properties.labellers).toEqual({
    type: 'array',
    items: { type: 'string', minLength: 1 },
  });
  expect(labelRead.required).not.toContain('labellers');
});

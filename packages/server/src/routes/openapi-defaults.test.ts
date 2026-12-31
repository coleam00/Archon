import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { getLog } from '../server-log';
import { appErrorHandler } from './openapi-defaults';

describe('appErrorHandler', () => {
  const thrown = {
    '/throws': new Error('boom'),
    '/unavailable': new HTTPException(503, { message: 'upstream down' }),
  };
  const app = new OpenAPIHono();
  app.onError(appErrorHandler);
  for (const [path, err] of Object.entries(thrown)) {
    app.get(path, () => {
      throw err;
    });
  }
  const bodySchema = z.object({ title: z.string().optional() });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/json-body',
      request: { body: { content: { 'application/json': { schema: bodySchema } } } },
      responses: { 200: { description: 'ok' } },
    }),
    c => c.body(null, 200)
  );
  const logError = spyOn(getLog(), 'error').mockImplementation(() => {});
  afterEach(() => logError.mockClear());

  test.each(Object.keys(thrown) as (keyof typeof thrown)[])(
    '%s is a server failure: 500 without the error text, the error itself logged',
    async path => {
      const response = await app.request(path);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0]?.[0]).toMatchObject({ err: thrown[path] });
    }
  );

  test.each([undefined, 'text/plain'])(
    'a body sent as %s is the caller to correct: 400 naming the Content-Type to use',
    async contentType => {
      const response = await app.request('/json-body', {
        method: 'POST',
        headers: contentType === undefined ? {} : { 'Content-Type': contentType },
        // Bytes, because a string body would set a Content-Type of its own.
        body: new TextEncoder().encode('{"title":"x"}'),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: expect.stringContaining('send JSON as application/json'),
      });
      expect(logError).not.toHaveBeenCalled();
    }
  );
});

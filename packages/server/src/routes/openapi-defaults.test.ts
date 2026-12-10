import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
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
});

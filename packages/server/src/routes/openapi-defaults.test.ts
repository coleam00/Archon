import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { getLog } from '../server-log';
import { appErrorHandler } from './openapi-defaults';

describe('appErrorHandler', () => {
  const app = new OpenAPIHono();
  app.onError(appErrorHandler);
  app.get('/throws', () => {
    throw new Error('boom');
  });
  app.get('/unavailable', () => {
    throw new HTTPException(503, { message: 'upstream down' });
  });
  const logError = spyOn(getLog(), 'error').mockImplementation(() => {});
  afterEach(() => logError.mockClear());

  test.each(['/throws', '/unavailable'])(
    '%s is a server failure: a logged 500 without the error text',
    async path => {
      const response = await app.request(path);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0]?.[1]).toBe('unhandled_request_error');
    }
  );
});

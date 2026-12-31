import { beforeEach, expect, spyOn, test } from 'bun:test';
import {
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebAPIRequestError,
} from '@slack/web-api';
import { logFailure } from './log';

const logs = spyOn(console, 'error').mockImplementation(() => {});
beforeEach(() => {
  logs.mockClear();
});

/** The `err` of the one line `logFailure` writes for `error`. */
function loggedErr(error: unknown): unknown {
  logFailure('chat.markdown', error);
  expect(logs).toHaveBeenCalledTimes(1);
  const { err, ...rest } = JSON.parse(String(logs.mock.calls[0]?.[0])) as { err: unknown };
  expect(rest).toEqual({ platform: 'slack', operation: 'chat.markdown' });
  return err;
}

test('a Slack platform error logs its code and the error Slack returned, and nothing else it holds', () => {
  const error = new WebAPIPlatformError({
    ok: false,
    error: 'channel_not_found',
    response_metadata: { messages: ['sent to U123'] },
  });
  expect(loggedErr(error)).toEqual({
    code: 'slack_webapi_platform_error',
    error: 'channel_not_found',
  });
});

test('a Slack request error logs its code, and nothing of its message or cause', () => {
  expect(loggedErr(new WebAPIRequestError(new Error('sent xoxb-secret as U123')))).toEqual({
    code: 'slack_webapi_request_error',
  });
});

test('a Slack HTTP error logs its status, and nothing of its headers or body', () => {
  const error = new WebAPIHTTPError(
    502,
    'Bad Gateway',
    { 'x-slack-user': 'U123' },
    'upstream failed'
  );
  expect(loggedErr(error)).toEqual({
    code: 'slack_webapi_http_error',
    statusCode: 502,
  });
});

test('a Slack rate limit logs the seconds to wait', () => {
  expect(loggedErr(new WebAPIRateLimitedError(30))).toEqual({
    code: 'slack_webapi_rate_limited_error',
    retryAfter: 30,
  });
});

test('an error that is not from Slack logs only its name', () => {
  const error = Object.assign(new TypeError('connect 10.0.0.1'), { code: 'ECONNREFUSED' });
  expect(loggedErr(error)).toEqual({ name: 'TypeError' });
});

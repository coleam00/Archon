import { beforeEach, expect, spyOn, test } from 'bun:test';
import { ErrorCode } from '@slack/web-api';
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

// Shaped like the errors @slack/web-api throws: a code, plus that code's own fields.
const slackError = (code: ErrorCode, fields: object): Error =>
  Object.assign(new Error('sent xoxb-secret as U123'), { code, ...fields });

test('a Slack platform error logs its code and the error Slack returned, and nothing else it holds', () => {
  const error = slackError(ErrorCode.PlatformError, {
    data: { ok: false, error: 'channel_not_found', needed: 'chat:write', user: 'U123' },
  });
  expect(loggedErr(error)).toEqual({
    name: 'Error',
    code: 'slack_webapi_platform_error',
    error: 'channel_not_found',
  });
});

test('a Slack request error logs its code, and nothing of its message or cause', () => {
  const error = slackError(ErrorCode.RequestError, { original: new Error('socket hang up') });
  expect(loggedErr(error)).toEqual({ name: 'Error', code: 'slack_webapi_request_error' });
});

test('a Slack HTTP error logs its status, and nothing of its headers or body', () => {
  const error = slackError(ErrorCode.HTTPError, {
    statusCode: 502,
    statusMessage: 'Bad Gateway',
    headers: { 'x-slack-user': 'U123' },
    body: 'upstream failed',
  });
  expect(loggedErr(error)).toEqual({
    name: 'Error',
    code: 'slack_webapi_http_error',
    statusCode: 502,
  });
});

test('a Slack rate limit logs the seconds to wait', () => {
  expect(loggedErr(slackError(ErrorCode.RateLimitedError, { retryAfter: 30 }))).toEqual({
    name: 'Error',
    code: 'slack_webapi_rate_limited_error',
    retryAfter: 30,
  });
});

test('an error that is not from Slack logs only its name', () => {
  const error = Object.assign(new TypeError('connect 10.0.0.1'), { code: 'ECONNREFUSED' });
  expect(loggedErr(error)).toEqual({ name: 'TypeError' });
});

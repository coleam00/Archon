import { describe, expect, test } from 'bun:test';
import { serializeLoggedError } from './log-error-serializer';

describe('serializeLoggedError', () => {
  test('drops the failed request a vendor SDK error carries, and pg detail and client', () => {
    // grammy GrammyError: payload holds the chat id (the user's id in a private
    // chat) and the message text.
    const grammy = Object.assign(new Error('Call to sendMessage failed! (400: Bad Request)'), {
      name: 'GrammyError',
      error_code: 400,
      method: 'sendMessage',
      payload: { chat_id: 123456789, text: 'Help @alice' },
    });
    // discord.js DiscordAPIError: requestBody holds the message content.
    const discord = Object.assign(new Error('Invalid Form Body'), {
      name: 'DiscordAPIError[50035]',
      code: 50035,
      requestBody: { files: undefined, json: { content: 'Help @alice' } },
    });
    // An HTTP client's error: request holds the comment body.
    const http = Object.assign(new Error('Validation Failed'), {
      name: 'HttpError',
      status: 422,
      request: { method: 'POST', url: 'https://api.github.com/x', body: '{"body":"Help @alice"}' },
    });

    // pg constraint error: detail holds the conflicting row values.
    const pg = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      detail: 'Key (platform, platform_user_id)=(telegram, 123456789) already exists.',
    });
    // pg-pool idle-connection error: client is the whole pg client.
    const pgPool = Object.assign(new Error('terminating connection'), {
      code: '57P01',
      client: { user: 'archon_user', host: 'db.internal', secretKey: 987654321 },
    });

    const logged = JSON.stringify([grammy, discord, http, pg, pgPool].map(serializeLoggedError));

    expect(logged).not.toContain('alice');
    expect(logged).not.toContain('123456789');
    expect(logged).not.toContain('secretKey');
    expect(logged).not.toContain('archon_user');
    expect(serializeLoggedError(grammy)).toMatchObject({ name: 'GrammyError', error_code: 400 });
    expect(serializeLoggedError(discord)).toMatchObject({ code: 50035 });
    expect(serializeLoggedError(http)).toMatchObject({ status: 422 });
    expect(serializeLoggedError(pg)).toMatchObject({
      message: 'duplicate key value violates unique constraint',
      code: '23505',
    });
    expect(serializeLoggedError(pgPool)).toMatchObject({
      message: 'terminating connection',
      code: '57P01',
    });
  });

  test('drops those fields from every error inside the logged one', () => {
    const sdk = (): Error =>
      Object.assign(new Error('sdk failed'), { payload: 'payload-text', code: 1 });
    const group = new AggregateError([sdk()], 'all failed');
    const holder = Object.assign(new Error('held'), { inner: sdk(), errors: [sdk()] });
    for (const error of [group, holder, new Error('outer', { cause: sdk() })]) {
      const logged = JSON.stringify(serializeLoggedError(error));
      expect(logged).toContain('sdk failed');
      expect(logged).not.toContain('payload-text');
    }
  });

  test('joins causes into the message and the stack, and survives errors that hold each other', () => {
    const inner = new Error('inner');
    const outer = Object.assign(new Error('outer', { cause: inner }), {
      self: undefined as unknown,
    });
    outer.self = outer;
    inner.cause = outer;
    expect(serializeLoggedError(outer)).toMatchObject({
      message: 'outer: inner',
      stack: expect.stringMatching(/outer[\s\S]*\ncaused by: [\s\S]*inner/),
    });
    const group = new AggregateError([], 'loop');
    group.errors.push(group);
    expect(serializeLoggedError(group)).toMatchObject({ message: 'loop', aggregateErrors: [] });
  });

  test('says a wrapped database error once, with its code and without its row values', () => {
    const pg = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: 'Key (id)=(private-value) already exists.',
    });
    const wrapped = new Error('Failed to cancel workflow run: duplicate key', { cause: pg });
    const outer = new Error(`Failed to end: ${wrapped.message}`, { cause: wrapped });
    const logged = serializeLoggedError(outer);
    expect(logged).toMatchObject({
      message: 'Failed to end: Failed to cancel workflow run: duplicate key',
      code: '23505',
    });
    expect(JSON.stringify(logged)).not.toContain('private-value');
  });

  test('passes a thrown non-object through', () => {
    expect(serializeLoggedError(null as unknown as Error) as unknown).toBeNull();
    expect(serializeLoggedError('boom' as unknown as Error) as unknown).toBe('boom');
  });

  test('keeps an ordinary error intact', () => {
    const err = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
    expect(serializeLoggedError(err)).toMatchObject({
      type: 'Error',
      message: 'spawn failed',
      code: 'ENOENT',
    });
  });
});

// @archon-test-isolated
import { beforeEach, expect, mock, test } from 'bun:test';
import { ZodError } from 'zod';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';

const paths = await import('@archon/paths');
const warn = mock(() => undefined);
mock.module('@archon/paths', () => ({
  ...paths,
  createLogger: () => ({ warn }),
}));

const { parseStoredResourceStartIntent } = await import('./stored-intent');

beforeEach(() => {
  warn.mockClear();
});

const intent = {
  bindingId: 'binding',
  bindingRevision: '1',
  hostId: 'host',
  runAsUserId: '22222222-2222-4222-8222-222222222222',
  resource: 'repo:history',
  capacity: 1,
  overlap: 'queue',
  launch: {
    cwd: '/tmp/test',
    workflowName: 'test',
    inputs: {},
    isolation: { kind: 'in-place' },
  },
} satisfies ResourceStartBindingIntent;

test('drops unknown keys with one log line and keeps every declared field strict', () => {
  const parsed = parseStoredResourceStartIntent({
    ...intent,
    futureField: 'history',
    another: 1,
  });
  expect(parsed).toEqual(intent);
  expect(parsed).not.toHaveProperty('futureField');
  expect(parsed).not.toHaveProperty('another');
  expect(warn).toHaveBeenCalledWith(
    { keys: ['another', 'futureField'] },
    'db.resource_start_intent_unknown_keys_stripped'
  );
  expect(warn).toHaveBeenCalledTimes(1);

  expect(() => parseStoredResourceStartIntent({ ...intent, hostId: 42 })).toThrow();
  expect(warn).toHaveBeenCalledTimes(1);
});

test('a current intent parses without logging', () => {
  expect(parseStoredResourceStartIntent(intent)).toMatchObject({ bindingId: 'binding' });
  expect(warn).not.toHaveBeenCalled();
});

test('one dropped key set is named once, not per receipt', () => {
  parseStoredResourceStartIntent({ ...intent, betaKey: 1, zetaKey: 2 });
  parseStoredResourceStartIntent({ ...intent, zetaKey: 2, betaKey: 1 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    { keys: ['betaKey', 'zetaKey'] },
    'db.resource_start_intent_unknown_keys_stripped'
  );
});

test('an unknown key inside a declared object is dropped at its own path', () => {
  const nested = {
    ...intent,
    launch: { ...intent.launch, futureField: 1, isolation: { kind: 'in-place', deeper: 2 } },
  };
  const parsed = parseStoredResourceStartIntent(nested);
  expect(parsed).toEqual(intent);
  expect(parsed.launch).not.toHaveProperty('futureField');
  expect(parsed.launch.isolation).not.toHaveProperty('deeper');
  expect(warn).toHaveBeenCalledWith(
    { keys: ['launch.futureField', 'launch.isolation.deeper'] },
    'db.resource_start_intent_unknown_keys_stripped'
  );
});

test('a malformed declared field inside a declared object still fails', () => {
  const malformed = { ...intent, launch: { ...intent.launch, workflowName: 42 } };
  expect(() => parseStoredResourceStartIntent(malformed)).toThrow();
});

test('a missing launch still fails, so the reader never defaults it', () => {
  expect(() => parseStoredResourceStartIntent({ ...intent, launch: undefined })).toThrow();
});

test('a declared-field failure beside an unknown key keeps both issues', () => {
  const both = { ...intent, hostId: 42, futureField: 1 };
  const error = (() => {
    try {
      parseStoredResourceStartIntent(both);
    } catch (caught) {
      return caught as ZodError;
    }
    throw new Error('the invalid hostId parsed');
  })();
  expect(error).toBeInstanceOf(ZodError);
  expect(error.issues.map(issue => [issue.code, issue.path])).toEqual(
    expect.arrayContaining([
      ['invalid_type', ['hostId']],
      ['unrecognized_keys', []],
    ])
  );
  expect(warn).not.toHaveBeenCalled();
});

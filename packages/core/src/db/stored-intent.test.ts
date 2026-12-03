// @archon-test-isolated
import { beforeEach, expect, mock, test } from 'bun:test';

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
};

test('drops unknown keys with one log line and keeps every declared field strict', () => {
  expect(
    parseStoredResourceStartIntent({ ...intent, futureField: 'history', another: 1 })
  ).toMatchObject({ bindingId: 'binding', hostId: 'host' });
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
  parseStoredResourceStartIntent({ ...intent, futureField: 1 });
  parseStoredResourceStartIntent({ ...intent, futureField: 2 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    { keys: ['futureField'] },
    'db.resource_start_intent_unknown_keys_stripped'
  );
});

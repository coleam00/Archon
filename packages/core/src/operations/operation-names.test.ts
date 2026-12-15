/**
 * How an operation is named: every name follows from its resource and action, and a
 * declaration that states one does not compile. Each `@ts-expect-error` fails the type-check
 * when the error it expects goes away.
 */
import { expect, test } from 'bun:test';
import { declareOperations } from './operation-names';
import { operatorOperations } from './operator-operations';

const http = { method: 'post', summary: 'Echo', failure: 'Failed to echo' } as const;

test('the name, route, type names and default command follow from the resource and action', () => {
  const { runCancel, isolationCleanupStale } = declareOperations({
    runCancel: {
      resource: 'run',
      action: 'cancel',
      permission: 'runStarter',
      cli: { command: ['workflow', 'cancel'], input: {} },
      http,
    },
    isolationCleanupStale: {
      resource: 'isolation',
      action: 'cleanupStale',
      permission: 'admin',
      cli: { input: {} },
      http,
    },
  });
  expect(runCancel).toMatchObject({
    name: 'runCancel',
    cli: { command: ['workflow', 'cancel'] },
    http: {
      path: '/api/run/cancel',
      names: { input: 'RunCancelInput', result: 'RunCancelResult' },
    },
  });
  expect(isolationCleanupStale).toMatchObject({
    name: 'isolationCleanupStale',
    cli: { command: ['isolation', 'cleanup-stale'] },
    http: {
      path: '/api/isolation/cleanup-stale',
      names: { input: 'IsolationCleanupStaleInput', result: 'IsolationCleanupStaleResult' },
    },
  });
});

test('a declaration states no derived name, and is keyed by its own', () => {
  const declared = {
    resource: 'test',
    action: 'echo',
    permission: 'anyone',
    cli: { input: {} },
  } as const;
  // The same declaration, stating nothing derived, compiles.
  declareOperations({ testEcho: { ...declared, http } });
  declareOperations({
    // @ts-expect-error the name is derived from the resource and action.
    testEcho: { ...declared, name: 'testEcho', http },
  });
  declareOperations({
    // @ts-expect-error the route is derived from the resource and action.
    testEcho: { ...declared, http: { ...http, path: '/api/test/echo' } },
  });
  declareOperations({
    testEcho: {
      ...declared,
      // @ts-expect-error the OpenAPI type names are derived from the name.
      http: { ...http, names: { input: 'EchoBody', result: 'EchoResponse' } },
    },
  });
  declareOperations({
    // @ts-expect-error the key must be the entry's name, `testEcho`.
    echo: { ...declared, http },
  });
  declareOperations({
    testEcho: {
      ...declared,
      cli: {
        input: {
          // @ts-expect-error an input key is camelCase; its flag is derived from it.
          'inside-home': { kind: 'boolean', description: 'Allow a directory inside the home' },
        },
      },
      http,
    },
  });
});

test('a refusal set is named for the one operation that uses it, or for the resource of one that shares it', () => {
  const users = new Map<string, { name: string; resource: string }[]>();
  for (const entry of Object.values(operatorOperations)) {
    const set = entry.refusals.set.name;
    users.set(set, [...(users.get(set) ?? []), entry]);
  }
  for (const [set, entries] of users) {
    const pascal = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
    const allowed =
      entries.length === 1
        ? [`${pascal(entries[0].name)}Refusal`]
        : entries.map(entry => `${pascal(entry.resource)}Refusal`);
    expect(allowed).toContain(set);
  }
});

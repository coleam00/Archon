/**
 * How an operation is named: every name follows from its resource and action, and a
 * declaration that states one does not compile. Each `@ts-expect-error` fails the type-check
 * when the error it expects goes away.
 */
import { expect, test } from 'bun:test';
import { parseArgs } from 'node:util';
import { getItemCommand } from '@archon/workflows/item-get-command';
import type { CliInputFlag } from './operation';
import { declareOperations, joinDeclarations, kebab } from './operation-names';
import { operatorDeclarations } from './operator-declarations';
import { operatorOperations } from './operator-operations';

const http = { method: 'post', summary: 'Echo', failure: 'Failed to echo' } as const;

test('the name, route, type names and default command follow from the resource and action', () => {
  const { runCancel, isolationCleanupStale } = declareOperations({
    runCancel: {
      resource: 'run',
      action: 'cancel',
      permission: 'runStarter',
      readOnly: false,
      deletes: null,
      cli: { command: ['workflow', 'cancel'], input: {} },
      http,
    },
    isolationCleanupStale: {
      resource: 'isolation',
      action: 'cleanupStale',
      permission: 'admin',
      readOnly: false,
      deletes: null,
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
    readOnly: false,
    deletes: null,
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

test('a write must say what it deletes, or null, and a read may not', () => {
  const declared = {
    resource: 'test',
    action: 'echo',
    permission: 'anyone',
    cli: { input: {} },
    http,
  } as const;
  declareOperations({ testEcho: { ...declared, readOnly: true } });
  declareOperations({ testEcho: { ...declared, readOnly: false, deletes: 'The echo.' } });
  // @ts-expect-error a write that does not say what it deletes.
  declareOperations({ testEcho: { ...declared, readOnly: false } });
  // @ts-expect-error a read deletes nothing, so it does not say so.
  declareOperations({ testEcho: { ...declared, readOnly: true, deletes: 'The echo.' } });
});

test('families join into one table in argument order, and no two declare the same name', () => {
  const declared = {
    permission: 'anyone',
    readOnly: false,
    deletes: null,
    cli: { input: {} },
    http,
  } as const;
  const echo = declareOperations({ testEcho: { ...declared, resource: 'test', action: 'echo' } });
  const run = declareOperations({
    runEcho: { ...declared, resource: 'run', action: 'echo' },
    runPing: { ...declared, resource: 'run', action: 'ping' },
  });
  expect(Object.keys(joinDeclarations(run, echo))).toEqual(['runEcho', 'runPing', 'testEcho']);
  // @ts-expect-error `testEcho` is declared by an earlier family.
  joinDeclarations(echo, run, echo);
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

test('every operation served by GET is a read', () => {
  // `readOnly` is declared, not derived from the method: a read may need POST for its body
  // (`attentionFeed`), but nothing served by GET may change the install.
  const writesByGet = Object.values(operatorOperations)
    .filter(operation => operation.http.method === 'get' && !operation.readOnly)
    .map(operation => operation.name);
  expect(writesByGet).toEqual([]);
});

// The type-check ties the helper's operation and command words to the declaration; this ties its
// flags.
test('the command that advice gives for reading an item takes only flags itemGet declares', () => {
  const { command, input } = operatorDeclarations.itemGet.cli;
  const declared = Object.fromEntries(
    Object.entries<CliInputFlag>(input).map(([key, { flag }]) => [
      flag ?? kebab(key),
      { type: 'string' as const },
    ])
  );
  for (const advised of [
    getItemCommand({ item: { projectKey: 'acme', key: 'issue-1' }, project: null }),
    getItemCommand({ run: 'run-1' }),
  ]) {
    const [, ...args] = advised.split(' ');
    // Strict: a flag that is not declared throws.
    const { positionals } = parseArgs({ args, options: declared, allowPositionals: true });
    expect(positionals).toEqual([...command]);
  }
});

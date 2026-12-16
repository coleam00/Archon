import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  checkPaths,
  checkTracker,
  findSurfaceSites,
  findWebCalls,
  repositoryLayout,
  type CommandResult,
  type SurfaceLayout,
} from './check-operator-surface';
import type { OperatorSurfacePath } from './operator-surface-paths';

const track = trackTempRoots();

const TABLE = 'packages/core/src/operations/operator-operations.ts';
const WRITERS = 'packages/server/src/services/route-writers.ts';
const ADAPTER = 'packages/core/src/workflows/store-adapter.ts';

/** A tree with a two-module table, SQL composition behind a barrel, and one writer. */
function fixture(surfaces: Record<string, string>): { root: string; layout: SurfaceLayout } {
  const root = track(mkdtempSync(join(tmpdir(), 'operator-surface-')));
  const write = (path: string, content: string): void => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: { target: 'ESNext', module: 'Preserve', moduleResolution: 'Bundler' },
    })
  );
  write(
    'packages/core/src/operations/hold-operations.ts',
    'export const holdOperationEntries = { holdSet: 1, holdList: 2 }; export type Hold = number;'
  );
  write(
    'packages/core/src/operations/run-operations.ts',
    'export const runOperationEntries = { runCancel: 1 };'
  );
  write('packages/core/src/operations/operation.ts', 'export type AnyOperation = unknown;');
  write(
    TABLE,
    [
      "import { holdOperationEntries } from './hold-operations';",
      "import { runOperationEntries } from './run-operations';",
      "import type { AnyOperation } from './operation';",
      'export const operatorOperations = { ...holdOperationEntries, ...runOperationEntries };',
    ].join('\n')
  );
  write(ADAPTER, 'export const createWorkflowStore = () => ({});');
  write(
    'packages/core/src/index.ts',
    "export { createWorkflowStore } from './workflows/store-adapter';"
  );
  write(
    'packages/core/src/db/codebases.ts',
    'export const renameCodebase = (id: string) => id; export const getCodebase = (id: string) => id;'
  );
  write(
    WRITERS,
    [
      "import * as codebaseDb from '../../../core/src/db/codebases';",
      'export const routeWriters = {',
      '  renameProject: (id: Parameters<typeof codebaseDb.getCodebase>[0]) => codebaseDb.renameCodebase(id),',
      '};',
    ].join('\n')
  );
  for (const [path, content] of Object.entries(surfaces)) write(path, content);
  return {
    root,
    layout: {
      table: TABLE,
      writers: WRITERS,
      surfaces: Object.keys(surfaces),
      isRouteModule: file => file.startsWith('packages/server/src/routes/'),
      fullStore: new Set([ADAPTER]),
    },
  };
}

const HOLDS = '../../../core/src/operations/hold-operations';
const DB = '../../../core/src/db/codebases';

describe('surface sites', () => {
  test('a runtime import of a module the table takes entries from is a site; a type-only one is not', () => {
    const cases: Record<string, string> = {
      'packages/cli/src/commands/named.ts': `import { holdOperationEntries } from '${HOLDS}'; export const x = holdOperationEntries;`,
      'packages/cli/src/commands/namespace.ts': `import * as holds from '${HOLDS}'; export const x = holds;`,
      'packages/cli/src/commands/dynamic.ts': `export const x = () => import('${HOLDS}');`,
      'packages/cli/src/commands/type-only.ts': `import type { holdOperationEntries } from '${HOLDS}'; export type X = typeof holdOperationEntries;`,
      'packages/cli/src/commands/inline-type.ts': `import { type Hold } from '${HOLDS}'; export type X = Hold;`,
      'packages/cli/src/commands/table.ts': `import { operatorOperations } from '../../../core/src/operations/operator-operations'; export const x = operatorOperations;`,
    };
    const { root, layout } = fixture(cases);
    const { sites, operations } = findSurfaceSites(root, layout);
    expect(operations).toEqual(
      new Map([
        ['packages/core/src/operations/hold-operations.ts', ['holdSet', 'holdList']],
        ['packages/core/src/operations/run-operations.ts', ['runCancel']],
      ])
    );
    expect(sites.map(site => [site.file, site.rule]).sort()).toEqual([
      ['packages/cli/src/commands/dynamic.ts', 'handler'],
      ['packages/cli/src/commands/named.ts', 'handler'],
      ['packages/cli/src/commands/namespace.ts', 'handler'],
    ]);
  });

  test('a route may not reach a full-store builder, even through a barrel, nor a wrapped write', () => {
    const { root, layout } = fixture({
      'packages/server/src/routes/barrel.ts':
        "import { createWorkflowStore } from '../../../core/src/index'; export const x = createWorkflowStore;",
      'packages/server/src/routes/named-write.ts': `import { renameCodebase } from '${DB}'; export const x = renameCodebase;`,
      'packages/server/src/routes/namespace-write.ts': `import * as db from '${DB}'; export const x = () => db.renameCodebase('a');`,
      'packages/server/src/routes/dynamic-write.ts': `export async function x() { const { renameCodebase } = await import('${DB}'); return renameCodebase; }`,
      'packages/server/src/routes/read.ts': `import * as db from '${DB}'; export const x = () => db.getCodebase('a');`,
      'packages/server/src/services/composition.ts': `import { createWorkflowStore } from '../../../core/src/workflows/store-adapter'; import { renameCodebase } from '${DB}'; export const x = [createWorkflowStore, renameCodebase];`,
    });
    const { sites, writers } = findSurfaceSites(root, layout);
    expect(writers).toEqual(['renameProject']);
    expect(sites.map(site => [site.file, site.rule, site.writers ?? []]).sort()).toEqual([
      ['packages/server/src/routes/barrel.ts', 'store', []],
      ['packages/server/src/routes/dynamic-write.ts', 'writer', ['renameProject']],
      ['packages/server/src/routes/named-write.ts', 'writer', ['renameProject']],
      ['packages/server/src/routes/namespace-write.ts', 'writer', ['renameProject']],
    ]);
  });
});

// The directories the check scans are named in the script: a move or a rename must fail here
// rather than drop a surface out of the check without anything going red.
test("the repository's layout covers the chat tools, the chat host, CLI commands, routes and Web hosting", () => {
  const { layout, web } = repositoryLayout(join(import.meta.dir, '..'));
  expect(layout.surfaces).toEqual(
    expect.arrayContaining([
      'packages/core/src/orchestrator/chat-tools.ts',
      'packages/server/src/chat-host/inbound.ts',
      'packages/cli/src/commands/operator-operations.ts',
      'packages/server/src/routes/api.items.ts',
      'packages/server/src/adapters/web/persistence.ts',
    ])
  );
  expect(layout.isRouteModule('packages/server/src/routes/api.items.ts')).toBe(true);
  expect(layout.isRouteModule('packages/server/src/adapters/web/persistence.ts')).toBe(true);
  expect(layout.isRouteModule('packages/server/src/services/route-stores.ts')).toBe(false);
  expect(layout.fullStore.has('packages/server/src/services/operator-deps.ts')).toBe(true);
  expect(layout.fullStore.has('packages/core/src/workflows/store-adapter.ts')).toBe(true);
  expect(web).toContain('packages/web/src/experiments/console/skills/projects.ts');
});

describe('the closed list', () => {
  const base = {
    sites: [],
    operations: new Map<string, string[]>(),
    writers: [],
    webCalls: [],
    tableRoutes: new Set(['post /api/hold/set']),
  };
  const writer: OperatorSurfacePath = {
    kind: 'writer',
    name: 'renameProject',
    reason: { leftover: 7807 },
  };

  test('an entry whose path is gone fails, and so does a path with no entry', () => {
    expect(checkPaths({ ...base, paths: [writer] })).toEqual([
      'operator-surface-paths.ts lists writer renameProject, which no longer exists; remove the entry.',
    ]);
    expect(checkPaths({ ...base, writers: ['renameProject'], paths: [] })[0]).toContain(
      'routeWriters.renameProject has no entry'
    );
    expect(checkPaths({ ...base, writers: ['renameProject'], paths: [writer] })).toEqual([]);
  });

  test('an import site passes only with its entry, and the message names the operations', () => {
    const site = {
      file: 'packages/cli/src/a.ts',
      at: 'packages/cli/src/a.ts:1:1',
      module: 'packages/core/src/operations/hold-operations.ts',
      rule: 'handler' as const,
    };
    const operations = new Map([[site.module, ['holdSet', 'holdList']]]);
    expect(checkPaths({ ...base, operations, sites: [site], paths: [] })).toEqual([
      'packages/cli/src/a.ts:1:1 imports packages/core/src/operations/hold-operations.ts, which holds operator operations (holdSet, holdList); go through operatorOperations.',
    ]);
    const entry: OperatorSurfacePath = {
      kind: 'import',
      file: site.file,
      module: site.module,
      reason: { outOfScope: 'internal-engine' },
    };
    expect(checkPaths({ ...base, operations, sites: [site], paths: [entry] })).toEqual([]);
  });

  test('a Web call outside the table needs an entry, and one it cannot read fails', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'operator-surface-web-')));
    writeFileSync(
      join(root, 'skills.ts'),
      [
        "requestJson('/api/hold/set', 'post');",
        "requestJson('/api/codebases', 'get');",
        "requestJson('/api/codebases', 'post');",
        "buildApiUrl(route, 'post');",
      ].join('\n')
    );
    const webCalls = findWebCalls(root, ['skills.ts']);
    const problems = checkPaths({ ...base, webCalls, paths: [] });
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).toContain('calls POST /api/codebases, which the operator table');
    expect(problems.join('\n')).toContain(
      'skills.ts:4:1 calls the API with a route or method that is not a literal'
    );
    const listed: OperatorSurfacePath = {
      kind: 'web',
      method: 'post',
      path: '/api/codebases',
      reason: { leftover: 7807 },
    };
    expect(checkPaths({ ...base, webCalls: webCalls.slice(0, 3), paths: [listed] })).toEqual([]);
  });
});

describe('the tracker step', () => {
  const paths: OperatorSurfacePath[] = [
    { kind: 'writer', name: 'a', reason: { leftover: 1 } },
    { kind: 'writer', name: 'b', reason: { leftover: 1 } },
    { kind: 'writer', name: 'c', reason: { outOfScope: 'reads' } },
  ];
  const answering =
    (result: Partial<CommandResult>) =>
    (args: readonly string[]): CommandResult => {
      expect(args).toEqual(['issue', 'view', '1', '--repo', 'coleam00/Archon', '--json', 'state']);
      return { status: 0, stdout: '', stderr: '', ...result };
    };

  test('an open leftover passes; a closed one fails', () => {
    expect(checkTracker(paths, answering({ stdout: '{"state":"OPEN"}' }))).toEqual([]);
    expect(checkTracker(paths, answering({ stdout: '{"state":"CLOSED"}' }))).toEqual([
      'Issue #1 is closed, but its 2 leftover entries are still on operator-surface-paths.ts and the sites still exist: finish removing them, or name the open item that will.',
    ]);
  });

  test('a tracker it cannot read fails instead of passing', () => {
    for (const result of [
      { status: 1, stderr: 'HTTP 401: Bad credentials' },
      { status: null, error: new Error('spawnSync gh ENOENT') },
      { stdout: 'not json' },
    ]) {
      const [problem] = checkTracker(paths, answering(result));
      expect(problem).toStartWith('Could not read whether issue #1 (2 leftover entries) is open');
    }
  });
});

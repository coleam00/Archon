import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  checkPaths,
  findSurfaceSites,
  findWebCalls,
  type ReaderSurface,
  repositoryLayout,
  type SurfaceLayout,
} from './check-operator-surface';
import type { OperatorSurfacePath } from './operator-surface-paths';

const track = trackTempRoots();

const TABLE = 'packages/core/src/operations/operator-operations.ts';
const WRITERS = 'packages/server/src/services/route-writers.ts';
const CLI_WRITERS = 'packages/cli/src/utils/cli-writers.ts';
const CLI_HOST = 'packages/cli/src/utils/workflow-host.ts';
const ADAPTER = 'packages/core/src/workflows/store-adapter.ts';
const RUNS = 'packages/core/src/operations/run-operations.ts';
/** What `runCancel` runs through its deps. */
const CANCEL = 'packages/core/src/operations/run-cancel.ts';

/** Three reader surfaces: the server's routes and Web hosting, CLI modules with one engine-host module, and chat. */
const SERVER: ReaderSurface = {
  surface: 'server',
  readers: ['packages/server/src/routes/', 'packages/server/src/adapters/web'],
  engineHost: [],
  writers: [{ file: WRITERS, export: 'routeWriters' }],
  fullStore: new Set([ADAPTER]),
  instead: 'take the readers from route-stores.ts',
};
const CLI: ReaderSurface = {
  surface: 'cli',
  readers: ['packages/cli/src/'],
  engineHost: ['packages/cli/src/commands/engine.ts'],
  writers: [{ file: CLI_WRITERS, export: 'cliHostWriters' }],
  fullStore: new Set([ADAPTER, CLI_HOST]),
  instead: 'take the command host',
};
const CHAT: ReaderSurface = {
  surface: 'chat',
  readers: ['packages/core/src/orchestrator/'],
  engineHost: [],
  writers: [],
  fullStore: new Set([ADAPTER]),
  instead: 'read through the db readers',
};

/**
 * A tree with a two-module table, one of whose operations runs a function through its deps, SQL composition behind a barrel, a route writer over a db
 * write, and CLI writers returned by a function of the host.
 */
function fixture(given: Record<string, string>): { root: string; layout: SurfaceLayout } {
  const surfaces = { 'packages/cli/src/commands/engine.ts': 'export const engine = 1;', ...given };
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
    RUNS,
    [
      "import { cancelReason, cancelRun, type Cancelled, type CancelError } from './run-cancel';",
      'export interface RunDeps { cancel: typeof cancelRun; done: Cancelled; error: CancelError }',
      'export const runOperationEntries = { runCancel: cancelReason };',
    ].join('\n')
  );
  write(
    CANCEL,
    [
      'export const cancelReason = 1;',
      'export type Cancelled = number;',
      'export class CancelError extends Error {}',
      'export async function cancelRun(id: string) { return id; }',
    ].join('\n')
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
    "export { createWorkflowStore } from './workflows/store-adapter'; export * as notesDb from './db/notes';"
  );
  // Writes and reads no writer wraps and no list names.
  write(
    'packages/core/src/db/notes.ts',
    [
      'type Query = (sql: string) => unknown;',
      'declare function getDatabase(): { query: Query; withTransaction(run: (query: Query) => unknown, options?: { readOnly: boolean }): unknown };',
      'const TABLE = "notes";',
      "export const addNote = () => getDatabase().query('INSERT INTO notes (id) VALUES (1)');",
      'export const removeNote = () => getDatabase().query(`DELETE FROM ${TABLE}`);',
      'function saveNote(query: Query) { return query(`UPDATE ${TABLE} SET seen = 1`); }',
      'export const markNote = () => getDatabase().withTransaction(saveNote);',
      '/** Waits for a concurrent UPDATE of the row. */',
      "export const lockNote = (query: Query) => query('SELECT id FROM notes FOR UPDATE');",
      'function notes(query: Query, options?: { readOnly: true }) { return options ? query("SELECT id FROM notes") : saveNote(query); }',
      'function snapshot(read: (query: Query) => unknown) { return getDatabase().withTransaction(query => read(query), { readOnly: true }); }',
      'export const listNotes = () => snapshot(query => notes(query, { readOnly: true }));',
    ].join('\n')
  );
  write(
    'packages/core/src/db/codebases.ts',
    'export const renameCodebase = (id: string) => id; export const removeCodebase = (id: string) => id; export const getCodebase = (id: string) => id;'
  );
  write(
    WRITERS,
    [
      "import * as codebaseDb from '../../../core/src/db/codebases';",
      'export const routeWriters = {',
      '  renameProject: (id: Parameters<typeof codebaseDb.getCodebase>[0]) => codebaseDb.renameCodebase(id),',
      '  removeProject: (id: string) => codebaseDb.removeCodebase(id),',
      '};',
    ].join('\n')
  );
  write(CLI_HOST, 'export const createCliWorkflowHost = () => ({ store: {} });');
  write(
    CLI_WRITERS,
    [
      "import * as codebaseDb from '../../../core/src/db/codebases';",
      'export function cliHostWriters(host: { put(id: string): string }) {',
      '  return {',
      '    putDocument: (id: string) => host.put(id),',
      '    renameProject: (id: string) => codebaseDb.renameCodebase(id),',
      '  };',
      '}',
    ].join('\n')
  );
  for (const [path, content] of Object.entries(surfaces)) write(path, content);
  return {
    root,
    layout: { table: TABLE, surfaces: Object.keys(surfaces), readerSurfaces: [SERVER, CLI, CHAT] },
  };
}

const HOLDS = '../../../core/src/operations/hold-operations';
const DB = '../../../core/src/db/codebases';
const NOTES = '../../../core/src/db/notes';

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
        [RUNS, ['runCancel']],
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
    const { sites } = findSurfaceSites(root, layout);
    expect(sites.map(site => [site.file, site.rule, site.writers ?? []]).sort()).toEqual([
      ['packages/server/src/routes/barrel.ts', 'store', []],
      ['packages/server/src/routes/dynamic-write.ts', 'writer', ['routeWriters.renameProject']],
      ['packages/server/src/routes/named-write.ts', 'writer', ['routeWriters.renameProject']],
      ['packages/server/src/routes/namespace-write.ts', 'writer', ['routeWriters.renameProject']],
    ]);
  });

  test('a reader module may not reach a function an operation runs through its deps; other modules may', () => {
    const cancel = '../../../core/src/operations/run-cancel';
    const reach = `import { cancelRun } from '${cancel}'; export const x = cancelRun;`;
    const { root, layout } = fixture({
      'packages/server/src/routes/cancel.ts': reach,
      'packages/server/src/routes/helpers.ts': `import { cancelReason, CancelError } from '${cancel}'; export const x = [cancelReason, CancelError];`,
      'packages/server/src/services/deps.ts': reach,
      'packages/cli/src/commands/engine.ts': reach,
    });
    const { sites, operations } = findSurfaceSites(root, layout);
    expect(
      checkPaths({
        sites,
        operations,
        writers: [],
        webCalls: [],
        tableRoutes: new Set(),
        paths: [],
      })
    ).toEqual([
      `packages/server/src/routes/cancel.ts:1:10 reaches cancelRun in ${CANCEL}, which ${RUNS} runs through its deps; go through operatorOperations.`,
    ]);
  });

  test('a database write no writer wraps fails on every surface; a read does not', () => {
    const reach = (from: string) =>
      `import { addNote, removeNote, markNote, lockNote, listNotes } from '${from}'; export const x = [addNote, removeNote, markNote, lockNote, listNotes];`;
    const files = {
      'packages/cli/src/commands/notes.ts': reach(NOTES),
      'packages/core/src/orchestrator/notes.ts': reach('../db/notes'),
      'packages/server/src/adapters/web.ts': reach('../../../core/src/db/notes'),
      'packages/server/src/routes/notes.ts': reach(NOTES),
    };
    const { root, layout } = fixture(files);
    const { sites } = findSurfaceSites(root, layout);
    expect(sites.map(site => [site.file, site.rule, site.names]).sort()).toEqual(
      Object.keys(files).map(file => [file, 'write', ['addNote', 'removeNote', 'markNote']])
    );
  });

  test('a write is found however a module is loaded', () => {
    const core = '../../../core/src/index';
    const bodies = {
      variable: `const db = await import('${NOTES}'); return db.removeNote();`,
      inline: `return (await import('${NOTES}')).removeNote();`,
      all: `const [{ removeNote }] = await Promise.all([import('${NOTES}')]); return removeNote();`,
      namespace: 'const { removeNote } = ns; return removeNote();',
      barrel: 'return notesDb.removeNote();',
      'barrel-dynamic': `const { notesDb: db } = await import('${core}'); return db.removeNote();`,
    };
    const files = Object.fromEntries(
      Object.entries(bodies).map(([name, body]) => [
        `packages/cli/src/commands/${name}.ts`,
        `import * as ns from '${NOTES}'; import { notesDb } from '${core}'; export async function x() { ${body} }`,
      ])
    );
    const { root, layout } = fixture(files);
    const { sites } = findSurfaceSites(root, layout);
    expect(sites.map(site => [site.file, site.names]).sort()).toEqual(
      Object.keys(files)
        .sort()
        .map(file => [file, ['removeNote']])
    );
  });

  test('every write a module reaches in one module is named, with its writer', () => {
    const { root, layout } = fixture({
      'packages/server/src/routes/writes.ts': `import * as db from '${DB}'; export const x = [db.renameCodebase, db.removeCodebase];`,
    });
    const { sites } = findSurfaceSites(root, layout);
    expect(sites.map(site => [site.names, site.writers])).toEqual([
      [
        ['renameCodebase', 'removeCodebase'],
        ['routeWriters.renameProject', 'routeWriters.removeProject'],
      ],
    ]);
  });

  test('writer keys are read per surface, from an object or the object a function returns', () => {
    const { root, layout } = fixture({});
    const { writers } = findSurfaceSites(root, layout);
    expect(writers.map(writer => [writer.surface.surface, writer.name])).toEqual([
      ['server', 'renameProject'],
      ['server', 'removeProject'],
      ['cli', 'putDocument'],
      ['cli', 'renameProject'],
    ]);
  });

  test("a CLI module may not build the full host or reach a writer's write; an engine-host module may", () => {
    const { root, layout } = fixture({
      'packages/cli/src/commands/metrics.ts':
        "import { createCliWorkflowHost } from '../utils/workflow-host'; export const x = createCliWorkflowHost;",
      'packages/cli/src/commands/rename.ts': `import { renameCodebase } from '../../../core/src/db/codebases'; export const x = renameCodebase;`,
      'packages/cli/src/commands/engine.ts': `import { createCliWorkflowHost } from '../utils/workflow-host'; import { renameCodebase } from '../../../core/src/db/codebases'; export const x = [createCliWorkflowHost, renameCodebase];`,
    });
    const { sites } = findSurfaceSites(root, layout);
    expect(sites.map(site => [site.file, site.rule, site.writers ?? []]).sort()).toEqual([
      ['packages/cli/src/commands/metrics.ts', 'store', []],
      ['packages/cli/src/commands/rename.ts', 'writer', ['cliHostWriters.renameProject']],
    ]);
    // An engine-host module that is gone fails, so the list cannot keep a stale exemption.
    const gone = { ...CLI, engineHost: ['packages/cli/src/commands/gone.ts'] };
    expect(() => findSurfaceSites(root, { ...layout, readerSurfaces: [SERVER, gone] })).toThrow(
      'lists engine host packages/cli/src/commands/gone.ts, which no longer exists'
    );
  });
});

// The directories the check scans are named in the script: a move or a rename must fail here
// rather than drop a surface out of the check without anything going red.
test("the repository's layout covers the chat tools, the chat host, chat commands, CLI commands, routes and Web hosting", () => {
  const { layout, web } = repositoryLayout(join(import.meta.dir, '..'));
  expect(layout.surfaces).toEqual(
    expect.arrayContaining([
      'packages/core/src/orchestrator/operation-tools.ts',
      'packages/core/src/handlers/commands/reset.ts',
      'packages/core/src/handlers/command-handler.ts',
      'packages/server/src/chat-host/inbound.ts',
      'packages/cli/src/commands/operator-operations.ts',
      'packages/server/src/routes/api.items.ts',
      'packages/server/src/adapters/web/persistence.ts',
    ])
  );
  const surfaceOf = (name: string) => layout.readerSurfaces.find(item => item.surface === name);
  expect(surfaceOf('server')?.readers).toEqual([
    'packages/server/src/routes/',
    'packages/server/src/adapters/web',
  ]);
  expect(surfaceOf('server')?.fullStore.has('packages/server/src/services/operator-deps.ts')).toBe(
    true
  );
  expect(surfaceOf('cli')?.fullStore.has('packages/cli/src/utils/workflow-host.ts')).toBe(true);
  expect(surfaceOf('chat')?.readers).toEqual([
    'packages/core/src/orchestrator/',
    'packages/core/src/handlers/commands/',
    'packages/core/src/handlers/command-handler.ts',
  ]);
  // Registration code beside the chat commands is no surface.
  expect(layout.surfaces).not.toContain('packages/core/src/handlers/clone.ts');
  for (const surface of layout.readerSurfaces)
    expect(surface.fullStore.has('packages/core/src/workflows/store-adapter.ts')).toBe(true);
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
    surface: 'server',
    name: 'renameProject',
    reason: 'install-config',
  };
  const found = [{ surface: SERVER, writers: SERVER.writers[0]!, name: 'renameProject' }];

  test('an entry whose path is gone fails, and so does a path with no entry', () => {
    expect(checkPaths({ ...base, paths: [writer] })).toEqual([
      'operator-surface-paths.ts lists writer server renameProject, which no longer exists; remove the entry.',
    ]);
    expect(checkPaths({ ...base, writers: found, paths: [] })).toEqual([
      `${WRITERS}: routeWriters.renameProject has no entry on operator-surface-paths.ts; make it an operation on the operator table, or add it, with its reason, to operator-surface-paths.ts.`,
    ]);
    expect(checkPaths({ ...base, writers: found, paths: [writer] })).toEqual([]);
    // A writer of the same name on another surface is another path.
    expect(
      checkPaths({ ...base, writers: found, paths: [{ ...writer, surface: 'cli' }] })
    ).toHaveLength(2);
  });

  test('an import site passes only with its entry, and the message names the operations', () => {
    const site = {
      file: 'packages/cli/src/a.ts',
      at: 'packages/cli/src/a.ts:1:1',
      module: 'packages/core/src/operations/hold-operations.ts',
      names: ['holdOperationEntries'],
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
      reason: 'internal-engine',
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
      reason: 'install-config',
    };
    expect(checkPaths({ ...base, webCalls: webCalls.slice(0, 3), paths: [listed] })).toEqual([]);
  });

  test('a reason is a lane rule; a temporary leftover does not compile', () => {
    // The scripts type-check is the assertion: it fails on an unused directive the day a
    // leftover-shaped reason compiles again.
    const leftover: OperatorSurfacePath = {
      ...writer,
      // @ts-expect-error a path off the table is out of scope under a named rule; there are no leftovers
      reason: { leftover: 1 },
    };
    void leftover;
  });
});

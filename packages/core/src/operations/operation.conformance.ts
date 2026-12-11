/**
 * One conformance suite for every surface of the operator operations. Each surface (core
 * called directly, the CLI, HTTP) carries the same fixtures through its own transport and
 * must return the same result, or the same refusal, for the same input. Each operation
 * family registers its fixtures in `FIXTURES`.
 *
 * The suite writes its fixtures to the SQL store of `ARCHON_HOME`, which it points at a
 * scratch home before anything opens the database; a test file that runs it must be
 * `// @archon-test-isolated`, so the process has no other database open.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IWorkflowStore } from '@archon/workflows/store';
import { attentionConformance } from './attention-operations.conformance';
import { homeBackupConformance } from './home-backup.conformance';
import {
  depsOf,
  invokeOperation,
  type OperationTable,
  type Refusal,
  type TableDeps,
} from './operation';
import type { OperatorDeps, OperatorOperationName } from './operator-operations';
import { runOperationsConformance } from './run-operations.conformance';

/** What a surface answered: the operation's result, or its refusal. */
export type SurfaceOutcome = { ok: true; result: unknown } | { ok: false; refusal: Refusal };

/** A surface under test: it carries `input` to operation `name` through its own transport. */
export interface OperationSurface<Name extends string> {
  call(name: Name, input: Record<string, unknown>): Promise<SurfaceOutcome>;
}

/** The install a surface acts on: the deps of the operations, and the store behind them. */
export interface ConformanceInstall {
  deps: OperatorDeps;
  store: IWorkflowStore;
}

/**
 * The open install a fixture suite acts on, readable once the suite's tests run: its home,
 * the store and deps behind the operations, a registered codebase, and the surface's `call`,
 * whose outcome comes back through JSON as the wire would carry it.
 */
export interface ConformanceHost extends ConformanceInstall {
  home: string;
  codebaseId: string;
  call: OperationSurface<OperatorOperationName>['call'];
}

/** Every operation family's fixtures. */
const FIXTURES: readonly ((host: ConformanceHost) => void)[] = [
  attentionConformance,
  runOperationsConformance,
  homeBackupConformance,
];

/** The operations of `table` called directly: the surface every other one translates. */
export function coreSurface<T extends OperationTable>(
  table: T,
  deps: TableDeps<T>
): OperationSurface<keyof T & string> {
  return {
    call: (name, input) =>
      invokeOperation(
        table[name],
        depsOf(table, deps, name),
        input,
        { kind: 'operator' },
        'conformance'
      ),
  };
}

/**
 * Run every fixture suite against the surface `connect` builds over one scratch install.
 * `surface` names it in the test titles. `ownFixtures` are cases only this surface's transport
 * can carry, such as a caller named on an HTTP request; they run over the same install.
 */
export function runOperatorConformance(
  surface: string,
  connect: (
    install: ConformanceInstall
  ) => OperationSurface<OperatorOperationName> | Promise<OperationSurface<OperatorOperationName>>,
  ownFixtures: readonly ((host: ConformanceHost) => void)[] = []
): void {
  describe(`operator operations through ${surface}`, () => {
    let open: ConformanceHost | undefined;
    const live = (): ConformanceHost => {
      if (open === undefined) throw new Error('The conformance install is not open yet.');
      return open;
    };
    const host: ConformanceHost = {
      get home() {
        return live().home;
      },
      get codebaseId() {
        return live().codebaseId;
      },
      get deps() {
        return live().deps;
      },
      get store() {
        return live().store;
      },
      call: (name, input) => live().call(name, input),
    };

    beforeAll(async () => {
      const home = await mkdtemp(join(tmpdir(), 'archon-operator-conformance-'));
      process.env.ARCHON_HOME = home;
      process.env.DATABASE_URL = '';
      // A backup copies the App key file the env names; the scratch install names none.
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = '';
      // Loaded only now, so the database they open is the scratch home's.
      const { attentionQueueSource } = await import('./attention-queue');
      const { createSqlWorkflowOperations, createWorkflowHostStore } = await import(
        '../workflows/sql-host'
      );
      const { createWorkflowStore } = await import('../workflows/store-adapter');
      const { createCodebase } = await import('../db/codebases');
      const store = createWorkflowStore();
      const records = createWorkflowHostStore();
      const codebaseId = (await createCodebase({ name: 'conformance', default_cwd: home })).id;
      // One second apart, so two backups into one directory never share a name.
      let tick = 0;
      const deps: OperatorDeps = {
        queue: attentionQueueSource(store, records.isolation),
        operations: createSqlWorkflowOperations(store, records),
        runTargets: { store, codebases: records.codebases },
        install: {
          engineVersion: 'conformance',
          storeKind: async () => 'sqlite',
          getUserRole: async () => undefined,
          now: () => new Date(Date.UTC(2026, 0, 1) + 1000 * tick++),
        },
      };
      const connected = await connect({ deps, store });
      open = {
        home,
        codebaseId,
        deps,
        store,
        // Through JSON, so every surface is compared as it would be read on the wire.
        call: async (name, input) =>
          JSON.parse(JSON.stringify(await connected.call(name, input))) as SurfaceOutcome,
      };
    });

    afterAll(async () => {
      const { closeDatabase } = await import('../db/connection');
      await closeDatabase();
      if (open !== undefined) await removeTempTree(open.home);
    });

    for (const fixtures of [...FIXTURES, ...ownFixtures]) fixtures(host);
  });
}

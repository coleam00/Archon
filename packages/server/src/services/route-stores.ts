/**
 * The workflow store and host records as the server's routes and Web hosting hold them: their
 * read methods only (`WorkflowStoreReader`, `WorkflowHostRecordsReader`), and the narrow reads
 * they need of a host. A route that calls a write method on them fails type-check; a write a
 * route still makes is a named writer (`route-writers.ts`), and an operator operation goes
 * through the operator table, whose handlers keep the full store (`operator-deps.ts`).
 *
 * Routes and Web-hosting modules may not import the SQL composition that builds the full store
 * (`scripts/check-operator-surface.ts`), so this module and `operator-deps.ts` are where the
 * server's routes get theirs.
 */
import type { WorkflowOperations } from '@archon/core/operations/workflow-operations';
import type { WorkflowHostRecordsReader } from '@archon/core/workflows/host-store';
import { workflowOfRun } from '@archon/core/workflows/rebuild-reads';
import {
  createSqlWorkflowHost,
  createSqlWorkflowOperations,
  createWorkflowHostStore,
} from '@archon/core/workflows/sql-host';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import type { WorkflowGithubDeps } from '@archon/workflows/run-credential-env';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowStoreReader } from '@archon/workflows/store-reader';

export interface RouteStores {
  store: WorkflowStoreReader;
  records: WorkflowHostRecordsReader;
  /** Whether an actor may act on a run; it reads and refuses, and changes nothing. */
  assertRunActionAllowed: WorkflowOperations['assertRunActionAllowed'];
  watchAttention: IWorkflowEngine['watchAttention'];
  /** What resolving a project's GitHub credential reads. */
  githubDeps: () => WorkflowGithubDeps;
  /** The workflow a run ran, from the source it recorded, or why it cannot be read. */
  workflowOfRun: (run: WorkflowRun) => ReturnType<typeof workflowOfRun>;
}

/** Builds nothing that reads at construction, so registering routes stays free of I/O. */
export function routeStores(): RouteStores {
  const operations = createSqlWorkflowOperations();
  return {
    store: createWorkflowStore(),
    records: createWorkflowHostStore(),
    assertRunActionAllowed: (...args) => operations.assertRunActionAllowed(...args),
    // A host per stream, as the stream route had before.
    watchAttention: (listener, options) =>
      createSqlWorkflowHost().engine.watchAttention(listener, options),
    githubDeps: () => createSqlWorkflowHost().deps,
    workflowOfRun: run => workflowOfRun(createSqlWorkflowHost(), run),
  };
}

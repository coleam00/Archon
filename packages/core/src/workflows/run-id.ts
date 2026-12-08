import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';

/** A run reference resolved within one project, or why it does not name exactly one run. */
export type ProjectRunResolution =
  | { kind: 'found'; run: WorkflowRun }
  | { kind: 'none' | 'ambiguous'; message: string };

/**
 * Resolve a run reference (a short id prefix or a full id) to one run in a project.
 * Every project-scoped lookup resolves here, so a reference names the same run, and a
 * miss reads the same, in chat, `manage_run`, a continuation and the CLI. `message` is
 * the whole answer: callers carry it in their own error or result type and add no words.
 *
 * Lookups that are not project-scoped bypass this on purpose: an unrestricted
 * continuation reads a full id across projects, and the CLI without a project scope
 * passes a full id through to its exact lookup.
 */
export async function resolveProjectRun(
  store: Pick<IWorkflowStore, 'findWorkflowRunsByIdPrefix'>,
  reference: string,
  codebaseId: string
): Promise<ProjectRunResolution> {
  const matches = await findProjectRunsByReference(store, reference, codebaseId);
  if (matches.length > 1) {
    // The store returns at most two rows, so the candidates are not listed.
    return {
      kind: 'ambiguous',
      message: `Run id '${reference}' matches more than one run in this project. Use more characters or the full id.`,
    };
  }
  const [run] = matches;
  // A full id names exactly one run: never let it resolve to a different one.
  if (run && (!isFullRunId(reference) || normalizeRunId(run.id) === normalizeRunId(reference))) {
    return { kind: 'found', run };
  }
  return { kind: 'none', message: `No workflow run '${reference}' in this project.` };
}

async function findProjectRunsByReference(
  store: Pick<IWorkflowStore, 'findWorkflowRunsByIdPrefix'>,
  reference: string,
  codebaseId: string
): Promise<WorkflowRun[]> {
  const matches = await store.findWorkflowRunsByIdPrefix(reference, codebaseId);
  // SQLite generates undashed IDs; PostgreSQL generates dashed UUIDs.
  if (matches.length === 0 && /^[0-9a-f]{32}$/i.test(reference)) {
    const id = reference.toLowerCase();
    const dashedId = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
    return store.findWorkflowRunsByIdPrefix(dashedId, codebaseId);
  }
  return matches;
}

function normalizeRunId(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}

export function isFullRunId(reference: string): boolean {
  return /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i.test(
    reference
  );
}

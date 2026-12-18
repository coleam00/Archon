/**
 * The `container_leaked` attention item: a managed container an ended run left behind
 * because its removal still failed after the engine's retries (`releaseRunContainer`). The
 * host reads the failures from its isolation records, since the workflow package knows no
 * container; this module turns them into items and says what each one needs.
 */
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { containerLeakedRef } from './attention-item-refs';
import type { AttentionQueueItem, ContainerLeakedQueueItem } from './attention-queue';
import type { ContainerTeardownFailure } from './container-context';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from './deps';
import { projectRef } from './project-ref';
import { isLiveRunStatus } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { oneLine } from './one-line';

/** The store reads a leaked container's queue item needs. */
export type ContainerLeakedItemStore = Pick<IWorkflowStore, 'getWorkflowRun' | 'getCodebase'>;

/**
 * The managed containers whose removal failed and that are still recorded active, as queue
 * items, for `AttentionQueueSource.itemsWithoutRun`. The host reads the failures from its
 * isolation records: the workflow package knows no container. One whose run is still live is
 * not listed: that run's owner still holds it, and ends or removes it itself.
 */
export async function containerLeakedItems(
  store: ContainerLeakedItemStore,
  failures: readonly ContainerTeardownFailure[]
): Promise<ContainerLeakedQueueItem[]> {
  const items: ContainerLeakedQueueItem[] = [];
  for (const failure of failures) {
    const run = failure.runId === null ? null : await store.getWorkflowRun(failure.runId);
    if (run !== null && isLiveRunStatus(run.status)) continue;
    const codebase = await store.getCodebase(failure.codebaseId);
    items.push({
      kind: 'container_leaked',
      ref: containerLeakedRef(failure.envId),
      project:
        codebase === null
          ? null
          : projectRef(projectKeyForCodebase(codebase, codebase.default_cwd), codebase),
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: failure.failedAt,
      leakedBy: run === null ? null : { runId: run.id, workflow: run.workflow_name },
      container: { envId: failure.envId, name: failure.containerName },
      error: failure.error,
    });
  }
  return items;
}

/**
 * A managed container an ended run left because its removal failed: whose it is, why, and the
 * operation that retries the removal. One whose record names no run is removed by a cleanup.
 */
export function containerLeakedLines(
  item: Extract<AttentionQueueItem, { kind: 'container_leaked' }>
): string[] {
  const { container, leakedBy } = item;
  const name = container.name ?? `of environment ${container.envId}`;
  return [
    leakedBy === null
      ? `container ${name} was not removed: ${oneLine(item.error)}`
      : `container ${name} of run ${leakedBy.runId} (${leakedBy.workflow}), which has ended, was not removed: ${oneLine(item.error)}`,
    leakedBy === null
      ? 'remove it: archon isolation cleanup --days 0'
      : `retry the removal: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'release-container', leakedBy.runId)}`,
    'this clears once the container is removed',
  ];
}

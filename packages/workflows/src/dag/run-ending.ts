import type { WorkflowDeps } from '../deps';
import { overriding } from '../store-overrides';

/**
 * An end a node of the walk decides for its whole run: a `cancel:` node, or a failure whose
 * outcome is unknown. Other nodes may still be running then and writing the checkout, and the
 * terminal write frees that checkout for the next start, so the node only decides the end.
 * From then on every status read of the walk sees the run ended, which stops its other nodes
 * as an operator's cancel does, and `executeDagWorkflow` records the end once all have settled.
 */
export class RunEnding {
  /** The run's deps for the walk: the run's status reads as ended from the decision on. */
  readonly deps: WorkflowDeps;
  private decided: { status: 'cancelled' | 'failed'; record: () => Promise<void> } | undefined;

  constructor(
    private readonly callerDeps: WorkflowDeps,
    private readonly runId: string
  ) {
    const { store } = callerDeps;
    this.deps = {
      ...callerDeps,
      store: overriding(store, {
        getWorkflowRunStatus: async id => {
          const status = await store.getWorkflowRunStatus(id);
          const live = status === 'running' || status === 'paused';
          return id === runId && live && this.decided ? this.decided.status : status;
        },
      }),
    };
  }

  /** End the run with `record`, its terminal write, once the walk has settled. The first end wins. */
  decide(status: 'cancelled' | 'failed', record: () => Promise<void>): void {
    this.decided ??= { status, record };
  }

  /** Record the decided end; a run something else cancelled or asked to stop keeps that end. */
  async record(): Promise<void> {
    const decided = this.decided;
    this.decided = undefined;
    if (!decided) return;
    if ((await this.callerDeps.store.getWorkflowRunStatus(this.runId)) === 'cancelled') return;
    await decided.record();
  }
}

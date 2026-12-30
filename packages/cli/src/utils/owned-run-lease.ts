import { startRunLiveOwner, type RunLiveOwner } from '@archon/core/services/run-live-owner';
import type { RunOwnerLease } from '@archon/workflows/store';

/** The exact-run lease a resumed run's execution holds, started before resume admission. */
export class OwnedRunLease {
  private liveOwner: RunLiveOwner | undefined;
  private closing: Promise<void> | undefined;
  private prepareTermination:
    | Parameters<RunLiveOwner['registerTerminationPreparation']>[0]
    | undefined;
  private unregisterPreparation: (() => void) | undefined;
  private readonly detachedProcessOwner: boolean;

  constructor(detachedProcessOwner: boolean) {
    this.detachedProcessOwner = detachedProcessOwner;
  }

  async start(runId: string): Promise<void> {
    if (this.liveOwner) return;
    this.liveOwner = await startRunLiveOwner(runId, {
      ...(this.detachedProcessOwner ? { detachedProcessPid: process.pid } : {}),
    });
    if (this.prepareTermination)
      this.unregisterPreparation = this.liveOwner.registerTerminationPreparation(
        this.prepareTermination
      );
  }

  registerTerminationPreparation(
    prepare: Parameters<RunLiveOwner['registerTerminationPreparation']>[0]
  ): () => void {
    if (this.prepareTermination)
      throw new Error('Run lease already has a termination preparation hook');
    this.prepareTermination = prepare;
    this.unregisterPreparation = this.liveOwner?.registerTerminationPreparation(prepare);
    return () => {
      if (this.prepareTermination !== prepare) return;
      this.unregisterPreparation?.();
      this.unregisterPreparation = undefined;
      this.prepareTermination = undefined;
    };
  }

  /** The store's proof that this process holds the run; resume never runs before `start`. */
  ownerLease(): RunOwnerLease {
    if (!this.liveOwner) throw new Error('Run lease has not started');
    return this.liveOwner.lease;
  }

  isStopRequested(): boolean {
    return this.liveOwner?.isStopRequested() ?? false;
  }

  close(): Promise<void> {
    if (!this.liveOwner) return Promise.resolve();
    this.closing ??= this.liveOwner.close();
    return this.closing;
  }
}

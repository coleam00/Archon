/** The most runs whose trigger is held at once; the oldest goes first. */
const MAX_HELD = 1000;

/**
 * Which inbound message last started or continued each run (`ChatInbound.messageId`), held
 * until the run's next `workflow_started` event names it (`triggerMessageId`). A plugin marks that
 * message with the run's progress, so one thread can have several runs from several messages.
 * Host-local: after a restart a run's event names no trigger.
 */
export class RunTriggers {
  private readonly byRun = new Map<string, string>();

  record(runId: string, messageId: string): void {
    if (!this.byRun.has(runId) && this.byRun.size >= MAX_HELD) {
      const oldest = this.byRun.keys().next().value;
      if (oldest !== undefined) this.byRun.delete(oldest);
    }
    this.byRun.set(runId, messageId);
  }

  take(runId: string): string | undefined {
    const messageId = this.byRun.get(runId);
    this.byRun.delete(runId);
    return messageId;
  }
}

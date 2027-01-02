export { resourceStartFixtures } from './resource-start-conformance';
export {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  testRunOwnerLease,
} from './store-conformance/fixtures';
export {
  assertWorkflowClaimRace,
  assertWorkflowEventFeedRace,
} from './store-conformance/races';
import { afterEach, beforeEach, describe } from 'bun:test';
import { describeForeignCheckoutAdmission } from './resource-start-conformance';
import type { IWorkflowStore } from './store';
import { describeAdmissionConformance } from './store-conformance/admission';
import { describeAttentionConformance } from './store-conformance/attention';
import { describeCapacityConformance } from './store-conformance/capacity';
import { describeCheckoutConformance } from './store-conformance/checkout';
import { describeElsewhereAttentionConformance } from './store-conformance/elsewhere-attention';
import { describeStalledAttentionConformance } from './store-conformance/stalled-attention';
import { describeEventFeedConformance } from './store-conformance/event-feed';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID } from './store-conformance/fixtures';
import { describeGatesAndTerminalsConformance } from './store-conformance/gates-and-terminals';
import { describeListingConformance } from './store-conformance/listing';
import { describeNodeSessionConformance } from './store-conformance/node-sessions';
import { describeRunListConformance } from './store-conformance/run-list';
import { describeListingFilterConformance } from './store-conformance/listing-filters';
import { describeWaitStartConformance } from './store-conformance/wait-starts';
import { describeMetricRecordsConformance } from './store-conformance/metrics';
import { describeOpenRestartConformance } from './store-conformance/open-restarts';
import { describeStartNotPreparedConformance } from './store-conformance/start-not-prepared';
import { describeStartRecordConformance } from './store-conformance/start-records';
import { describeStartWithdrawalConformance } from './store-conformance/start-withdrawal';
import { describePausesAndWaitsConformance } from './store-conformance/pauses-and-waits';
import { describeResumeReductionConformance } from './store-conformance/resume-reduction';
import { describeRunHoldConformance } from './store-conformance/run-holds';
import { describeRunsAndClaimsConformance } from './store-conformance/runs-and-claims';
import { describeSourceReleaseConformance } from './store-conformance/source-release';
import { describeOperatorPauseConformance } from './store-conformance/operator-pause';
import { describeEventSignalConformance } from './store-conformance/event-signals';
import { describeStartReceiptConformance } from './store-conformance/start-receipts';
import { describeEvaluatedBindingConformance } from './store-conformance/evaluated-bindings';
import { describeUnknownOutcomeConformance } from './store-conformance/unknown-outcome';

export interface WorkflowStoreHarness {
  store: IWorkflowStore;
  /** Set the install config's `concurrency.resources.<resource>` for later admissions. */
  setResourceCapacity(resource: string, capacity: number): Promise<void>;
  seedPersistedWait(runId: string, wait: Record<string, unknown>): Promise<void>;
  /** Make the stored binding's intent unreadable to this binary; its receipt and sibling bindings still read. */
  damageStartBinding(receiptId: string, bindingId: string): Promise<void>;
  /** Drop the id the start was recorded with, as an older binary's record has none. */
  forgetStartId(receiptId: string, bindingId: string): Promise<void>;
  backdate(
    runId: string,
    dates: {
      started_at?: Date;
      active_phase_started_at?: Date | null;
      last_activity_at?: Date | null;
      completed_at?: Date | null;
    }
  ): Promise<void>;
  /** A snapshot: tests compare it with a later call to prove no report was emitted. */
  terminalReports(): string[];
  close(): Promise<void>;
}

export function describeWorkflowStoreConformance(
  label: string,
  makeHarness: () => Promise<WorkflowStoreHarness>
): void {
  describeForeignCheckoutAdmission(
    label,
    makeHarness,
    CONFORMANCE_CODEBASE_ID,
    CONFORMANCE_CONVERSATION_ID
  );
  describe(`workflow store conformance: ${label}`, () => {
    let harness: WorkflowStoreHarness;
    beforeEach(async () => {
      harness = await makeHarness();
    });
    afterEach(async () => {
      await harness?.close();
    });
    const current = (): WorkflowStoreHarness => harness;

    describeRunsAndClaimsConformance(current);
    describeAdmissionConformance(current);
    describeCapacityConformance(current);
    describeRunHoldConformance(current);
    describeCheckoutConformance(current);
    describeStartReceiptConformance(current);
    describeEvaluatedBindingConformance(() => harness.store);
    describeOpenRestartConformance(current);
    describeStartWithdrawalConformance(current);
    describeStartNotPreparedConformance(current);
    describeStartRecordConformance(current);
    describeEventFeedConformance(current);
    describePausesAndWaitsConformance(current);
    describeSourceReleaseConformance(() => harness.store);
    describeOperatorPauseConformance(() => harness.store);
    describeEventSignalConformance(() => harness.store);
    describeAttentionConformance(current);
    describeStalledAttentionConformance(current);
    describeElsewhereAttentionConformance(current);
    describeGatesAndTerminalsConformance(current);
    describeResumeReductionConformance(current);
    describeListingConformance(current);
    describeNodeSessionConformance(current);
    describeRunListConformance(current);
    describeListingFilterConformance(current);
    describeWaitStartConformance(() => harness.store);
    describeMetricRecordsConformance(current);
    describeUnknownOutcomeConformance(current);
  });
}

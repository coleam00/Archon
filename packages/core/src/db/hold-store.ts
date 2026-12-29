/** The SQL stores' holds, conditions and awaited pull requests, as the workflow store carries them. */
import type { IHoldStore } from '@archon/workflows/resource-start-store';
import * as holds from './holds';
import * as reads from './pull-request-reads';

export const sqlHoldStore: IHoldStore = {
  listHolds: holds.listHolds,
  setHold: holds.setHold,
  listUnmetHolds: holds.listUnmetHolds,
  setCondition: holds.setCondition,
  liftMetHolds: holds.liftMetHolds,
  duePullRequests: reads.duePullRequests,
  claimPullRequestRead: reads.claimPullRequestRead,
  recordPullRequestRead: reads.recordPullRequestRead,
  setRunHold: holds.setRunHold,
  allowHold: holds.allowHold,
  withdrawHold: holds.withdrawHold,
  holdsKeeping: holds.holdsKeeping,
};

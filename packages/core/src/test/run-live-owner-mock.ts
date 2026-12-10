/** The orchestrator tests' run owner: no endpoint is opened, and closing one is recorded. */
import { mock } from 'bun:test';
import { testRunOwnerLease } from '@archon/workflows/store-conformance';
import type * as RunLiveOwnerModule from '../services/run-live-owner';

export const mockCloseRunLiveOwner = mock(() => Promise.resolve());
const mockRunLiveOwner = (runId: string): RunLiveOwnerModule.RunLiveOwner => ({
  lease: testRunOwnerLease(runId),
  close: mockCloseRunLiveOwner,
  isStopRequested: () => false,
  registerTerminationPreparation: () => () => undefined,
});
export const mockStartRunLiveOwner = mock<typeof RunLiveOwnerModule.startRunLiveOwner>(runId =>
  Promise.resolve(mockRunLiveOwner(runId))
);
export const mockWithRunLiveOwner = mock<typeof RunLiveOwnerModule.withRunLiveOwner>(
  async (runId, _options, body) => body(mockRunLiveOwner(runId))
);
const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
mock.module('../services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: mockStartRunLiveOwner,
  withRunLiveOwner: mockWithRunLiveOwner,
}));

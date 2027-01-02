// @archon-test-isolated
import { describe } from 'bun:test';
import { registerComposedSessionInputTests } from './__tests__/sessions-composed-inputs';
import {
  registerNamedForkTests,
  registerSessionCheckpointTests,
} from './__tests__/sessions-named-forks';
import {
  registerOwnerBranchTests,
  setupAddressableTests,
} from './__tests__/sessions-owner-branches';
import { registerOwnerFailureResumeTests } from './__tests__/sessions-owner-failure';
import { registerOwnerResumeTests } from './__tests__/sessions-owner-resume';
import { registerInPlaceTests } from './__tests__/sessions-in-place';
import { registerLineageTests } from './__tests__/sessions-lineage';
import { registerPersistenceTests, setupPersistTests } from './__tests__/sessions-persistence';
import { registerProviderThreadingTests } from './__tests__/sessions-provider-threading';
import { registerSameContextTests } from './__tests__/sessions-same';
import {
  registerConcurrentPersistTests,
  registerPersistRecoveryTests,
} from './__tests__/sessions-recovery';

describe('executeDagWorkflow -- persist_session', () => {
  const fixture = setupPersistTests();
  registerPersistenceTests(fixture);
  registerPersistRecoveryTests(fixture);
});
registerConcurrentPersistTests();
describe('executeDagWorkflow -- addressable session resume', () => {
  const fixture = setupAddressableTests();
  registerOwnerBranchTests(fixture);
  registerOwnerResumeTests(fixture);
  registerNamedForkTests(fixture);
  registerLineageTests(fixture);
  registerInPlaceTests(fixture);
  registerComposedSessionInputTests(fixture);
  registerSessionCheckpointTests(fixture);
});
registerProviderThreadingTests();
registerSameContextTests();
registerOwnerFailureResumeTests();

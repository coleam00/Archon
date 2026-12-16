// @archon-test-isolated
import { describe } from 'bun:test';
import { registerFreshStartTests, setupRoutingTests } from './__tests__/workflow-dispatch-routing';
import {
  registerNoProjectTests,
  registerStartNoticesTests,
} from './__tests__/workflow-dispatch-entrypoints';
import { registerLaunchInputTests } from './__tests__/workflow-dispatch-launch-inputs';
import { registerResumeInputTests } from './__tests__/workflow-dispatch-resume-inputs';
import { registerResumeSelectionTests } from './__tests__/workflow-dispatch-resume-selection';
import { registerThreadTests } from './__tests__/workflow-dispatch-thread';

describe('workflow dispatch routing', () => {
  const fixture = setupRoutingTests();
  registerFreshStartTests(fixture);
  registerResumeSelectionTests(fixture);
  registerLaunchInputTests(fixture);
  registerResumeInputTests(fixture);
  registerThreadTests(fixture);
});
registerNoProjectTests();
registerStartNoticesTests();

// @archon-test-isolated
import { describe } from 'bun:test';
import { setupRoutingTests } from './__tests__/workflow-dispatch-routing';
import {
  registerNoProjectTests,
  registerStartNoticesTests,
} from './__tests__/workflow-dispatch-entrypoints';
import { registerResumeInputTests } from './__tests__/workflow-dispatch-resume-inputs';
import { registerResumeSelectionTests } from './__tests__/workflow-dispatch-resume-selection';
import { registerStartTests } from './__tests__/workflow-dispatch-start';

describe('workflow dispatch routing', () => {
  const fixture = setupRoutingTests();
  registerStartTests(fixture);
  registerResumeSelectionTests(fixture);
  registerResumeInputTests(fixture);
});
registerNoProjectTests();
registerStartNoticesTests();

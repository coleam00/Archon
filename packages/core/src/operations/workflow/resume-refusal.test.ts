import { expect, test } from 'bun:test';
import { ResumeCheckoutHeldError, WorkflowItemHeldError } from '@archon/workflows/store';
import { resumeRefusalOf } from './resume-refusal';

test('a held checkout and a held item are different refusals, each naming its holder', () => {
  expect(resumeRefusalOf(new ResumeCheckoutHeldError('run', 'failed', 'holder'))).toMatchObject({
    kind: 'checkout_held',
    holderRunId: 'holder',
  });
  expect(resumeRefusalOf(new WorkflowItemHeldError('run', 'holder', 'fix', 'i'))).toMatchObject({
    kind: 'item_held',
    holderRunId: 'holder',
  });
});

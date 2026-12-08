import { expect, test } from 'bun:test';
import {
  InstallHeldError,
  ResumeCheckoutHeldError,
  WorkflowItemHeldError,
} from '@archon/workflows/store';
import { wakeAdmission } from '../../workflows/continuation-resume';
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

test('the install hold refuses a resume until it is lifted, and a wake pass tries again', () => {
  const refusal = resumeRefusalOf(
    new InstallHeldError({ setBy: 'operator', setAt: '2026-12-08T09:00:00.000Z' })
  );
  expect(refusal).toEqual({
    kind: 'install_held',
    message: expect.stringContaining('resume it after `archon hold lift`'),
  });
  if (refusal === undefined) throw new Error('Expected a refusal');
  expect(refusal.message).toContain('set by operator');
  expect(wakeAdmission({ kind: 'refused', refusal })).toEqual({ kind: 'not-accepted' });
});

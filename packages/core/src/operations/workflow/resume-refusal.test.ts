import { expect, test } from 'bun:test';
import {
  StartHeldError,
  ResumeCheckoutHeldError,
  WorkflowItemHeldError,
  WorkflowNotResumableError,
} from '@archon/workflows/store';
import { RunLiveOwnerAlreadyOwnedError } from '../../services/run-live-owner';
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

test('a hold refuses a resume until it is withdrawn, and a wake pass tries again', () => {
  const hold = {
    id: 'install',
    target: { scope: 'install' as const },
    setBy: 'operator',
    setAt: '2026-12-08T09:00:00.000Z',
    reason: null,
    setId: 'set-1',
    until: null,
  };
  const refusal = resumeRefusalOf(new StartHeldError([hold]));
  expect(refusal).toEqual({
    kind: 'held',
    message: expect.stringContaining('resume it once no hold keeps it'),
    holds: [hold],
  });
  if (refusal === undefined) throw new Error('Expected a refusal');
  expect(refusal.message).toContain('set by operator');
  // A bare `archon hold withdraw` is refused: the command names the hold's scope and set.
  expect(refusal.message).toContain('`archon hold withdraw --install --set-id set-1`');
  expect(wakeAdmission({ kind: 'refused', refusal })).toEqual({ kind: 'not-accepted' });
});

test('a held endpoint is not proof the run continues; only a claim lost to a running row is', () => {
  // The holder may be an owner that paused the run and has not let go of it yet (#7638).
  const collision = resumeRefusalOf(new RunLiveOwnerAlreadyOwnedError('run-1', '/run.sock'));
  expect(collision?.kind).toBe('live_owner');
  expect(collision?.message).toContain('Run run-1 was not continued');
  expect(collision?.message).toContain('once that process no longer holds the run');
  expect(collision?.message).toContain('need not exit');
  expect(resumeRefusalOf(new WorkflowNotResumableError('run-1', 'running'))?.kind).toBe(
    'already_continuing'
  );
});

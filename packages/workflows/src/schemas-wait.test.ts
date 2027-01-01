// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { isWaitNode, dagNodeSchema, MAX_DURABLE_WAIT_MS, waitConfigSchema } from './schemas';
import type { DagNode, WaitConfig } from './schemas';
import { attentionAnswerProblem } from './schemas/run-wait';
import { waitOutputFormat } from './schemas/wait-node';

describe('dagNodeSchema — durable wait', () => {
  test('normalizes duration, until, bounded event, and attention waits', () => {
    const duration = dagNodeSchema.parse({ id: 'later', wait: { duration_ms: 5000 } });
    const until = dagNodeSchema.parse({
      id: 'clock',
      wait: { until: '2026-08-25T10:00:00Z' },
    });
    const event = dagNodeSchema.parse({
      id: 'ci',
      wait: { event: 'checks.complete', deadline_ms: 60_000 },
    });
    const attention = dagNodeSchema.parse({
      id: 'recover',
      wait: { attention: '  Rerun CI, then resume.  ' },
    });
    expect(isWaitNode(duration as DagNode)).toBe(true);
    expect((until as DagNode).kind).toBe('wait');
    expect((event as DagNode).kind).toBe('wait');
    expect((event as DagNode).output_format?.required).toEqual(['status', 'waited_ms']);
    expect((attention as DagNode).kind).toBe('wait');
    expect((attention as DagNode & { wait: { attention: string } }).wait.attention).toBe(
      'Rerun CI, then resume.'
    );
  });

  test('rejects ambiguous and unbounded waits', () => {
    const mixedWait = { duration_ms: 1, until: '2026-08-25T10:00:00Z' };
    // @ts-expect-error A programmatic caller must not be able to construct two wait variants.
    const invalidTypedWait: WaitConfig = mixedWait;
    expect(waitConfigSchema.safeParse(invalidTypedWait).success).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'mixed', wait: { duration_ms: 1, until: 'later' } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'event', wait: { event: 'checks.complete' } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'blank-event', wait: { event: '   ', deadline_ms: 1 } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'blank-attention', wait: { attention: '   ' } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({
        id: 'mixed-attention',
        wait: { attention: 'Resume me', duration_ms: 1 },
      }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'duration', wait: { duration_ms: 1, deadline_ms: 2 } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({
        id: 'custom-output',
        wait: { duration_ms: 1 },
        output_format: { type: 'string' },
      }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'repeating', wait: { duration_ms: 1 }, always_run: true })
        .success
    ).toBe(false);
    const retried = dagNodeSchema.safeParse({
      id: 'retried',
      wait: { duration_ms: 1 },
      retry: { max_attempts: 2 },
    });
    expect(retried.success).toBe(false);
    expect(retried.error?.issues.map(issue => issue.path)).toEqual([['retry']]);
    expect(
      dagNodeSchema.safeParse({ id: 'invalid-date', wait: { until: 'tomorrow' } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'stray-dollar', wait: { until: 'tomorrow$' } }).success
    ).toBe(false);
    expect(
      dagNodeSchema.safeParse({ id: 'dynamic-date', wait: { until: '$schedule.output' } }).success
    ).toBe(true);
    expect(
      dagNodeSchema.safeParse({ id: 'input-date', wait: { until: '$INPUTS.resume_at' } }).success
    ).toBe(true);
    expect(
      dagNodeSchema.safeParse({ id: 'date-only', wait: { until: '2026-08-25' } }).success
    ).toBe(false);
  });

  test('bounds persisted delays before they can overflow their timestamps', () => {
    expect(waitConfigSchema.safeParse({ duration_ms: MAX_DURABLE_WAIT_MS }).success).toBe(true);
    expect(waitConfigSchema.safeParse({ duration_ms: MAX_DURABLE_WAIT_MS + 1 }).success).toBe(
      false
    );
    expect(
      waitConfigSchema.safeParse({
        event: 'checks.complete',
        deadline_ms: MAX_DURABLE_WAIT_MS,
      }).success
    ).toBe(true);
    expect(
      waitConfigSchema.safeParse({
        event: 'checks.complete',
        deadline_ms: MAX_DURABLE_WAIT_MS + 1,
      }).success
    ).toBe(false);
  });

  describe('the files a question names', () => {
    const file = { type: 'archon_artifact', run_id: '$WORKFLOW_ID', path: 'plan.md' };
    const refusedAt = (artifacts: unknown): string[] =>
      dagNodeSchema
        .safeParse({ id: 'ask', wait: { attention: 'Ok?', artifacts } })
        .error?.issues.map(issue => issue.path.join('.')) ?? [];

    test.each([
      ['a literal list', [file, { ...file, path: 'reports/$plan.output.name' }]],
      ['one whole field reference', '$plan.output.files'],
    ])('%s loads', (_name, artifacts) => {
      expect(refusedAt(artifacts)).toEqual([]);
    });

    test.each([
      ['no path', [{ type: file.type, run_id: file.run_id }], '.0.path'],
      ['no type', [{ run_id: file.run_id, path: file.path }], '.0.type'],
      ['another run', [file, { ...file, run_id: 'run-b' }], '.1.run_id'],
      ['an absolute path', [{ ...file, path: '/etc/passwd' }], '.0.path'],
      ["a '..' segment", [{ ...file, path: 'notes/../../plan.md' }], '.0.path'],
      ['a path under $ARTIFACTS_DIR', [{ ...file, path: '$ARTIFACTS_DIR/plan.md' }], '.0.path'],
      ['an unknown key', [{ ...file, label: 'The plan' }], '.0'],
      ['a plain file name', ['plan.md'], '.0'],
      ['a reference inside other text', 'see $plan.output.files', ''],
    ])('%s is refused where it is', (_name, artifacts, at) => {
      expect(refusedAt(artifacts)).toEqual([`wait.artifacts${at}`]);
    });
  });

  describe('a question with a deadline', () => {
    const question = { attention: 'Ship it?', deadline_ms: 1000 };
    const options = [{ id: 'ship' }, { id: 'hold' }];

    test.each([
      ['message', undefined],
      ['multi_select', options],
    ])('is refused in the %s form, with the reason', (form, declared) => {
      const parsed = dagNodeSchema.safeParse({
        id: 'ask',
        wait: { ...question, form, ...(declared === undefined ? {} : { options: declared }) },
      });
      expect(parsed.error?.issues.map(issue => [issue.path, issue.message])).toEqual([
        [
          ['wait', 'deadline_ms'],
          expect.stringContaining(`only valid for forms 'approval' and 'select', not '${form}'`),
        ],
      ]);
    });

    test("reserves the option id 'expired', which stays an ordinary id without a deadline", () => {
      const select = { attention: 'Which?', form: 'select', options: [{ id: 'expired' }] };
      expect(waitConfigSchema.safeParse(select).success).toBe(true);
      expect(
        waitConfigSchema.safeParse({ ...select, deadline_ms: 1000 }).error?.issues[0]?.message
      ).toBe("option id 'expired' is reserved when 'deadline_ms' is set");
    });

    test("adds 'expired' to the decisions an approval returns, but to none it offers", () => {
      const decisions = (config: object) =>
        waitOutputFormat(waitConfigSchema.parse({ form: 'approval', ...config })).properties;
      expect(decisions(question)).toMatchObject({
        decision: { enum: ['approve', 'reject', 'expired'] },
      });
      expect(decisions({ attention: 'Ship it?' })).toMatchObject({
        decision: { enum: ['approve', 'reject'] },
      });
      expect(
        attentionAnswerProblem({ form: 'approval' }, { choose: ['expired'], text: '' })
      ).toContain("does not declare option 'expired'");
    });
  });
});

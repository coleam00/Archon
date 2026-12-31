import { expect, test } from 'bun:test';
import { formatDryRunTrace } from '../dry-run';
import type { DryRunFire } from './fires';
import { dryRunResultSchema, type DryRunResult } from './schemas';
import { shownDryRunResult } from './shown-result';

const SECRET = 'synthetic-shown-4353';

test('no text that code in a dry run can write shows a secret', () => {
  const held = `held ${SECRET}`;
  const fire: Omit<DryRunFire, 'target'> = {
    node: 'say',
    inputs: { [held]: [{ nested: held }] },
    item: { kind: 'key', key: held },
    deliveryId: held,
    priority: false,
    unchecked: [],
  };
  const result: DryRunResult = {
    workflow: 'shown',
    outcome: 'completed',
    declaresOutcome: false,
    authoredOutcome: null,
    completedOutcome: null,
    missingStubs: [],
    toleratedMissingStubs: [],
    unusedStubs: [],
    trace: [
      {
        nodeId: 'say',
        nodeType: 'wait',
        state: 'paused',
        reason: 'durable wait',
        resolvedText: held,
        output: held,
        attentionAsk: {
          form: 'select',
          options: [{ id: held, label: held, does: held }],
          recommendation: { option: held, why: held },
          labels: { [SECRET]: held },
        },
      },
    ],
    notices: [{ text: held, labels: { [SECRET]: held }, node: 'say' }],
    fires: [
      {
        ...fire,
        target: { kind: 'rule', pack: held, rule: held, project: held },
        startOverrides: {
          config: { path: held },
          models: { tiers: { large: held }, aliases: { [`@${held}`]: held } },
        },
      },
      { ...fire, target: { kind: 'file', file: held } },
    ],
    summary: held,
  };
  const shown = shownDryRunResult(result, [SECRET]);
  expect(JSON.stringify(shown)).not.toContain(SECRET);
  expect(formatDryRunTrace(shown)).not.toContain(SECRET);
  // Only the secret goes: each text keeps its place and the rest of its words.
  expect(JSON.stringify(shown)).toBe(JSON.stringify(result).replaceAll(SECRET, '[REDACTED]'));
  expect(dryRunResultSchema.parse(shown)).toEqual(shown);
  // A tier is the engine's own name, also when a project variable has the same value.
  const sameAsTier = shownDryRunResult(result, ['large']);
  expect(dryRunResultSchema.parse(sameAsTier).fires).toEqual(result.fires);
});

import { describe, expect, test } from 'bun:test';

import {
  buildApprovalBlocks,
  parseNoticeAction,
  buildApprovalResolutionBlocks,
  buildNoticeTerminalBlocks,
  buildStatusBlocks,
  formatCostFooter,
  type RunSnapshot,
} from './blocks';

describe('formatCostFooter', () => {
  test('returns null when cost is undefined and tokens are zero', () => {
    expect(formatCostFooter({ tokens: { input: 0, output: 0 } })).toBeNull();
  });

  test('formats tokens using explicit total when provided', () => {
    expect(formatCostFooter({ tokens: { input: 0, output: 0, total: 12345 } })).toBe(
      '_12.3k tokens_'
    );
  });

  test('formats millions with M suffix', () => {
    expect(formatCostFooter({ tokens: { input: 1_200_000, output: 800_000 } })).toBe(
      '_2.0M tokens_'
    );
  });

  test('combines cost, tokens, and stopReason', () => {
    expect(
      formatCostFooter({
        cost: 0.1234,
        tokens: { input: 5000, output: 7500 },
        stopReason: 'end_turn',
      })
    ).toBe('_cost: $0.1234 · 12.5k tokens · stop: end_turn_');
  });
});

describe('buildApprovalBlocks', () => {
  test('renders every declared choice and actionable fallback with exact IDs', () => {
    const { blocks, fallbackText } = buildApprovalBlocks({
      runId: 'r1',
      ref: 'r1:p1',
      message: 'Choose',
      decisions: [
        { id: 'approve', label: 'Ship it' },
        { id: 'revise', label: 'Try again' },
        { id: 'cancel' },
      ],
    });
    const actions = blocks.find(block => block.type === 'actions');
    expect(actions).toMatchObject({
      elements: [
        { text: { text: 'Ship it' }, action_id: 'gate:0' },
        { text: { text: 'Try again' }, action_id: 'gate:1' },
        { text: { text: 'cancel' }, action_id: 'gate:2' },
      ],
    });
    // A host before answer lines sends none: the decisions stand alone.
    expect(fallbackText).toContain('Try again (revise)');
    expect(fallbackText).not.toContain('reject');
  });

  test('a gate with no ref has no buttons, only its answer lines', () => {
    const { runId, message, decisions } = {
      runId: 'r1',
      message: 'Choose',
      decisions: [{ id: 'approve' }],
    };
    const { blocks } = buildApprovalBlocks({ runId, message, decisions, answerLines: ['a line'] });
    expect(blocks.some(block => block.type === 'actions')).toBe(false);
    expect(JSON.stringify(blocks)).toContain('a line');
  });

  test("the fallback prints the host's answer lines verbatim", () => {
    const answerLines = [
      'approve: `archon workflow answer --ref r1:p1 --choose approve [--text <text>]`',
      'reject: `archon workflow answer --ref r1:p1 --choose reject [--text <text>]`',
    ];
    const { fallbackText } = buildApprovalBlocks({
      runId: 'r1',
      ref: 'r1:p1',
      message: 'Choose',
      decisions: [{ id: 'approve' }, { id: 'reject' }],
      answerLines,
    });
    expect(fallbackText).toBe(`Approval needed for run r1\nChoose\n${answerLines.join('\n')}`);
  });

  test('renders all 26 decisions across bounded action blocks', () => {
    const decisions = Array.from({ length: 26 }, (_, i) => ({
      id: i === 0 ? 'approve' : `choice-${String(i)}`,
    }));
    const { blocks } = buildApprovalBlocks({
      runId: 'r1',
      ref: 'r1:p1',
      message: 'Choose',
      decisions,
    });
    const actions = blocks.filter(block => block.type === 'actions');
    expect(actions).toHaveLength(2);
    for (const block of actions) expect(block.elements.length).toBeLessThanOrEqual(25);
    expect(
      actions
        .flatMap(block => block.elements)
        .map(element => ('action_id' in element ? element.action_id : undefined))
    ).toEqual(decisions.map((_, i) => `gate:${String(i)}`));
    expect(
      actions
        .flatMap(block => block.elements)
        .map(element =>
          'value' in element && typeof element.value === 'string'
            ? parseNoticeAction(element.value, 'U1')
            : undefined
        )
    ).toEqual(
      decisions.map(d => ({
        action: 'answer',
        ref: 'r1:p1',
        choose: [d.id],
        sender: { platformUserId: 'U1' },
      }))
    );
  });

  test('a 256-character decision ID fits the Slack action transport', () => {
    const decision = 'a'.repeat(256);
    const { blocks } = buildApprovalBlocks({
      runId: 'r1',
      ref: 'r1:p1',
      message: 'Choose',
      decisions: [{ id: 'approve' }, { id: decision }],
    });
    const actions = blocks.filter(block => block.type === 'actions');
    expect(actions).toHaveLength(1);
    for (const element of actions.flatMap(block => block.elements)) {
      if ('action_id' in element) expect(element.action_id?.length).toBeLessThanOrEqual(255);
    }
    expect(actions[0]?.elements[1]).toMatchObject({
      value: JSON.stringify({ action: 'answer', ref: 'r1:p1', choose: [decision] }),
    });
  });

  test('oversized decision values render commands without invalid controls', () => {
    const decision = 'a'.repeat(2001);
    const { blocks, fallbackText } = buildApprovalBlocks({
      runId: 'r1',
      ref: 'r1:p1',
      message: 'Choose',
      decisions: [{ id: 'approve' }, { id: decision }],
    });
    expect(blocks.some(block => block.type === 'actions')).toBe(false);
    expect(fallbackText).toContain(decision);
    expect(blocks).toEqual([]);
  });

  test('produces section + actions block with both buttons', () => {
    const { blocks, fallbackText } = buildApprovalBlocks({
      runId: 'a1b2c3d4-deadbeef',
      ref: 'a1b2c3d4-deadbeef:p1',
      message: 'Approve the migration?',
      decisions: [{ id: 'approve' }, { id: 'reject' }],
    });

    expect(fallbackText).toContain('Approval needed for run a1b2c3d4');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: 'section',
      text: { type: 'mrkdwn' },
    });
    const sectionText = (blocks[0] as { text: { text: string } }).text.text;
    expect(sectionText).toContain('Approval needed');
    expect(sectionText).toContain('Approve the migration?');
    expect(sectionText).toContain('a1b2c3d4');

    const actions = blocks[1] as {
      type: string;
      block_id?: string;
      elements: Array<{ type: string; action_id: string; style?: string }>;
    };
    expect(actions.type).toBe('actions');
    expect(actions.block_id).toBe('approval:0');
    expect(actions.elements).toHaveLength(2);
    expect(actions.elements[0]?.action_id).toBe('gate:0');
    expect(actions.elements[0]?.style).toBe('primary');
    expect(actions.elements[1]?.action_id).toBe('gate:1');
    expect(actions.elements[1]?.style).toBe('danger');
  });
});

describe('buildApprovalResolutionBlocks', () => {
  test('approved variant includes actor and original message, no buttons', () => {
    const { blocks } = buildApprovalResolutionBlocks({
      runId: 'a1b2c3d4-x',
      decision: 'approve',
      actorUserId: 'U123ALICE',
      originalMessage: 'Approve the migration?',
      outcomeNote: 'workflow resumed',
    });

    // The outcome note has its own section, so a long prompt cannot push it out.
    expect(blocks).toHaveLength(2);
    const [intro, note] = blocks.map(block => (block as { text: { text: string } }).text.text);
    expect(intro).toContain('Approved');
    expect(intro).toContain('<@U123ALICE>');
    expect(intro).toContain('Approve the migration?');
    expect(note).toContain('workflow resumed');
  });

  test('rejected variant uses red x and Rejected label', () => {
    const { blocks } = buildApprovalResolutionBlocks({
      runId: 'a1b2c3d4-x',
      decision: 'reject',
      actorUserId: 'U123BOB',
      originalMessage: 'Approve?',
    });
    const text = (blocks[0] as { text: { text: string } }).text.text;
    expect(text).toContain('Rejected');
    expect(text).toContain(':x:');
  });
});

describe('buildStatusBlocks', () => {
  const startedAt = 1_000_000;

  function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
    return {
      runId: 'a1b2c3d4-zzzz',
      workflowName: 'assist',
      startedAt,
      status: 'running',
      nodes: [],
      ...overrides,
    };
  }

  test('running snapshot includes Cancel button and elapsed time', () => {
    const { blocks } = buildStatusBlocks(snapshot(), startedAt + 12_345);
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('Workflow running');
    expect(header).toContain('`assist`');
    expect(header).toContain('`a1b2c3d4`');
    expect(header).toContain('12s');

    const last = blocks[blocks.length - 1] as {
      type: string;
      block_id?: string;
      elements?: Array<{ action_id: string }>;
    };
    expect(last.type).toBe('actions');
    expect(last.block_id).toBe('run-controls:a1b2c3d4-zzzz');
    expect(last.elements?.[0]?.action_id).toBe('cancel:a1b2c3d4-zzzz');
  });

  test('renders node list with state glyphs', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        nodes: [
          { nodeId: 'a', nodeName: 'plan', state: 'completed', durationMs: 4000 },
          { nodeId: 'b', nodeName: 'review', state: 'running' },
          { nodeId: 'c', nodeName: 'apply', state: 'pending' },
          { nodeId: 'd', nodeName: 'verify', state: 'failed', error: 'boom' },
          { nodeId: 'e', nodeName: 'cleanup', state: 'skipped' },
        ],
      }),
      startedAt + 5000
    );
    const nodeBlock = blocks[1] as { text: { text: string } };
    const text = nodeBlock.text.text;
    expect(text).toContain(':white_check_mark: `plan`');
    expect(text).toContain('4s');
    expect(text).toContain(':hourglass_flowing_sand: `review`');
    expect(text).toContain(':white_circle: `apply`');
    expect(text).toContain(':x: `verify`');
    expect(text).toContain('boom');
    expect(text).toContain(':fast_forward: `cleanup`');
  });

  test('terminal snapshot labels execution and contradictory authored outcome separately', () => {
    const { blocks, fallbackText } = buildStatusBlocks(
      snapshot({
        status: 'completed',
        outcome: { kind: 'value', value: 'failed' },
      }),
      startedAt + 1000
    );
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('*Execution status:* `completed`');
    expect(header).toContain('*Authored outcome:* `failed`');
    expect(fallbackText).toContain('authored outcome: failed');
  });

  test('a long named outcome stays within the Slack text limit', () => {
    const long = 'x'.repeat(5000);
    const status = buildStatusBlocks(
      snapshot({ status: 'completed', outcome: { kind: 'value', value: long } }),
      startedAt + 1000
    );
    const notice = buildNoticeTerminalBlocks({
      type: 'terminal',
      runId: 'run-1',
      workflowName: 'assist',
      status: 'completed',
      completedOutcome: long,
    });
    const texts: string[] = [];
    JSON.stringify([...status.blocks, ...notice.blocks], (key, value: unknown) => {
      if (key === 'text' && typeof value === 'string') texts.push(value);
      return value;
    });
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(3000);
    expect(status.fallbackText.length).toBeLessThanOrEqual(3000);
    expect(notice.fallbackText.length).toBeLessThanOrEqual(3000);
  });

  test('distinguishes an unavailable authored outcome from an undeclared outcome', () => {
    const { blocks, fallbackText } = buildStatusBlocks(
      snapshot({
        status: 'completed',
        outcome: { kind: 'read_failed' },
      }),
      startedAt + 1000
    );
    const header = (blocks[0] as { text: { text: string } }).text.text;
    expect(header).toContain('*Authored outcome:* unavailable — failed to read persisted run');
    expect(fallbackText).toContain('authored outcome: unavailable — failed to read persisted run');
  });

  test('terminal failed snapshot shows reason, led by the recorded failure kind', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'failed',
        failureReason: 'Type error in plan node',
        failureKind: 'schema_unmet',
        nodes: [
          {
            nodeId: 'p',
            nodeName: 'plan',
            state: 'failed',
            error: 'Type error in plan node',
            failureKind: 'schema_unmet',
          },
        ],
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: (schema_unmet) Type error in plan node');
    const nodeLines = blocks
      .map(b => (b as { text?: { text: string } }).text?.text ?? '')
      .find(text => text.includes('`plan`'));
    expect(nodeLines).toContain('`plan` — (schema_unmet) Type error in plan node');
  });

  test('a recorded failure kind shows even when no error text arrived', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'failed',
        failureKind: 'schema_unmet',
        nodes: [{ nodeId: 'p', nodeName: 'plan', state: 'failed', failureKind: 'schema_unmet' }],
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: (schema_unmet)');
    const nodeLine = blocks
      .map(b => (b as { text?: { text: string } }).text?.text ?? '')
      .find(text => text.includes('`plan`'));
    expect(nodeLine).toContain('`plan` — (schema_unmet)');
  });

  test('terminal cancelled snapshot also surfaces reason', () => {
    const { blocks } = buildStatusBlocks(
      snapshot({
        status: 'cancelled',
        failureReason: 'user clicked cancel',
      }),
      startedAt + 1000
    );
    const ctx = blocks.find(b => (b as { type: string }).type === 'context') as {
      elements: Array<{ text: string }>;
    };
    expect(ctx.elements[0]?.text).toContain('reason: user clicked cancel');
  });
});

test('the recovery hint names the CLI command that shows how to answer', () => {
  const recovery = buildStatusBlocks(
    {
      runId: 'run',
      workflowName: 'assist',
      startedAt: 0,
      nodes: [],
      status: 'paused',
      approvalDeliveryFailed: true,
    },
    0
  );
  expect(recovery.fallbackText).toContain('`archon workflow attention run`');
  expect(recovery.fallbackText).not.toContain('respond`');
  expect(JSON.stringify(recovery.blocks)).toContain('`archon workflow attention run`');
});

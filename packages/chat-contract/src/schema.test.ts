import { expect, test } from 'bun:test';
import { z } from 'zod';
import document from '../schema/chat-contract.schema.json';
import { chatWireSchemas } from './wire';

function published(name: string): z.ZodType {
  return z.fromJSONSchema({
    ...document,
    $ref: `#/$defs/${name}`,
  } as unknown as z.core.JSONSchema.BaseSchema);
}
test.each(Object.keys(document.$defs))('published %s resolves its references', name => {
  expect(() => published(name)).not.toThrow();
});
test('generated schema and runtime agree on actor and action constraints', () => {
  const fixtures: Partial<Record<keyof typeof chatWireSchemas, unknown[]>> = {
    ChatActor: [
      { kind: 'operator' },
      { kind: 'unidentified' },
      { kind: 'user', userId: 'u' },
      { kind: 'user' },
    ],
    ChatStartFailure: [{ retryable: true }, { retryable: 'yes' }, {}],
    ChatRunAction: [
      { runId: 'r', sender: { platformUserId: 'u' }, action: 'cancel' },
      { runId: 'r', sender: { platformUserId: 'u' }, action: 'approve' },
      { ref: 'r:p', sender: { platformUserId: 'u' }, action: 'answer', choose: ['ship'] },
      { runId: 'r', sender: { platformUserId: 'u' }, action: 'answer', choose: ['ship'] },
    ],
    ChatInbound: [
      { conversationId: 'c', sender: { platformUserId: 'u' }, text: 'hello' },
      { conversationId: 'c', sender: {}, text: 'hello' },
    ],
    ChatRunEvent: [
      { type: 'provider_event', runId: 'r' },
      { type: 'approval_pending', runId: 'r', nodeId: 'n', message: 'Choose' },
      {
        type: 'approval_pending',
        runId: 'r',
        nodeId: 'n',
        message: 'Choose',
        decisions: [{ id: 'ship' }],
        authoredOutcome: 'succeeded',
      },
      {
        type: 'approval_pending',
        runId: 'r',
        nodeId: 'n',
        message: 'Choose',
        decisions: [{ id: 'ship' }],
        authoredOutcome: 'invalid',
      },
      { type: 'terminal', runId: 'r', status: 'completed', authoredOutcome: 'succeeded' },
      { type: 'terminal', runId: 'r', status: 'completed', completedOutcome: 'built' },
      { type: 'terminal', runId: 'r', status: 'completed', completedOutcome: '' },
      { type: 'terminal', runId: 'r', status: 'completed', authoredOutcome: 'built' },
    ],
  };
  for (const name of Object.keys(chatWireSchemas) as (keyof typeof chatWireSchemas)[]) {
    for (const value of fixtures[name] ?? []) {
      expect(published(name).safeParse(value).success).toBe(
        chatWireSchemas[name].safeParse(value).success
      );
    }
  }
});

test('a named outcome travels as completedOutcome, not authoredOutcome', () => {
  const event = { type: 'terminal', runId: 'r', status: 'completed' } as const;
  const notice = { ...event, workflowName: 'w' } as const;
  expect(chatWireSchemas.ChatRunEvent.parse({ ...event, completedOutcome: 'built' })).toMatchObject(
    {
      completedOutcome: 'built',
    }
  );
  expect(
    chatWireSchemas.ChatAttentionNotice.parse({ ...notice, completedOutcome: 'built' })
  ).toMatchObject({ completedOutcome: 'built' });
  expect(
    chatWireSchemas.ChatRunEvent.safeParse({ ...event, authoredOutcome: 'built' }).success
  ).toBe(false);
});

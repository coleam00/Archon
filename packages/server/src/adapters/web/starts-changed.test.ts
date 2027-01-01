import { expect, test } from 'bun:test';
import type { IWorkflowStore } from '@archon/workflows/store';
import { streamStartsChanged } from './starts-changed';
import { DASHBOARD_STREAM } from './transport';

test('an open page gets a cue at each move, and a page that is away holds none', async () => {
  let move = (): void => undefined;
  let open = true;
  const sent: [string, unknown][] = [];
  const subscribeAttention: NonNullable<IWorkflowStore['subscribeAttention']> = async onMove => {
    move = onMove;
    return async () => {
      move = (): void => undefined;
    };
  };
  const stop = await streamStartsChanged(
    { subscribeAttention },
    {
      hasActiveStream: () => open,
      emitWorkflowEvent: (stream, event) => sent.push([stream, JSON.parse(event)]),
    }
  );
  move();
  expect(sent).toEqual([
    [DASHBOARD_STREAM, { type: 'starts_changed', timestamp: expect.any(Number) }],
  ]);
  open = false;
  move();
  open = true;
  await stop();
  move();
  expect(sent).toHaveLength(1);
});

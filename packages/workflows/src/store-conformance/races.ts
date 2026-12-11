import { expect } from 'bun:test';
import type { IWorkflowStore } from '../store';
import { eight, create, types } from './fixtures';

export async function assertWorkflowClaimRace(
  store: Pick<
    IWorkflowStore,
    'createWorkflowRun' | 'claimPendingWorkflowRun' | 'getWorkflowRun' | 'listWorkflowEvents'
  >
): Promise<void> {
  const run = await create(store);
  const results = await eight(() => store.claimPendingWorkflowRun(run.id, '/checkout'));
  expect(results.filter(result => result !== null)).toHaveLength(1);
  expect(results.filter(result => result === null)).toHaveLength(7);
  expect(await store.getWorkflowRun(run.id)).toMatchObject({
    status: 'running',
    working_path: '/checkout',
  });
  expect(await store.claimPendingWorkflowRun(run.id)).toBeNull();
  expect(await types(store, run.id)).toEqual([]);
}

export async function assertWorkflowEventFeedRace(
  store: Pick<
    IWorkflowStore,
    | 'createWorkflowRun'
    | 'createWorkflowEvent'
    | 'listWorkflowEvents'
    | 'getWorkflowEventHead'
    | 'readWorkflowEventsAfter'
  >
): Promise<void> {
  const run = await create(store);
  let cursor = await store.getWorkflowEventHead();
  const seen: string[] = [];
  let finished = false;
  const writes = eight(index =>
    store.createWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'workflow_started',
      data: { index },
    })
  ).finally(() => {
    finished = true;
  });
  do {
    const page = await store.readWorkflowEventsAfter(cursor, { limit: 1 });
    seen.push(...page.events.map(({ event }) => event.id));
    cursor = page.next;
    await new Promise(resolve => setTimeout(resolve, 0));
  } while (!finished);
  await writes;
  for (;;) {
    const page = await store.readWorkflowEventsAfter(cursor, { limit: 1 });
    if (page.next === cursor) break;
    seen.push(...page.events.map(({ event }) => event.id));
    cursor = page.next;
  }
  const committed = await store.listWorkflowEvents(run.id);
  expect(committed).toHaveLength(8);
  expect(seen.sort()).toEqual(committed.map(event => event.id).sort());
}

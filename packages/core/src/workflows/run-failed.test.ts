import { expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { createRunFailedStarts } from './run-failed';

const track = trackTempRoots();

const ITEM = { id: 'item-row', projectKey: 'acme/widgets', key: 'issue-7' };

function failedRun(metadata: WorkflowRun['metadata']): WorkflowRun {
  return {
    origin: null,
    id: '9b2f6f0e-31a4-4d0c-8f0a-3f6c2f1b7a01',
    workflow_name: 'plan',
    conversation_id: null,
    parent_conversation_id: null,
    codebase_id: null,
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata,
    active_phase_started_at: null,
    started_at: new Date('2026-11-16T09:00:00.000Z'),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: ITEM.id,
  };
}

function rule(id: string, pack?: string) {
  return {
    version: 1,
    sourceInstanceId: id,
    ...(pack && { pack: { key: pack, repository: 'github.com/acme/widgets', binding: 'report' } }),
    binding: {
      bindingId: id,
      bindingRevision: null,
      hostId: 'host',
      runAsUserId: 'operator',
      resource: 'report',
      overlap: 'queue',
      launch: {
        cwd: '/srv/widgets',
        workflowName: 'report',
        inputs: {},
        isolation: { kind: 'default' },
      },
    },
    on: { runFailed: { workflowName: 'plan' } },
  };
}

test.each([
  [
    'of pack a',
    { dispatch: { base_branch: '', pack: 'a', pack_workflow: 'plan' } },
    ['a', 'by-hand'],
  ],
  ['that recorded no pack', {}, ['by-hand']],
])("the failure of a run %s starts no other pack's rule", async (_, metadata, started) => {
  const directory = track(await mkdtemp(join(tmpdir(), 'archon-run-failed-')));
  for (const file of [rule('a', 'a'), rule('b', 'b'), rule('by-hand')])
    await writeFile(join(directory, `${file.sourceInstanceId}.json`), JSON.stringify(file));
  const starts = createRunFailedStarts({
    triggersDirectory: () => directory,
    getItem: async () => ITEM,
    projectKeyOf: async () => ITEM.projectKey,
    endedCheckout: () => Promise.reject(new Error('no rule here takes the checkout')),
    readItemAnswers: () => Promise.reject(new Error("no rule here reads the item's answers")),
  });

  const receipts = await starts({
    run: failedRun(metadata),
    failure: 1,
    declaredInputs: [],
    inputs: {},
  });

  expect(receipts.map(({ receipt }) => receipt.sourceInstanceId).sort()).toEqual(started);
  expect(receipts.every(({ outcome }) => outcome === 'matched')).toBe(true);
});

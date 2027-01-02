// @archon-test-isolated
/**
 * When a rule's start limit is used up, an `on.limitUsedUp` rule starts the next stage in the
 * same transaction as the refusal, on the same item and checkout, with the ended run's result.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { toBranchName } from '@archon/git';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { startCause } from '@archon/workflows/schemas/resource-start';
import { startCauseText } from '@archon/workflows/schemas/start-origin-text';
import type { JsonValue } from '@archon/workflows/output-ref';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import * as codebaseDb from '../db/codebases';
import * as isolationEnvironmentsDb from '../db/isolation-environments';
import { ensureItem } from '../db/items';
import { findOrCreateUserByPlatformIdentity } from '../db/users';
import { setPlatformPolicies } from '../platforms/registry';
import { drainResourceStartHost } from './resource-start-host';
import { createSqlWorkflowHost } from './sql-host';
import { getTriggersPath } from './run-ended';
import { triggerChecks } from './on-binding-checks';
import { readOnBindings } from './trigger-files';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  declaredOutcome,
  recordedOutcome,
  runEndedFacts,
} from '@archon/workflows/completed-outcome';
import { loadConfig } from '../config/config-loader';

const trackTempRoot = trackTempRoots();

let prevHome: string | undefined;
let prevDb: string | undefined;
let root: string;
let projectDir: string;
let codebaseId: string;
let runAsUserId: string;
let triggersDir: string;

beforeEach(async () => {
  root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-limit-used-up-'))));
  prevHome = process.env.ARCHON_HOME;
  prevDb = process.env.ARCHON_DB_PATH;
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_DB_PATH = join(root, 'home', 'archon.db');
  await mkdir(join(root, 'home'), { recursive: true });
  resetDatabase();
  await getDatabase();
  registerBuiltinProviders();
  setPlatformPolicies([]);

  projectDir = join(root, 'repo');
  await mkdir(join(projectDir, '.archon', 'workflows'), { recursive: true });
  execFileSync('git', ['init', '-b', 'dev', projectDir]);
  execFileSync('git', ['-C', projectDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', projectDir, 'config', 'user.name', 'Test']);
  await writeFile(join(projectDir, 'README.md'), 'init\n');
  execFileSync('git', ['-C', projectDir, 'add', '.']);
  execFileSync('git', ['-C', projectDir, 'commit', '-m', 'init']);

  for (const name of ['stage-a', 'stage-b', 'stage-c']) {
    await writeFile(
      join(projectDir, '.archon', 'workflows', `${name}.yaml`),
      [
        `name: ${name}`,
        `description: ${name}`,
        'inputs:',
        '  returned: { required: false }',
        'returns: { node: step, outcome: outcome }',
        'nodes:',
        '  - id: step',
        '    bash: echo \'{"outcome":"retry","result":"ok"}\'',
        '    output_format:',
        '      type: object',
        '      properties:',
        '        outcome: { type: string, enum: [retry, done] }',
        '        result: { type: string }',
        '      required: [outcome, result]',
      ].join('\n')
    );
  }
  const registered = await codebaseDb.createCodebase({
    name: 'repo',
    repository_url: 'https://github.com/acme/repo.git',
    default_cwd: projectDir,
  });
  codebaseId = registered.id;
  await isolationEnvironmentsDb.create({
    codebase_id: codebaseId,
    workflow_type: 'task',
    workflow_id: 'test',
    working_path: projectDir,
    branch_name: toBranchName('dev'),
  });
  const user = await findOrCreateUserByPlatformIdentity('cli', 'operator');
  runAsUserId = user.id;
  triggersDir = getTriggersPath();
  await mkdir(triggersDir, { recursive: true });
});

afterEach(async () => {
  await closeDatabase();
  if (prevHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = prevHome;
  if (prevDb === undefined) delete process.env.ARCHON_DB_PATH;
  else process.env.ARCHON_DB_PATH = prevDb;
});

async function writeTrigger(
  name: string,
  workflowName: string,
  on: Record<string, unknown>,
  limit?: { name: string; starts: number; resetOn?: string }
) {
  await writeFile(
    join(triggersDir, `${name}.json`),
    JSON.stringify({
      version: 1,
      sourceInstanceId: name,
      binding: {
        bindingId: name,
        bindingRevision: null,
        hostId: 'test-host',
        runAsUserId,
        resource: workflowName,
        overlap: 'queue',
        launch: {
          cwd: projectDir,
          workflowName,
          inputs: {},
          isolation: { kind: 'default' },
        },
        ...(limit ? { limit } : {}),
      },
      on,
    })
  );
}

test('when a limit is used up, on.limitUsedUp starts the next stage on the same item with the ended result, while without it the item stops', async () => {
  const host = createSqlWorkflowHost();
  const itemId = await getDatabase().withTransaction(query =>
    ensureItem(query, codebaseId, 'item-1')
  );
  const item = { id: itemId, key: 'item-1' };

  // Two workflows under a limit of 2 starts on stage-b.
  await writeTrigger(
    'a-to-b',
    'stage-b',
    {
      runEnded: {
        workflowName: 'stage-a',
        outcome: 'retry',
        inputs: { returned: { result: '' } },
      },
    },
    { name: 'a-to-b', starts: 2, resetOn: 'plan' }
  );
  expect((await readOnBindings(triggersDir)).unread).toEqual([]);

  const runEndOn = async (
    targetItem: { id: string; key: string },
    workflowName: string,
    outcome: string,
    result: JsonValue
  ) => {
    const run = await host.deps.store.createWorkflowRun({
      workflow_name: workflowName,
      codebase_id: codebaseId,
      user_message: '',
      working_path: projectDir,
      item_key: targetItem.key,
    });
    await host.deps.store.updateWorkflowRun(run.id, { status: 'running' });
    const discovered = await discoverWorkflowsWithConfig(projectDir, loadConfig);
    expect(discovered.errors).toEqual([]);
    const wf = discovered.workflows.find(w => w.workflow.name === workflowName)!.workflow;
    const endedOutcome = recordedOutcome(declaredOutcome(wf)!.form, outcome)!;
    const ended = runEndedFacts(wf, run, endedOutcome, result);
    expect(run.item_id).toBe(targetItem.id);
    const receipts = await host.deps.runEndedStarts!(ended);
    expect(receipts.receipts).toHaveLength(1);
    await host.deps.store.completeWorkflowRun(
      run.id,
      { duration_ms: 10 },
      {},
      { outcome: endedOutcome, startReceipts: receipts.receipts }
    );
    await host.deps.store.createWorkflowEvent({
      workflow_run_id: run.id,
      event_type: 'workflow_completed',
      data: {
        terminal_record: {
          run_id: run.id,
          status: 'completed',
          outcome: null,
          completed_outcome: outcome,
          error: null,
          first_failed_node: null,
          nodes: [],
          artifacts: { root, files: [], limitations: [] },
          returns: { availability: 'available', node_id: 'step', value: result },
        },
      },
    });
    await drainResourceStartHost({
      ...host,
      hostId: 'test-host',
      startAdmitted: async id => {
        const started = await host.deps.store.getWorkflowRun(id);
        if (started?.workflow_name === 'stage-b') {
          await host.deps.store.updateWorkflowRun(id, {
            status: 'running',
            metadata: { execution_owner: 'test-owner' },
          });
          await host.deps.store.completeWorkflowRun(id, { duration_ms: 5 });
        }
        return null;
      },
    });
    return run;
  };
  const runEnd = (workflowName: string, outcome: string, result: JsonValue) =>
    runEndOn(item, workflowName, outcome, result);

  // 1st and 2nd returns start stage-b.
  await runEnd('stage-a', 'retry', 'attempt-1');
  await runEnd('stage-a', 'retry', 'attempt-2');
  expect(
    (await host.deps.store.listRefusedStarts()).filter(s => s.item?.key === item.key)
  ).toHaveLength(0);

  // Without on.limitUsedUp, 3rd return refuses stage-b and stops the item.
  await runEnd('stage-a', 'retry', 'attempt-3');
  const refusedWithoutRule = (await host.deps.store.listRefusedStarts()).filter(
    s => s.item?.key === item.key
  );
  expect(refusedWithoutRule).toHaveLength(1);
  expect((await host.deps.store.listStoppedItemRuns({ runs: [], items: [item.id] })).length).toBe(
    1
  );

  // Now add on.limitUsedUp -> stage-c, and trigger a 4th return on a fresh item.
  const item2Id = await getDatabase().withTransaction(query =>
    ensureItem(query, codebaseId, 'item-2')
  );
  const item2 = { id: item2Id, key: 'item-2' };
  await writeTrigger('on-limit-c', 'stage-c', {
    limitUsedUp: {
      limit: 'a-to-b',
      checkout: 'ended-run',
      inputs: { returned: { result: '' } },
    },
  });

  const runEndItem2 = (outcome: string, result: JsonValue) =>
    runEndOn(item2, 'stage-a', outcome, result);

  await runEndItem2('retry', 'first');
  await runEndItem2('retry', 'second');
  const thirdRun = await runEndItem2('retry', 'third-exhausted');

  // The refused start stays recorded on item-2, AND stage-c was queued/started, so item-2 is NOT stopped.
  const refusedWithRule = (await host.deps.store.listRefusedStarts()).filter(
    s => s.item?.key === item2.key
  );
  expect(refusedWithRule).toHaveLength(1);
  const starts = await host.deps.store.listItemStarts(item2.id);
  expect(starts.some(s => 'bindingId' in s && s.bindingId === 'on-limit-c')).toBe(true);
  expect(await host.deps.store.listStoppedItemRuns({ runs: [], items: [item2.id] })).toEqual([]);

  await drainResourceStartHost({
    ...host,
    hostId: 'test-host',
    startAdmitted: async () => null,
  });
  const { runs } = await host.deps.store.listWorkflowRuns({ codebaseId });
  const stageC = runs.find(r => r.item_id === item2.id && r.workflow_name === 'stage-c');
  expect(stageC).toBeDefined();

  // Receipt shows why stage-c started (limit_used_up).
  const cStart = starts.find(
    (s): s is Extract<typeof s, { receiptId: string }> =>
      'bindingId' in s && s.bindingId === 'on-limit-c' && 'receiptId' in s
  );
  expect(cStart).toBeDefined();
  const cReceipt = await host.deps.store.getStartReceipt(cStart!.receiptId);
  expect(cReceipt).not.toBeNull();
  expect(cReceipt?.bindings[0]?.intent?.eventInputs).toEqual({
    returned: 'third-exhausted',
  });
  expect(cReceipt?.bindings[0]?.intent?.checkoutFrom).toMatchObject({
    runId: thirdRun.id,
    commit: expect.any(String),
  });
  const cause = startCause(cReceipt!);
  expect(cause).toEqual({
    kind: 'limit_used_up',
    limit: 'a-to-b',
    runId: thirdRun.id,
    sourceInstanceId: 'on-limit-c',
  });
  expect(startCauseText(cause)).toContain('a-to-b');
});

test('triggerChecks refuses a limitUsedUp rule that can reach its own limit without end', async () => {
  await writeTrigger(
    'a-to-b',
    'stage-b',
    { runEnded: { workflowName: 'stage-a', outcome: 'retry' } },
    { name: 'a-to-b', starts: 2 }
  );
  await writeTrigger('loop-limit', 'stage-a', {
    limitUsedUp: { limit: 'a-to-b' },
  });

  const read = await readOnBindings(triggersDir);
  const checks = await triggerChecks(read.bindings, {
    loadConfig,
    projectOf: async () => null,
    isKnownUser: async () => true,
    githubDeps: async () => {
      throw new Error('unused');
    },
    projectKeyOf: async () => 'repo',
  });
  const loopProblems = checks[read.bindings.findIndex(b => b.binding.bindingId === 'loop-limit')];
  expect(loopProblems.some(p => p.problem.includes('restart without end'))).toBe(true);
});

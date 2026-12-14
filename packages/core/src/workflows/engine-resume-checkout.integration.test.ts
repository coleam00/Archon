// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { setPlatformPolicies } from '../platforms/registry';
import { createFileWorkflowHost } from './file-host';
import { describeEngineResumeCheckoutConformance } from './engine-resume-checkout.conformance';

describeEngineResumeCheckoutConformance();

const roots = trackTempRoots();

test('a hand start refused a worktree a trigger reserved by branch names the checkout, not its free resource', async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  const dir = roots(await mkdtemp(join(tmpdir(), 'archon-engine-reserved-')));
  const { deps, records, engine } = await createFileWorkflowHost(join(dir, 'store'));
  const codebase = await records.codebases.createCodebase({ name: 'p', default_cwd: dir });
  await records.isolation.create({
    codebase_id: codebase.id,
    workflow_type: 'task',
    workflow_id: 'topic',
    working_path: dir,
    branch_name: toBranchName('topic'),
  });
  // Admitted and not claimed yet, so its run records no path.
  const reserved = crypto.randomUUID();
  await deps.store.admitResourceStart({
    resource: 'trigger',
    capacity: 1,
    hostId: 'host',
    overlap: 'queue',
    launch: {
      version: 2,
      run: {
        id: reserved,
        workflow_name: 'triggered',
        codebase_id: codebase.id,
        user_message: '',
        metadata: {},
      },
      execution: {
        cwd: dir,
        conversationId: 'trigger',
        isolation: { kind: 'worktree', branch: 'topic' },
      },
    },
  });
  expect((await deps.store.getWorkflowRun(reserved))?.working_path).toBeNull();
  const refused = await engine.submit({
    platform: {
      sendMessage: () => Promise.resolve(),
      getPlatformType: () => 'test',
      getStreamingMode: () => 'batch',
    },
    conversationId: 'hand',
    cwd: dir,
    userMessage: 'go',
    workflow: makeTestResolvedWorkflow({
      name: 'hand',
      resource: { name: 'free-slot' },
      nodes: [{ id: 'work', bash: 'true' }],
    }),
    options: { codebaseId: codebase.id, noWait: true },
  });
  // Refused as a start without a resource is: by the run that holds the checkout.
  expect(refused).toMatchObject({
    success: false,
    error: `Workflow already active on this path (pending): triggered, run ${reserved}. Start again once it ends, or stop it: \`archon workflow abandon --run ${reserved}\``,
  });
});

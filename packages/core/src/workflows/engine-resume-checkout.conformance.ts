/**
 * The checkout `engine.resume` gives a run, as a host embedding the engine sees it. Run on the
 * file store, SQLite and PostgreSQL.
 */
import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import type { IWorkflowStore } from '@archon/workflows/store';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { createFileWorkflowHost } from './file-host';

/** `makeHarness` gives the store to run on; without it, the file host's own. */
export function describeEngineResumeCheckoutConformance(
  makeHarness?: () => Promise<{ store: IWorkflowStore; close: () => Promise<void> }>
): void {
  const roots = trackTempRoots();

  test('a run resumes in its recorded checkout, or is placed in a free one when it recorded none', async () => {
    registerBuiltinProviders();
    // In real form, since a run records the canonical path of a directory it is placed in.
    const dir = roots(await realpath(await mkdtemp(join(tmpdir(), 'archon-engine-resume-'))));
    const [free, held] = [join(dir, 'free'), join(dir, 'held')];
    for (const path of [free, held]) await mkdir(path);
    const { deps } = await createFileWorkflowHost(join(dir, 'store'));
    const harness = await makeHarness?.();
    onTestFinished(async () => harness?.close());
    const store = harness?.store ?? deps.store;
    const engine = new InProcessWorkflowEngine({
      ...deps,
      store,
      loadConfig: async () => ({
        assistant: 'claude',
        baseBranch: 'main',
        assistants: { claude: {}, codex: {} },
        commands: {},
        defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
      }),
    });
    const workflow = makeTestResolvedWorkflow({
      name: 'embedded',
      nodes: [{ id: 'work', bash: 'test -f ran || { touch ran; exit 3; }' }],
    });
    const call = (cwd: string) => ({
      platform: {
        sendMessage: () => Promise.resolve(),
        getPlatformType: () => 'test',
        getStreamingMode: () => 'batch' as const,
      },
      conversationId: 'embedded',
      cwd,
      userMessage: 'go',
    });
    const resume = async (id: string, cwd: string) => {
      const run = await store.getWorkflowRun(id);
      if (!run) throw new Error('No run');
      return (await engine.resume({ ...call(cwd), run, legacyWorkflow: workflow })).settled;
    };
    const read = async (id: string) => {
      const run = await store.getWorkflowRun(id);
      return [run?.status, run?.working_path];
    };

    const { workflowRunId: recorded = '' } = await engine.submit({ ...call(free), workflow });
    expect(await read(recorded)).toEqual(['failed', free]);
    await expect(resume(recorded, held)).rejects.toThrow('only in the checkout it recorded');
    expect(await read(recorded)).toEqual(['failed', free]);
    expect((await resume(recorded, free)).success).toBe(true);

    // The run recorded a link to its checkout, and the host passes the directory itself.
    const [real, link] = [join(dir, 'real'), join(dir, 'link')];
    await mkdir(real);
    await symlink(real, link, 'junction');
    const linkedRow = await store.createWorkflowRun({
      workflow_name: 'embedded',
      user_message: 'go',
      working_path: link,
    });
    await engine.submit({ ...call(real), workflow, options: { preCreatedRun: linkedRow } });
    expect(await read(linkedRow.id)).toEqual(['failed', link]);
    expect(existsSync(join(real, 'ran'))).toBe(true);
    expect((await resume(linkedRow.id, real)).success).toBe(true);

    // A row the host created itself, which failed before the engine claimed it.
    const unplaced = await store.createWorkflowRun({
      workflow_name: 'embedded',
      user_message: 'go',
    });
    await store.failWorkflowRun(unplaced.id, 'host setup failed');
    const holder = await store.createWorkflowRun({ workflow_name: 'holder', user_message: 'go' });
    await store.claimPendingWorkflowRun(holder.id, held);
    await expect(resume(unplaced.id, held)).rejects.toMatchObject({
      name: 'ResumeCheckoutHeldError',
      holderRunId: holder.id,
    });
    expect(await read(unplaced.id)).toEqual(['failed', null]);
    expect((await resume(unplaced.id, free)).success).toBe(true);
    expect(await read(unplaced.id)).toEqual(['completed', free]);

    // A fresh start is held to the same rule: it claims and runs in one directory.
    const preCreatedRun = await store.createWorkflowRun({
      workflow_name: 'embedded',
      user_message: 'go',
      working_path: free,
    });
    const redirected = await engine.submit({ ...call(held), workflow, options: { preCreatedRun } });
    expect(redirected.success).toBe(false);
    expect(existsSync(join(held, 'ran'))).toBe(false);
    expect(await read(preCreatedRun.id)).toEqual(['cancelled', free]);
  });
}

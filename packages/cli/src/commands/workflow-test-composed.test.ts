// @archon-test-isolated
import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as dryRun from '@archon/workflows/dry-run';
import { captureWorkflowCommand } from '../test-support/command';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { workflowTestCommand } from './workflow-list';

const track = trackTempRoots();

test('CHECK-28 E2E-1 exercises a session-input block through the public fixture command', async () => {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-composed-fixtures-')));
  const project = join(root, 'project');
  const pack = '.archon/workflows/pack';
  const blockFixture = join(project, pack, 'review-cycle/fixtures/cycle.stubs.yaml');
  const files = {
    '.archon/config.yaml':
      'defaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n',
    [`${pack}/caller/caller.yaml`]: `name: caller
description: Runs the review cycle.
nodes:
  - id: audit
    prompt: Audit.
  - id: review
    include: review-cycle
    depends_on: [audit]
    with: { implementor: audit }
`,
    [`${pack}/review-cycle/cycle.yaml`]: `name: review-cycle
description: Reviews the audited work.
inputs:
  implementor: { session: true }
nodes:
  - id: fix
    command: repair-push
    context: { resume: $INPUTS.implementor }
    output_format:
      type: object
      properties:
        ok: { type: boolean }
      required: [ok]
`,
    [`${pack}/review-cycle/commands/repair-push.md`]: 'Repair instructions.',
    [`${pack}/caller/fixtures/caller.stubs.yaml`]: `fixture:
  expect: completed
  reached: [audit, review__fix]
  resolved-text-contains:
    review__fix: 'Repair instructions.'
audit: audited
review__fix: { ok: true }
`,
    [`${pack}/review-cycle/fixtures/cycle.stubs.yaml`]:
      'fixture:\n  expect: completed\nfix: { ok: true }\n',
  };
  for (const [file, content] of Object.entries(files)) {
    const path = join(project, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const observed: string[][] = [];
  const realSimulation = dryRun.simulateWorkflow;
  const trace = spyOn(dryRun, 'simulateWorkflow').mockImplementation(async options => {
    const simulation = await realSimulation(options);
    observed.push(simulation.result.trace.map(entry => entry.nodeId));
    return simulation;
  });
  try {
    const result = await captureWorkflowCommand(join(root, 'home'), async () => {
      const invoke = async (name: string | undefined, expected: 0 | 1) => {
        const stdout = spyOnJsonStdout();
        try {
          const exit = await workflowTestCommand(project, name, { json: true });
          const payload = JSON.parse(String(stdout.mock.calls[0]?.[0]));
          expect(exit, JSON.stringify(payload)).toBe(expected);
          return payload;
        } finally {
          stdout.mockRestore();
        }
      };
      const failureReason = expect.stringMatching(/session input 'implementor'.*must be included/);
      expect(await invoke('caller', 0)).toMatchObject({ passed: 1, failed: 0, errors: [] });
      expect(observed).toEqual([['audit', 'review__fix']]);
      expect(await invoke('review-cycle', 1)).toMatchObject({
        passed: 0,
        failed: 1,
        results: [{ workflow: 'review-cycle', failureReason }],
      });
      expect(observed).toHaveLength(1);
      expect(await invoke(undefined, 1)).toMatchObject({
        passed: 1,
        failed: 1,
        results: expect.arrayContaining([
          expect.objectContaining({ workflow: 'caller', pass: true }),
          expect.objectContaining({ workflow: 'review-cycle', pass: false, failureReason }),
        ]),
      });
      expect(observed).toEqual([
        ['audit', 'review__fix'],
        ['audit', 'review__fix'],
      ]);
      await unlink(blockFixture);
      await expect(workflowTestCommand(project, 'review-cycle')).rejects.toThrow(
        "No fixtures found for 'review-cycle'"
      );
    });
    expect(result.status, result.output).toBe(0);
  } finally {
    trace.mockRestore();
  }
});

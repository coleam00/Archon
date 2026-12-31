// @archon-test-isolated
/**
 * `trigger fire --rule`: which registered file a pack, a rule and a project name, and the
 * refusals when that is none or several. What a fire of the file does is the other trigger
 * specs' to prove. The whole path from a pack's script is trigger-own-rule.integration.spec.ts.
 */
import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerFolder } from '@archon/core/handlers/clone';
import { getTriggersPath } from '@archon/core/workflows/trigger-files';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { captureStreams } from '../test-support/command';
import {
  NO_RUN,
  noDispatch,
  triggerStoreFixtures,
  writeTriggerProject,
} from '../test-support/trigger-store-fixture';
import { CommandRefused } from '../utils/print-refusal';
import { triggerCommand } from './trigger';

const WORKFLOW =
  "name: portable\ndescription: One optional input\ninputs:\n  a: { default: '' }\nnodes:\n  - id: result\n    bash: echo done\n";

type FireOptions = Parameters<typeof triggerCommand>[3];

const { fireFixture } = triggerStoreFixtures(trackTempRoots());

/** `fireFixture` with a second project, a writer of rule files and a scratch scheduler. */
async function ruleFixture() {
  const fixture = await fireFixture();
  const { host, userId } = fixture;
  const root = dirname(fixture.project);
  const other = join(root, 'other');
  for (const project of [fixture.project, other]) await writeTriggerProject(project, WORKFLOW);
  await registerFolder(host.records.codebases, other, 'other');
  const triggers = getTriggersPath();
  const outside = join(root, 'bindings');
  await mkdir(triggers, { recursive: true });
  await mkdir(outside);

  /** A file as `pack bindings` writes it for `rule` of `pack`, launching in `cwd`. */
  const rule = async (
    name: string,
    [pack, binding]: [string, string],
    cwd: string,
    extra: { directory?: string; runAsUserId?: string; top?: Record<string, unknown> } = {}
  ): Promise<string> => {
    const file = join(extra.directory ?? triggers, `${name}.json`);
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sourceInstanceId: name,
        binding: {
          bindingId: name,
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: extra.runAsUserId ?? userId,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: { cwd, workflowName: 'portable', inputs: {}, isolation: { kind: 'in-place' } },
        },
        pack: { key: pack, repository: 'github.com/acme/widgets', binding },
        ...extra.top,
      })
    );
    return file;
  };

  const runCommand: NativeScheduleOptions['runCommand'] = async () => undefined;
  const schedules: NativeScheduleOptions =
    process.platform === 'win32'
      ? { platform: 'win32', windowsUserId: 'me', runCommand }
      : {
          platform: 'darwin',
          uid: 501,
          launchAgentsDirectory: join(root, 'LaunchAgents'),
          runCommand,
        };

  const fire = async (options: FireOptions, env: NodeJS.ProcessEnv = NO_RUN): Promise<void> => {
    await captureStreams(() =>
      triggerCommand(host, 'fire', [], options, { dispatch: noDispatch, env, schedules })
    );
  };
  const schedule = async (operation: 'install' | 'remove', file: string): Promise<void> => {
    await captureStreams(() =>
      triggerCommand(host, 'schedule', [operation], { binding: file }, { schedules })
    );
  };
  /** What a node of a run in `project` hands its processes; `pack` is the node's own. */
  const nodeIn = async (project: string, pack?: string): Promise<NodeJS.ProcessEnv> => {
    const codebase = await host.records.codebases.findCodebaseByDefaultCwd(project);
    if (!codebase) throw new Error('Expected a registered project');
    const run = await host.deps.store.createWorkflowRun({
      workflow_name: 'starter',
      codebase_id: codebase.id,
      user_message: '',
    });
    return {
      WORKFLOW_ID: run.id,
      ARCHON_NODE_EXECUTION: JSON.stringify({
        runId: run.id,
        path: 'go',
        ...(pack === undefined ? {} : { pack: { key: pack } }),
      }),
    };
  };
  /** The sources recorded so far, oldest first. */
  const sources = async (): Promise<string[]> =>
    (await host.deps.store.listStartReceipts(20)).map(receipt => receipt.sourceInstanceId).sort();
  return { ...fixture, other, outside, rule, fire, schedule, nodeIn, sources };
}

/** The message of the refusal `fire` ends with, which must carry `code`; none is a wrong use. */
async function refusal(fire: Promise<void>, code?: string): Promise<string> {
  const error = await fire.then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  if (!(error instanceof Error)) throw new Error('Expected the fire to be refused');
  expect(error instanceof CommandRefused ? error.refusal.code : undefined, error.message).toBe(
    code
  );
  return error.message;
}

test('the same pack in two projects: a run reaches the rule of its own, --project any', async () => {
  const f = await ruleFixture();
  try {
    await f.rule('here', ['kit', 'sweep'], f.project);
    await f.rule('there', ['kit', 'sweep'], f.other);

    await f.fire({ rule: 'sweep' }, await f.nodeIn(f.project, 'kit'));
    expect(await f.sources()).toEqual(['here']);
    await f.fire({ rule: 'sweep' }, await f.nodeIn(f.other, 'kit'));
    expect(await f.sources()).toEqual(['here', 'there']);
    // A named pack and project win over the calling node's.
    await f.fire(
      { rule: 'kit/sweep', project: 'other' },
      await f.nodeIn(f.project, 'another-pack')
    );
    expect(await f.sources()).toEqual(['here', 'there', 'there']);
    await f.fire({ rule: 'kit/sweep', project: 'portable' });
    expect(await f.sources()).toEqual(['here', 'here', 'there', 'there']);
  } finally {
    f.restore();
  }
});

test('one delivery id starts once, whether the rule is named or its file is', async () => {
  const f = await ruleFixture();
  try {
    const file = await f.rule('here', ['kit', 'sweep'], f.project);
    const named = { rule: 'kit/sweep', project: 'portable', deliveryId: 'd-1' };
    await f.fire({ ...named, input: ['a=1'] });
    await f.fire({ ...named, input: ['a=1'] });
    await f.fire({ binding: file, deliveryId: 'd-1', input: ['a=1'] });
    expect(await f.sources()).toEqual(['here']);
    expect(await refusal(f.fire({ ...named, input: ['a=2'] }), 'delivery_conflict')).toContain(
      "Delivery ID 'd-1' was already used with different inputs"
    );
  } finally {
    f.restore();
  }
});

test('a timer outside the triggers directory is found while it is scheduled, once when it is in both', async () => {
  const f = await ruleFixture();
  try {
    const timer = {
      directory: f.outside,
      top: { schedule: { intervalSeconds: 60, runAtLoad: false } },
    };
    const file = await f.rule('clock', ['kit', 'sweep'], f.project, timer);
    const named = { rule: 'kit/sweep', project: 'portable' };
    expect(await refusal(f.fire(named), 'unknown_rule')).toContain(
      'A timer counts only while it is scheduled'
    );
    await f.schedule('install', file);
    await f.fire(named);
    expect(await f.sources()).toEqual(['clock']);
    const slower = { ...timer.top, schedule: { intervalSeconds: 7200, runAtLoad: false } };
    await f.rule('clock', ['kit', 'sweep'], f.project, { ...timer, top: slower });
    expect(await refusal(f.schedule('install', file), 'schedule_differs')).toContain(
      'archon trigger schedule remove'
    );
    await f.schedule('remove', file);
    await refusal(f.fire(named), 'unknown_rule');

    const registered = await f.rule('kept', ['kit', 'tick'], f.project, { top: timer.top });
    await f.schedule('install', registered);
    await f.fire({ rule: 'kit/tick', project: 'portable' });
    expect(await f.sources()).toEqual(['clock', 'kept']);
  } finally {
    f.restore();
  }
});

test('no rule or several is refused, naming what was found, and records nothing', async () => {
  const f = await ruleFixture();
  try {
    const elsewhere = await f.rule('there', ['kit', 'sweep'], f.other);
    const installed = await f.rule('owned', ['acme.kit', 'go'], f.project);
    const on = (outcome: string) => ({
      top: { on: { runEnded: { workflowName: 'portable', outcome } } },
    });
    const planned = await f.rule('planned', ['kit', 'next'], f.project, on('planned'));
    const blocked = await f.rule('blocked', ['kit', 'next'], f.project, on('blocked'));
    const broken = join(dirname(elsewhere), 'broken.json');
    await writeFile(broken, '{');
    const node = await f.nodeIn(f.project, 'kit');

    // Registered for another project only.
    const missing = await refusal(f.fire({ rule: 'sweep' }, node), 'unknown_rule');
    expect(missing).toContain("rule 'sweep' of pack 'kit' in project '_folder/portable'");
    expect(missing).toContain(`kit/sweep: ${elsewhere}, in ${f.other}`);
    expect(missing).toContain(broken);
    // The folder's key is not guessed to be the installed pack's.
    expect(await refusal(f.fire({ rule: 'go' }, node), 'unknown_rule')).toContain(
      `acme.kit/go: ${installed}`
    );
    const several = await refusal(f.fire({ rule: 'next' }, node), 'rule_ambiguous');
    expect(several).toContain(planned);
    expect(several).toContain(blocked);

    expect(await refusal(f.fire({ rule: 'sweep', project: 'other' }))).toContain(
      'Write <pack>/sweep'
    );
    expect(await refusal(f.fire({ rule: 'sweep' }, await f.nodeIn(f.project)))).toContain(
      'Write <pack>/sweep'
    );
    expect(await refusal(f.fire({ rule: 'kit/sweep' }))).toContain('--rule needs --project');
    expect(
      await refusal(f.fire({ rule: 'kit/sweep', project: 'nope' }), 'unknown_project')
    ).toContain("No project matches 'nope'");
    expect(await f.sources()).toEqual([]);
  } finally {
    f.restore();
  }
});

test('a rule fired by name is held to what a fire of its file is', async () => {
  const f = await ruleFixture();
  try {
    await f.rule('stranger', ['kit', 'stranger'], f.project, { runAsUserId: 'nobody' });
    await f.rule('mapped', ['kit', 'mapped'], f.project, {
      top: { item: { field: 'number', prefix: 'issue-' } },
    });
    const node = await f.nodeIn(f.project, 'kit');
    expect(await refusal(f.fire({ rule: 'stranger' }, node), 'fire_refused')).toContain(
      'unknown run-as user'
    );
    expect(await refusal(f.fire({ rule: 'mapped' }, node), 'fire_refused')).toContain(
      'names its item from'
    );
    expect(await f.sources()).toEqual([]);
  } finally {
    f.restore();
  }
});

test('--config beside --rule is a run config layer, and flags that contradict are refused', async () => {
  const f = await ruleFixture();
  try {
    const file = await f.rule('here', ['kit', 'sweep'], f.project);
    const named = { rule: 'kit/sweep', project: 'portable' };
    const layer = join(f.outside, 'layer.yaml');
    await writeFile(layer, 'env:\n  A: b\n');
    // The fixture's file store records the start and refuses to prepare one with a config layer.
    await refusal(f.fire({ ...named, config: layer }), 'refused');
    const [receipt] = await f.host.deps.store.listStartReceipts(1);
    const stored = await f.host.deps.store.getStartReceipt(receipt?.id ?? '');
    expect(stored?.bindings[0]?.intent?.startOverrides).toEqual({ config: { path: layer } });

    for (const [options, message] of [
      [{ ...named, binding: file }, 'mutually exclusive'],
      [{ binding: file, project: 'portable' }, '--project says where --rule is registered'],
      ...['', '/sweep', 'kit/', 'a/b/c'].map(
        rule => [{ rule }, '--rule must be <rule> or <pack>/<rule>'] as const
      ),
    ] as const)
      expect(await refusal(f.fire(options))).toContain(message);
  } finally {
    f.restore();
  }
});

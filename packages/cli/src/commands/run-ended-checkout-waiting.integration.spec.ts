// @archon-test-isolated
/**
 * A stage a wait's event wakes works on the checkout the waiting run left, through a wake
 * binding with `checkout: "waiting-run"`. Real git and SQLite; every command and every
 * start it hands off run in this process.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  acceptWake,
  answerTheAsk,
  BUILD_FOR,
  HOST_PACK,
  host,
  makeFixture,
  metadata,
  settledRuns,
  startAskBuild,
  writeTrigger,
} from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();

describe('a stage woken by a wait, on the checkout the waiting run left', () => {
  test("a check at the waited commit starts the stage again with the waiting run's inputs, the item's answers and its checkout", async () => {
    const fixture = await makeFixture(track, 'wake', `printf '{"outcome": "pass"}'`);
    const pack = join(fixture.repo, '.archon', 'workflows', 'factory');
    mkdirSync(join(pack, '.pack'), { recursive: true });
    writeFileSync(join(pack, '.pack', 'pack.yaml'), HOST_PACK);
    for (const [name, body] of [
      ['build-for', BUILD_FOR],
      ['host', host(fixture.root)],
    ] as const) {
      mkdirSync(join(pack, name), { recursive: true });
      writeFileSync(join(pack, name, `${name}.yaml`), body);
    }
    fixture.git('add', '.');
    fixture.git('commit', '-qm', 'factory pack');
    fixture.git('push', '-q', 'origin', 'main');
    // The run-ended start the host stage first gets, with its inputs and the build's checkout.
    fixture.bind('host-after-build', 'build-for', 'built', 'host');
    writeTrigger(fixture, 'host-after-build', {
      runEnded: {
        workflowName: 'build-for',
        outcome: 'built',
        checkout: 'ended-run',
        inputs: { land_on: { input: 'land_on' }, answers: { item: 'answers' } },
      },
    });

    // An answer on the item, then the build the host stage follows.
    await startAskBuild(fixture);
    await answerTheAsk(fixture);
    // The item, now recorded, lands on its own branch: the build and host read from there.
    const read = await fixture.cli(route.runs, ['workflow', 'runs', '--item', 'issue-1', '--json']);
    const { projectKey } = (JSON.parse(read.stdout) as { item: { projectKey: string } }).item;
    const landing = await fixture.cli(route.landing, [
      'landing',
      'record',
      '--project',
      projectKey,
      '--item',
      'issue-1',
      '--branch',
      'landing',
      '--from',
      'origin/main',
    ]);
    if (landing.exitCode !== 0) throw new Error(landing.stderr || landing.stdout);

    const built = await fixture.cli(route.run, [
      'workflow',
      'run',
      'build-for',
      '--item',
      'issue-1',
      '--input',
      'land_on=dev',
    ]);
    if (built.exitCode !== 0) throw new Error(built.stderr || built.stdout);
    const [, build, waiting] = await settledRuns(fixture, 3);
    expect(waiting?.workflow_name).toBe('host');
    // Its pack's wake takes the checkout, so its completion recorded the one it worked on:
    // the build's branch, in the build's worktree.
    const { handoff, worktree } = metadata(waiting).asks_checkout as {
      handoff: { runId: string; branch: string; commit: string };
      worktree: string;
    };
    expect(worktree).toBe(build?.working_path ?? '');
    expect(fixture.git('log', '-1', '--format=%s', handoff.commit)).toBe('built');

    // The project's default branch drops `land_on` from `host` while the item waits. The
    // waiting run's own definitions still declare it, and they are what the check reads.
    writeFileSync(
      join(pack, 'host', 'host.yaml'),
      host(fixture.root).replace('  land_on: { required: true }\n', '')
    );
    fixture.git('commit', '-qam', 'host drops land_on on main');
    fixture.git('push', '-q', 'origin', 'main');

    // A hand-edited binding that reads an input `host` does not declare is refused when its
    // event arrives, naming the binding and the input, and the wait stays open.
    await acceptWake(fixture, handoff.commit, 'undeclared_base');
    const listed = JSON.parse((await fixture.cli(route.trigger, ['trigger', 'list'])).stdout) as {
      outcome: string;
      reason: string | null;
    }[];
    const refused = listed.find(receipt => receipt.reason?.includes('undeclared_base'));
    expect(refused?.outcome).toBe('unmatched');
    expect(refused?.reason).toContain(
      "binding 'checks-done': input 'land_on' reads 'undeclared_base', which 'host' does not declare"
    );
    expect(
      fixture.rows<{ closed_as: string | null }>('SELECT closed_as FROM remote_agent_item_waits')
    ).toEqual([{ closed_as: null }]);

    // A completed check at that commit, as the GitHub source plugin hands it to the store.
    await acceptWake(fixture, handoff.commit);
    await fixture.cli(route.trigger, ['trigger', 'drain', '--host', 'factory-host']);
    const all = await settledRuns(fixture, 4);
    const woken = all[3];
    expect([woken?.workflow_name, woken?.status]).toEqual(['host', 'completed']);
    const given = metadata(woken).inputs_values ?? metadata(woken).inputs;
    expect(given).toMatchObject({
      land_on: 'dev',
      answers: [
        expect.objectContaining({
          question: 'Keep going?',
          closedAs: 'answered',
          option: expect.objectContaining({ id: 'go' }),
          workflowName: 'ask-build',
        }),
      ],
    });
    // On the branch the build left, at the commit the waiting run ended on.
    expect(metadata(woken).checkout_handoff).toMatchObject({
      runId: handoff.runId,
      branch: handoff.branch,
      commit: handoff.commit,
    });
    expect(woken?.working_path).toBe(build?.working_path);
  });
});

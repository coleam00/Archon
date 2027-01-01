// @archon-test-isolated
/**
 * A top-level run records where its workflow was discovered, and telemetry names a bundled
 * workflow but never one of the operator's own. Each start runs through the real CLI route and
 * executor on real SQLite; the events are collected here and never sent.
 */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as archonPaths from '@archon/paths';
import {
  workflowInvokedEventProperties,
  workflowTerminalEventProperties,
} from '@archon/paths/telemetry-events';
import { trackTempRoots } from '@archon/paths/test-utils';
import { readBundleIndex } from '../../../workflows/src/defaults/bundle-inventory';
import { route } from '../test-support/cli-route';
import { type Fixture, makeFixture, runOf } from '../test-support/run-ended-fixture';

const track = trackTempRoots();
afterEach(() => mock.restore());

const workflowOf = (name: string, node = 'bash: echo done'): string => `name: ${name}
description: Do one thing.
mutates_checkout: false
nodes:
  - id: work
    ${node}
`;

/** A fixture with a bundle of its own, whose one workflow is `shipped`, and the events it reports. */
async function originFixture(label: string) {
  const fixture = await makeFixture(track, label);
  // Discovery refuses a bundle that lacks an indexed pack's directory.
  const bundle = join(fixture.root, 'bundle');
  const packs = await readBundleIndex();
  for (const pack of packs) mkdirSync(join(bundle, pack), { recursive: true });
  const shipped = join(bundle, packs[0] ?? '', 'shipped');
  mkdirSync(shipped);

  const events: Record<string, unknown>[] = [];
  // Telemetry is on only while both captures are replaced, so nothing can be sent.
  spyOn(archonPaths, 'captureWorkflowInvoked').mockImplementation(props => {
    events.push({ event: 'start', ...workflowInvokedEventProperties(props) });
  });
  spyOn(archonPaths, 'captureWorkflowTerminal').mockImplementation(props => {
    events.push({ event: 'end', ...workflowTerminalEventProperties(props) });
  });
  spyOn(archonPaths, 'isTelemetryDisabled').mockReturnValue(false);
  spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(bundle);
  return { fixture, events, shippedFile: join(shipped, 'shipped.yaml') };
}

const newestRun = (fixture: Fixture) =>
  fixture.rows<{ workflow: string; status: string; source: string | null }>(
    `SELECT workflow_name AS workflow, status, json_extract(metadata, '$.dispatch.source') AS source
       FROM remote_agent_workflow_runs ORDER BY rowid DESC LIMIT 1`
  )[0];

test('a run started by the CLI or a trigger records its workflow source, and telemetry reports it', async () => {
  const { fixture, events, shippedFile } = await originFixture('workflow-origin');
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'workflows', 'private-name.yaml'),
    workflowOf('private-name')
  );
  for (const { name, source, reported } of [
    { name: 'shipped', source: 'bundled', reported: 'shipped' },
    { name: 'private-name', source: 'project', reported: 'custom' },
  ]) {
    const starts = {
      cli: () => fixture.cli(route.run, runOf(name)),
      trigger: () =>
        fixture.cli(route.trigger, [
          ...['trigger', 'fire', '--binding', fixture.fireConfig(name, name, name)],
        ]),
    };
    for (const [startedBy, start] of Object.entries(starts)) {
      writeFileSync(shippedFile, workflowOf('shipped'));
      events.length = 0;
      await start();
      // The run must read its source from the copy it froze, not from the live bundle.
      rmSync(shippedFile);
      await fixture.settle();

      expect(newestRun(fixture), startedBy).toEqual({
        workflow: name,
        status: 'completed',
        source,
      });
      const wire = { workflow_name: reported, workflow_source: source };
      expect(events, startedBy).toMatchObject([
        { event: 'start', ...wire },
        { event: 'end', ...wire },
      ]);
    }
  }
});

test('a run that fails before the engine claims it still reports its workflow source', async () => {
  const { fixture, events, shippedFile } = await originFixture('origin-unclaimed');
  writeFileSync(shippedFile, workflowOf('shipped', 'prompt: Judge.\n    provider: claude'));
  const signedOut = {
    CLAUDE_CONFIG_DIR: join(fixture.root, 'no-claude-sign-in'),
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_API_KEY: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '',
    CLAUDE_CODE_USE_VERTEX: '',
  };
  await fixture.cli(route.run, runOf('shipped'), signedOut);
  await fixture.settleOutputs(signedOut);

  expect(newestRun(fixture)).toEqual({ workflow: 'shipped', status: 'failed', source: 'bundled' });
  expect(events).toMatchObject([
    { event: 'end', workflow_name: 'shipped', workflow_source: 'bundled' },
  ]);
});

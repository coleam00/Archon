// @archon-test-isolated
/**
 * A top-level run records where its workflow was discovered, and telemetry names a bundled
 * workflow but never one of the operator's own. Each start runs through the real CLI route and
 * executor on real SQLite; the events are collected here and never sent.
 */
import { expect, spyOn, test } from 'bun:test';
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
import { makeFixture, runOf } from '../test-support/run-ended-fixture';

const track = trackTempRoots();

const minimalWorkflow = (name: string): string => `name: ${name}
description: Do one thing.
mutates_checkout: false
nodes:
  - id: work
    bash: echo done
`;

test('a run started by the CLI or a trigger records its workflow source, and telemetry reports it', async () => {
  const fixture = await makeFixture(track, 'workflow-origin');
  writeFileSync(
    join(fixture.projectRoot, '.archon', 'workflows', 'private-name.yaml'),
    minimalWorkflow('private-name')
  );

  // A bundle of this test's own. Discovery refuses one that lacks an indexed pack's directory.
  const bundle = join(fixture.root, 'bundle');
  const packs = await readBundleIndex();
  for (const pack of packs) mkdirSync(join(bundle, pack, 'shipped'), { recursive: true });
  const shippedFile = join(bundle, packs[0] ?? '', 'shipped', 'shipped.yaml');

  const events: Record<string, unknown>[] = [];
  // Telemetry is on only while both captures are replaced, so nothing can be sent.
  const spies = [
    spyOn(archonPaths, 'captureWorkflowInvoked').mockImplementation(props => {
      events.push({ event: 'start', ...workflowInvokedEventProperties(props) });
    }),
    spyOn(archonPaths, 'captureWorkflowTerminal').mockImplementation(props => {
      events.push({ event: 'end', ...workflowTerminalEventProperties(props) });
    }),
    spyOn(archonPaths, 'isTelemetryDisabled').mockReturnValue(false),
    spyOn(archonPaths, 'getBundledWorkflowsPath').mockReturnValue(bundle),
  ];
  try {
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
        writeFileSync(shippedFile, minimalWorkflow('shipped'));
        events.length = 0;
        await start();
        // The run must read its source from the copy it froze, not from the live bundle.
        rmSync(shippedFile);
        await fixture.settle();

        const [run] = fixture.rows<{ workflow: string; source: string | null }>(
          `SELECT workflow_name AS workflow, json_extract(metadata, '$.dispatch.source') AS source
             FROM remote_agent_workflow_runs ORDER BY rowid DESC LIMIT 1`
        );
        expect(run, startedBy).toEqual({ workflow: name, source });
        const wire = { workflow_name: reported, workflow_source: source };
        expect(events, startedBy).toMatchObject([
          { event: 'start', ...wire },
          { event: 'end', ...wire },
        ]);
      }
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

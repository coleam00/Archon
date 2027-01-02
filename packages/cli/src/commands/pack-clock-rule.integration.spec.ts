// @archon-test-isolated
/**
 * A clock rule a pack declares, from `pack bindings --apply` to the end of its run: the operator
 * moves it to another time, and on a day off the workflow ends by itself and asks nobody. A real
 * SQLite store; every command and the run are in this process.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startOwedClockTimes } from '@archon/core/workflows/clock-pass';
import { minutesPastEight } from '@archon/core/workflows/clock-rules.test-fixture';
import { getTriggersPath, readWatchedBindings } from '@archon/core/workflows/trigger-files';
import { captureCli } from '../test-support/command';
import {
  drain,
  inProcess,
  readRows,
  registerTriggerScratch,
  seedUser,
  tempRoots,
} from '../test-support/trigger-scratch';
import { NO_BUNDLED_DEFAULTS } from '../test-support/trigger-store-fixture';

registerTriggerScratch();

const PACK = `bindings:
  daily-report:
    workflow: daily-report
    resource: report
    overlap: queue
    isolation: { kind: in-place }
    clock: { at: "08:00", days: daily, input: scheduled_for }
`;
const WORKFLOW = `name: daily-report
description: Report each morning, but not on a day off.
inputs:
  scheduled_for: { required: true }
nodes:
  - id: day
    bash: |
      if grep -qx "\${INPUTS_SCHEDULED_FOR%%T*}" "$PACK_DIR/.shared/holidays.txt"
      then echo '{"off":true}'; else echo '{"off":false}'; fi
    output_format:
      type: object
      properties: { off: { type: boolean } }
      required: [off]
  - id: report
    depends_on: [day]
    when: $day.output.off == 'false'
    bash: echo "report for $INPUTS_SCHEDULED_FOR"
`;

for (const dayOff of [false, true])
  test(`a pack's rule starts at the time the operator set, ${dayOff ? 'and a day off ends it without a question' : 'and the run gets that time'}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-pack-clock-')));
    tempRoots.push(root);
    const archonHome = join(root, 'home');
    const project = join(root, 'project');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), text);
    };
    // Two mornings from now at 07:40: after the operator's time, before the pack's own.
    const now = minutesPastEight(2, -20);
    const today = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' });
    write('.archon/config.yaml', NO_BUNDLED_DEFAULTS);
    write('.archon/workflows/office/.pack/pack.yaml', PACK);
    write('.archon/workflows/office/.shared/holidays.txt', dayOff ? `${today}\n` : '1999-12-31\n');
    write('.archon/workflows/office/daily-report/daily-report.yaml', WORKFLOW);
    const user = await seedUser(archonHome);
    const cli = async (...args: string[]) => {
      const result = await captureCli([...args, '--cwd', project], { ARCHON_HOME: archonHome });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    await cli('project', 'add', '--path', project, '--folder');
    const applied = JSON.parse(
      await cli(
        ...['pack', 'bindings', 'office', '--repo', 'git.example.com/acme/office'],
        ...['--run-as', user, '--host', 'office-host', '--out', join(root, 'out')],
        ...['--time-zone', 'Europe/Stockholm', '--apply', '--json']
      )
    );
    await cli('trigger', 'set', applied.applied.clocks[0].bindingId, '--at', '07:30');

    await inProcess(archonHome, async host => {
      const { clock } = await readWatchedBindings(getTriggersPath());
      const { started, failures } = await startOwedClockTimes(host, () => true, clock, now);
      expect(failures).toEqual([]);
      expect(started.map(({ scheduledFor }) => scheduledFor)).toEqual([
        expect.stringContaining(`${today}T07:30:00`),
      ]);
      await drain(host, 'office-host');
    });

    const [run, ...others] = readRows<{ id: string; status: string }>(
      archonHome,
      'SELECT id, status FROM remote_agent_workflow_runs'
    );
    expect([run?.status, others]).toEqual(['completed', []]);
    const nodes = readRows<{ step_name: string; event_type: string; data: string }>(
      archonHome,
      "SELECT step_name, event_type, data FROM remote_agent_workflow_events WHERE step_name = 'report'"
    );
    const ended = nodes.map(({ event_type }) => event_type);
    if (dayOff) {
      expect(ended).toContain('node_skipped');
      const attention = await cli('workflow', 'attention', '--json');
      expect(attention).not.toContain(run?.id);
    } else {
      expect(ended).toContain('node_completed');
      expect(JSON.stringify(nodes)).toContain(`report for ${today}T07:30:00`);
    }
  }, 30_000);

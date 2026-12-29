import { expect, test } from 'bun:test';
import { attentionItemWithoutRunLines } from './attention-text';
import { overdueClockItems } from './overdue-clock-item';

const rule = {
  bindingId: 'weekday-report',
  sourceInstanceId: 'weekday-report',
  file: '/t/weekday-report.json',
  workflow: 'report',
  hostId: 'here',
  scheduledFor: '2026-12-29T08:00:00+01:00',
  timeZone: 'Europe/Stockholm',
};
const linesWhen = async (watched: boolean) => {
  const [item] = await overdueClockItems([rule], {
    watched: async () => watched,
    startWith: async () => ['archon workflow wake schedule install', 'archon serve'],
  });
  if (item === undefined) throw new Error('Expected the item');
  return { item, lines: attentionItemWithoutRunLines(item) };
};

test('an overdue clock time names its time and zone, and what starts it when nothing runs', async () => {
  const { item, lines } = await linesWhen(false);
  expect(item.pausedAt).toBe('2026-12-29T07:00:00.000Z');
  expect(lines).toEqual([
    'weekday-report: 08:00 (Europe/Stockholm) on 2026-12-29 has not started',
    'nothing that starts clock times runs. Start it: archon workflow wake schedule install, or archon serve',
  ]);
});

test('while a watcher runs, it says how to find what keeps the time from starting', async () => {
  const { lines } = await linesWhen(true);
  expect(lines.join('\n')).toContain('archon trigger check');
  expect(lines.join('\n')).not.toContain('nothing that starts clock times runs');
});

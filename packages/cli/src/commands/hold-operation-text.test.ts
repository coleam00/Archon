import { expect, test } from 'bun:test';
import { HOLD_OPERATION_TEXT } from './hold-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();
const hold = {
  id: 'install',
  target: { scope: 'install' as const },
  setBy: 'operator',
  setAt: '2026-12-14T00:00:00.000Z',
  reason: null,
  setId: 'set-1',
  until: null,
};

test('a withdrawal says drained only of the hosts whose drain ran, and names the retry for one that failed', async () => {
  const text = await HOLD_OPERATION_TEXT['holdWithdraw'].text(
    {
      withdrawn: 'hold',
      hold,
      setByOther: true,
      allows: [],
      stillHeld: [],
      waitingHosts: ['ran', 'failed', 'other'],
      drainedHosts: ['ran'],
      retryingStarts: [],
      refusedStarts: [
        {
          startId: 'start-1',
          receiptId: 'r-1',
          bindingId: 'timer',
          hostId: 'failed',
          workflow: 'hello',
          itemKey: null,
          reason: 'launch_preparation_failed',
          reasonText: 'gone.',
          retryable: true,
          lines: ['the start of hello was refused: gone.', 'start it again: retry r-1'],
        },
      ],
      failures: [{ hostId: 'failed', error: 'the executor did not start.' }],
      undrainedHosts: ['other'],
    },
    store
  );
  const lines = text.split('\n');
  expect(lines[0]).toStartWith('Withdrew ');
  expect(lines[1]).toBe('It was set by operator, not by you.');
  expect(lines).toContain('Drained host(s) ran.');
  expect(lines.filter(line => line.includes('Drained'))).toHaveLength(1);
  expect(text).toContain('archon trigger drain --host failed\n');
  // A refused start says what starts it again; the drain is the failed host's alone.
  expect(text).toContain(
    'The hold is withdrawn, but the start of hello was refused: gone.\n  start it again: retry r-1\n'
  );
  expect(text.match(/trigger drain --host failed/g)).toHaveLength(1);
  // An error that ends its own sentence gets no second full stop.
  expect(text).not.toContain('..');
  expect(text).toContain('the executor did not start');
  // An undrained host is another machine's.
  expect(lines.find(line => line.includes('other'))).toContain('which this install does not drain');
});

test("a withdrawal whose drain could not run says so, and does not call its waiting hosts another machine's", async () => {
  const text = await HOLD_OPERATION_TEXT['holdWithdraw'].text(
    {
      withdrawn: 'hold',
      hold,
      setByOther: false,
      allows: [],
      stillHeld: [],
      waitingHosts: ['own'],
      drainedHosts: [],
      refusedStarts: [],
      retryingStarts: [],
      failures: [{ notRun: true, error: 'the settings conflict.' }],
      undrainedHosts: ['own'],
    },
    store
  );
  expect(text.split('\n').slice(1)).toEqual([
    'The hold is withdrawn, but the drain after it could not run, so no waiting start was drained. Once its cause is fixed, run archon trigger drain --host <host> for each host archon trigger whoami lists under triggerHost.',
    '  The cause: the settings conflict.',
    'Work waits on host(s) own.',
  ]);
});

test('removing an allow whose drain could not run says the allow is removed, not the hold', async () => {
  const item = {
    scope: 'item' as const,
    item: { id: 'item-1', projectKey: 'repo', key: 'other', title: null },
    project: null,
  };
  const text = await HOLD_OPERATION_TEXT['holdWithdraw'].text(
    {
      withdrawn: 'allow',
      allows: [
        {
          target: item,
          excepts: hold,
          setBy: 'operator',
          setAt: '2026-12-14T00:00:00.000Z',
          reason: null,
        },
      ],
      stillHeld: [],
      waitingHosts: [],
      drainedHosts: [],
      refusedStarts: [],
      retryingStarts: [],
      failures: [{ notRun: true, error: 'the settings conflict.' }],
      undrainedHosts: [],
    },
    store
  );
  expect(text).toStartWith('Removed the allow: ');
  expect(text).toContain('The allow is removed, but the drain after it could not run');
  expect(text).not.toContain('The hold is withdrawn');
});

test('hold list names the project of each item hold so equal item keys read apart', async () => {
  const holds = ['alpha', 'beta'].map((projectKey, index) => ({
    id: `hold-${String(index)}`,
    target: {
      scope: 'item' as const,
      item: { id: `item-${String(index)}`, projectKey, key: 'WO-1', title: null },
      // Only the second project is still registered, under a new name.
      project: index === 0 ? null : { id: 'cb-beta', name: 'renamed' },
    },
    setBy: 'operator',
    setAt: '2026-12-14T00:00:00.000Z',
    reason: null,
    setId: null,
    until: null,
  }));

  const text = await HOLD_OPERATION_TEXT['holdList'].text({ holds, allows: [] }, store);

  expect(text).toContain('the hold on item WO-1 in project alpha');
  expect(text).toContain('the hold on item WO-1 in project renamed');

  const renamed = holds.at(1);
  if (!renamed) throw new Error('No hold');
  expect(
    await HOLD_OPERATION_TEXT['holdSet'].text({ hold: renamed, alreadySet: false }, store)
  ).toContain('archon hold withdraw --project cb-beta --item WO-1');
});

test('hold list names each set id, which hold withdraw --set-id takes', async () => {
  const text = await HOLD_OPERATION_TEXT['holdList'].text({ holds: [hold], allows: [] }, store);
  expect(text).toEndWith(', set set-1');
});

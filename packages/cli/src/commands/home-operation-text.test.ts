import { expect, test } from 'bun:test';
import { HOME_OPERATION_TEXT } from './home-operation-text';
import { operationTextStore } from '../test-support/operation-text-store';

const store = operationTextStore();

test('a restore names each live run, how to see the paused ones, who set the hold and where the replaced files are', async () => {
  const text = await HOME_OPERATION_TEXT.backupRestore.text(
    {
      backup: '/backups/one',
      takenAt: '2026-12-28T21:39:22.000Z',
      fromHome: '/home/old',
      database: { quickCheck: 'ok', bytes: 2048 },
      files: [],
      external: [],
      replaced: '/home/new/restores/now/replaced',
      restoredStore: {
        hold: { setBy: 'alice', setAt: '2026-12-28T21:00:00.000Z' },
        runs: { live: ['run-a', 'run-b'], paused: 3 },
      },
    },
    store
  );
  expect(text).toContain('archon workflow abandon --run run-a');
  expect(text).toContain('archon workflow abandon --run run-b');
  // The result does not say why a run is paused, so the text claims no cause and names how to see them.
  expect(text).toContain('3 paused');
  expect(text).toContain('archon workflow status --all');
  expect(text).toContain('alice');
  expect(text).toContain('archon hold withdraw --install');
  expect(text).toContain('/home/new/restores/now/replaced');
});

test('a backup that could not copy a file says it is incomplete, with the file and why', async () => {
  const text = await HOME_OPERATION_TEXT.backupCreate.text(
    {
      path: '/backups/one',
      takenAt: '2026-12-28T21:39:22.000Z',
      database: { quickCheck: 'ok', bytes: 2048 },
      files: [],
      unclassified: [],
      notHeld: [{ name: 'old', path: '/home/old.yaml', reason: 'it was not moved' }],
    },
    store
  );
  expect(text).toContain('incomplete');
  expect(text).toContain('/home/old.yaml');
  expect(text).toContain('it was not moved');
});

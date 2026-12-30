// @archon-test-isolated
// @archon-test-scheduled
// Twenty processes that each start the CLI at least twice take half a minute or more, and only
// separate processes prove that their changes all arrive.
import { test } from 'bun:test';
import { assertStateUpdateRace } from '../test-support/state-update-race';

test('twenty concurrent state.update calls all arrive on SQLite', async () => {
  await assertStateUpdateRace('');
}, 300_000);

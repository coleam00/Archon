import { afterEach, expect, test } from 'bun:test';
import { readActorAiPrefs } from './execution-user-ai-prefs';

const priorUserId = process.env.ARCHON_USER_ID;
afterEach(() => {
  if (priorUserId === undefined) delete process.env.ARCHON_USER_ID;
  else process.env.ARCHON_USER_ID = priorUserId;
});

test('the operator has the preferences of the user a CLI start runs as, on every surface', async () => {
  process.env.ARCHON_USER_ID = 'ops';
  const stored = { defaultAssistant: 'codex' };
  const user = { id: 'user-1' } as never;
  const prefs = await readActorAiPrefs(
    {
      users: {
        findUserByPlatformIdentity: async (platform, id) =>
          platform === 'cli' && id === 'ops' ? user : null,
      },
      getUserAiPrefs: async id => (id === 'user-1' ? stored : {}),
    },
    { kind: 'operator' }
  );
  expect(prefs).toEqual(stored);
});

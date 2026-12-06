import { expect, test } from 'bun:test';
import { validateCommand } from '@archon/paths/plugin-process';
import { forgePluginCommandSchema } from './plugin-config';

test('config refuses a plugin command with the rule the spawn path applies', () => {
  for (const command of ['relative/archon-forge-x', '/opt/archon-forge-x.cmd']) {
    const parsed = forgePluginCommandSchema.safeParse({ plugin: 'x', command });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe(validateCommand(command));
  }
});

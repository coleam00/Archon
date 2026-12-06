import { expect, test } from 'bun:test';
import { validateCommand } from '@archon/paths/plugin-process';
import { forgePluginConfigSchema } from './plugin-config';

test('config refuses a plugin or host command with the rule the spawn path applies', () => {
  for (const command of ['relative/archon-forge-x', '/opt/archon-forge-x.cmd']) {
    for (const config of [
      { plugins: [{ plugin: 'x', command }] },
      { hosts: { 'forge.example': { plugin: 'x', command } } },
    ]) {
      const parsed = forgePluginConfigSchema.safeParse(config);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe(validateCommand(command));
    }
  }
});

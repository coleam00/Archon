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

test('config refuses a plugin name outside the plugin name rule in every entry', () => {
  for (const plugin of ['bad_name', 'Test']) {
    for (const config of [
      { plugins: [{ plugin, command: '/opt/archon-forge-x' }] },
      { hosts: { 'forge.example': plugin } },
      { hosts: { 'forge.example': { plugin } } },
    ]) {
      expect(forgePluginConfigSchema.safeParse(config).success).toBe(false);
    }
  }
  expect(forgePluginConfigSchema.safeParse({ hosts: { 'forge.example': 'x-1' } }).success).toBe(
    true
  );
});

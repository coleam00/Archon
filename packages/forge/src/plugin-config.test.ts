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

test('config refuses a host key no remote can match, and keeps every form one can', () => {
  const parse = (key: string) => forgePluginConfigSchema.safeParse({ hosts: { [key]: 'x' } });
  for (const key of ['forge.example/git', 'forge.example/', 'https://forge.example']) {
    const { error } = parse(key);
    expect(error?.issues.map(issue => issue.path)).toEqual([['hosts', key]]);
  }
  // A pasted clone URL can carry a token, which the refusal must not repeat.
  expect(JSON.stringify(parse('https://me:s3cret@forge.example/a/b').error?.issues)).not.toContain(
    's3cret'
  );
  for (const key of [
    'forge.example',
    'Forge.Example:8443',
    'forge.example:443',
    '[::1]:3000',
    'work_alias',
  ])
    expect([key, parse(key).success]).toEqual([key, true]);
});

test('config checks a plugin name with the plugin name rule in every entry', () => {
  // An absolute `.exe` command passes the command rule on every platform, so a refusal below
  // can only come from the name.
  const entries = (plugin: string): object[] => [
    { plugins: [{ plugin, command: '/opt/archon-forge-x.exe' }] },
    { hosts: { 'forge.example': plugin } },
    { hosts: { 'forge.example': { plugin } } },
  ];
  for (const config of entries('x-1'))
    expect([config, forgePluginConfigSchema.safeParse(config).success]).toEqual([config, true]);
  for (const plugin of ['bad_name', 'Test'])
    for (const config of entries(plugin))
      expect([config, forgePluginConfigSchema.safeParse(config).success]).toEqual([config, false]);
});

import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as hostProviders from '@archon/core/providers/register-host-providers';
import { removeTempTree } from '@archon/paths/test-utils';
import { inputChange, watchedInputs } from '../commands/wake-job';
import { registerProviders } from './route-loader';

test('a plugin replaced while this process registers its providers counts as changed since', async () => {
  const home = mkdtempSync(join(tmpdir(), 'archon-route-loader-'));
  const savedHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = home;
  const plugin = join(home, 'plugins', 'installed', 'acme', 'repo');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'receipt.json'), 'old');
  const register = spyOn(hostProviders, 'registerHostProviders').mockImplementation(async () => {
    writeFileSync(join(plugin, 'receipt.json'), 'the new version');
  });
  try {
    await registerProviders();
    expect(inputChange(watchedInputs(true))?.stop).toBe('plugins_changed');
  } finally {
    register.mockRestore();
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
    await removeTempTree(home);
  }
});

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { delimiter } from 'node:path';
import { installArchonCliShim } from '@archon/paths/cli-command';
import { envPath } from '@archon/paths/env-path';
import { hostCliEnvironment } from './exec-environment';

const host = { kind: 'host' } as const;

describe('hostCliEnvironment', () => {
  const command = ['/opt/archon/bin/archon'];
  let saved: { cli: string | undefined; path: string | undefined };
  beforeEach(() => {
    saved = { cli: process.env.ARCHON_CLI_COMMAND, path: process.env.PATH };
    process.env.ARCHON_CLI_COMMAND = JSON.stringify(command);
  });
  afterEach(() => {
    if (saved.cli === undefined) delete process.env.ARCHON_CLI_COMMAND;
    else process.env.ARCHON_CLI_COMMAND = saved.cli;
    process.env.PATH = saved.path;
  });

  it('gives a container an empty command and no PATH', () => {
    expect(hostCliEnvironment({ kind: 'container', containerId: 'c' }, { PATH: '/x' })).toEqual({
      ARCHON_CLI_COMMAND: '',
    });
  });

  it("puts the engine's archon shim before the node's PATH, which wins over the process's", () => {
    process.env.PATH = '/process/bin';
    const shim = installArchonCliShim(command);
    expect(hostCliEnvironment(host, { PATH: '/project/bin' })).toEqual({
      ARCHON_CLI_COMMAND: JSON.stringify(command),
      ARCHON_HOME: process.env.ARCHON_HOME ?? '',
      PATH: shim + delimiter + '/project/bin',
    });
    // With no node PATH, the process's own is used, under the key the process spells it with
    // (`Path` on Windows), so read it by whichever key that is.
    expect(envPath(hostCliEnvironment(host, {}))).toBe(shim + delimiter + '/process/bin');
  });

  it('writes PATH back under the key the env spells it with', () => {
    delete process.env.PATH;
    const env = hostCliEnvironment(host, { Path: 'C:\\bin' });
    expect(env.Path).toBe(installArchonCliShim(command) + delimiter + 'C:\\bin');
    expect(env).not.toHaveProperty('PATH');
  });

  it('gives a node with no search path the shim directory alone', () => {
    delete process.env.PATH;
    expect(hostCliEnvironment(host, {})).toEqual({
      ARCHON_CLI_COMMAND: JSON.stringify(command),
      ARCHON_HOME: process.env.ARCHON_HOME ?? '',
      PATH: installArchonCliShim(command),
    });
  });

  it('does not stack the shim on a PATH that already starts with it', () => {
    const shim = installArchonCliShim(command);
    const base = shim + delimiter + '/project/bin';
    expect(hostCliEnvironment(host, { PATH: base }).PATH).toBe(base);
  });

  it('gives no shim when the host published no usable command', () => {
    delete process.env.ARCHON_CLI_COMMAND;
    const home = process.env.ARCHON_HOME ?? '';
    expect(hostCliEnvironment(host, { PATH: '/x' })).toEqual({
      ARCHON_CLI_COMMAND: '',
      ARCHON_HOME: home,
    });
    process.env.ARCHON_CLI_COMMAND = 'not json';
    expect(hostCliEnvironment(host, { PATH: '/x' })).toEqual({
      ARCHON_CLI_COMMAND: 'not json',
      ARCHON_HOME: home,
    });
  });
});

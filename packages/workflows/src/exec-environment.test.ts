import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { delimiter } from 'node:path';
import { installArchonCliShim } from '@archon/paths/cli-command';
import { envPath } from '@archon/paths/env-path';
import {
  buildAiNodeEnvironment,
  hostCliEnvironment,
  type NodeExecutionIdentity,
} from './exec-environment';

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

  it('gives a container an empty command, no PATH, and telemetry off', () => {
    expect(hostCliEnvironment({ kind: 'container', containerId: 'c' }, { PATH: '/x' })).toEqual({
      ARCHON_CLI_COMMAND: '',
      ARCHON_TELEMETRY_PARENT_OFF: '1',
    });
  });

  it("puts the engine's archon shim before the node's PATH, which wins over the process's", () => {
    process.env.PATH = '/process/bin';
    const shim = installArchonCliShim(command);
    expect(hostCliEnvironment(host, { PATH: '/project/bin' })).toEqual({
      ARCHON_CLI_COMMAND: JSON.stringify(command),
      ARCHON_HOME: process.env.ARCHON_HOME ?? '',
      ARCHON_DOCKER: 'false',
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
      ARCHON_DOCKER: 'false',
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
      ARCHON_DOCKER: 'false',
    });
    process.env.ARCHON_CLI_COMMAND = 'not json';
    expect(hostCliEnvironment(host, { PATH: '/x' })).toEqual({
      ARCHON_CLI_COMMAND: 'not json',
      ARCHON_HOME: home,
      ARCHON_DOCKER: 'false',
    });
  });
});

describe('buildAiNodeEnvironment', () => {
  const execution: NodeExecutionIdentity = {
    runId: 'run-1',
    path: 'review',
    invocation: { id: 'inv-1', startedAt: '2026-12-10T10:00:00Z', loopPath: [] },
    attempt: { id: 'attempt-1', startedAt: '2026-12-10T10:00:00Z' },
  };

  it("hands the provider the run's artifacts directory beside its identity", () => {
    const env = buildAiNodeEnvironment(
      execution,
      '/archon/artifacts/runs/run-1',
      { ARCHON_CLI_COMMAND: '' },
      { ARCHON_HOME: '', ARCHON_INSTALL_HOME: '/archon', ARCHON_DOCKER: 'false' }
    );
    expect(env.WORKFLOW_ID).toBe('run-1');
    expect(env.ARTIFACTS_DIR).toBe('/archon/artifacts/runs/run-1');
    expect(JSON.parse(env.ARCHON_NODE_EXECUTION)).toMatchObject({ runId: 'run-1', path: 'review' });
    expect(env.ARCHON_CLI_COMMAND).toBe('');
  });
});

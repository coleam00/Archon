// @archon-test-isolated
/** A compiled Archon's command for a script. Runs in its own process: it makes `BUNDLED_IS_BINARY` true. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as bundledBuild from '@archon/paths/bundled-build';
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/embedded-script-flag';
import { trackTempRoots } from '@archon/paths/test-utils';

mock.module('@archon/paths/bundled-build', () => ({ ...bundledBuild, BUNDLED_IS_BINARY: true }));
const { MissingCliCommandError, scriptInvocation } = await import('./script-invocation');

const track = trackTempRoots();
const artifacts = (): string => track(mkdtempSync(join(tmpdir(), 'archon-script-invocation-')));

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.ARCHON_CLI_COMMAND;
  process.env.ARCHON_CLI_COMMAND = JSON.stringify(['/opt/archon', '--via', 'launcher']);
});
afterEach(() => {
  if (saved === undefined) delete process.env.ARCHON_CLI_COMMAND;
  else process.env.ARCHON_CLI_COMMAND = saved;
});

test('a host bun script runs through the published CLI command and the hidden flag, in argv only', () => {
  const artifactsDir = artifacts();
  const inline = scriptInvocation(
    'bun',
    { kind: 'inline', code: 'console.log(1)' },
    [],
    artifactsDir
  );
  expect(inline).toEqual({
    command: '/opt/archon',
    args: [
      '--via',
      'launcher',
      EMBEDDED_BUN_SCRIPT_FLAG,
      expect.stringMatching(/preload-.*\.ts$/),
      '-',
    ],
    input: 'console.log(1)',
  });
  const named = scriptInvocation(
    'bun',
    { kind: 'file', path: '/scripts/job.ts' },
    [],
    artifactsDir,
    'host'
  );
  expect(named).toEqual({
    command: '/opt/archon',
    args: ['--via', 'launcher', EMBEDDED_BUN_SCRIPT_FLAG, inline.args[3], '/scripts/job.ts'],
  });
});

test('a container bun script runs on the image bun', () => {
  const artifactsDir = artifacts();
  const named = scriptInvocation(
    'bun',
    { kind: 'file', path: '/scripts/job.ts' },
    [],
    artifactsDir,
    'container'
  );
  expect(named.command).toBe('bun');
  expect(named.args).not.toContain(EMBEDDED_BUN_SCRIPT_FLAG);
});

test('without a published CLI command a host bun script fails clearly instead of guessing', () => {
  for (const value of [undefined, '', 'not json', '[]']) {
    if (value === undefined) delete process.env.ARCHON_CLI_COMMAND;
    else process.env.ARCHON_CLI_COMMAND = value;
    expect(() =>
      scriptInvocation('bun', { kind: 'file', path: '/scripts/job.ts' }, [], artifacts())
    ).toThrow(MissingCliCommandError);
  }
});

test('uv never runs in the embedded Bun', () => {
  expect(
    scriptInvocation('uv', { kind: 'file', path: '/scripts/job.py' }, [], artifacts()).command
  ).toBe('uv');
});

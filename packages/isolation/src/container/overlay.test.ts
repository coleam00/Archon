import { describe, test, expect } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArchonTempPath } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { WriteBackApplyUncertainError } from '@archon/workflows/container-context';
import { inspectOverlayChanges, applyOverlayChanges, daemonWriteOwner } from './overlay';
import { extractDockerError, type DockerRunner, type DockerExecResult } from './docker-exec';
import { IsolationFailure, isKnownIsolationError } from '../errors';

const TARGET = { volume: 'archon-x-upper', hostRoot: '/tmp/ops', image: 'archon-runner:test' };

/** Build a DockerRunner that returns a fixed result (or throws) and records calls. */
function fakeDocker(
  result: DockerExecResult | (() => never)
): DockerRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const runner = (async (args: string[]) => {
    calls.push(args);
    if (typeof result === 'function') return result();
    return result;
  }) as DockerRunner & { calls: string[][] };
  runner.calls = calls;
  return runner;
}

/** Encode NUL-delimited `<TAG>\t<path>` records the way the helper script emits them. */
function records(...recs: [string, string][]): string {
  return recs.map(([tag, path]) => `${tag}\t${path}`).join('\0') + (recs.length ? '\0' : '');
}

describe('inspectOverlayChanges', () => {
  test('mounts the volume + host root read-only, runs bash, and is capability-hardened', async () => {
    const docker = fakeDocker({ stdout: '', stderr: '' });
    await inspectOverlayChanges(docker, TARGET, false);
    const joined = docker.calls[0]?.join(' ') ?? '';
    expect(joined).toContain('run --rm');
    expect(joined).toContain('archon-x-upper:/upper:ro');
    expect(joined).toContain('/tmp/ops:/lower:ro');
    expect(joined).toContain('archon-runner:test');
    expect(joined).toContain('--entrypoint bash');
  });

  test('caps each list at 200 entries and flags truncated with the true totalCount', async () => {
    const recs: [string, string][] = [];
    for (let i = 0; i < 250; i++) recs.push(['A', `f${i}.txt`]);
    const docker = fakeDocker({ stdout: records(...recs), stderr: '' });
    const { summary } = await inspectOverlayChanges(docker, TARGET, false);
    expect(summary.added.length).toBe(200);
    expect(summary.totalCount).toBe(250);
    expect(summary.truncated).toBe(true);
  });

  test('an inspection failure preserves its typed cause and original process evidence', async () => {
    const cause = Object.assign(new Error('docker run failed'), {
      code: 23,
      stderr: 'Cannot connect to the Docker daemon\noriginal stderr',
    });
    const failure = new IsolationFailure('unclassified', extractDockerError(cause), cause);
    const docker = fakeDocker(() => {
      throw failure;
    });
    const error = await inspectOverlayChanges(docker, TARGET, false).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('expected inspection failure');
    expect(error.message).toContain(cause.stderr);
    expect(error.message).toContain('exit code 23');
    expect(error.cause).toBe(failure);
    expect(failure.cause).toBe(cause);
    expect(isKnownIsolationError(error)).toBe(false);
  });
});

describe('applyOverlayChanges', () => {
  test('mounts the host root read-WRITE and counts written + deleted', async () => {
    const docker = fakeDocker({
      stdout: records(['A', 'a.txt'], ['M', 'b.txt'], ['D', 'c.txt']),
      stderr: '',
    });
    const summary = await applyOverlayChanges(docker, TARGET, undefined);
    expect(summary.filesApplied).toBe(2);
    expect(summary.filesDeleted).toBe(1);
    const joined = docker.calls[0]?.join(' ') ?? '';
    expect(joined).toContain('/tmp/ops:/dest'); // rw (no :ro suffix)
    expect(joined).not.toContain('/tmp/ops:/dest:ro');
  });

  test.each([0, 2])(
    'a partial apply failure reports %s confirmed paths without understating mutations',
    async count => {
      const cause = Object.assign(new Error('cp: No space left on device'), {
        stdout: count ? records(['A', 'a.txt'], ['M', 'b.txt']) : '',
        stderr: 'cp: No space left on device',
        code: 23,
      });
      const failure = new IsolationFailure('unclassified', 'docker run failed', cause);
      const docker = fakeDocker(() => {
        throw failure;
      });
      const error = await applyOverlayChanges(docker, TARGET, undefined).catch(
        (error: unknown) => error
      );
      expect(error).toBeInstanceOf(WriteBackApplyUncertainError);
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected partial apply failure');
      expect(error.message).toContain(`${count} path(s) confirmed completed`);
      expect(error.message).toContain('the failing path may already have changed');
      expect(error.message).toContain('inspect and reconcile manually');
      expect(error.cause).toBe(failure);
      expect(failure.cause).toBe(cause);
      expect(failure.cause).toMatchObject({ code: 23, stdout: cause.stdout, stderr: cause.stderr });
    }
  );

  test('surfaces helper stderr as warnings', async () => {
    const docker = fakeDocker({
      stdout: records(['A', 'a.txt']),
      stderr: 'skipped opaque dir foo/',
    });
    const summary = await applyOverlayChanges(docker, TARGET, undefined);
    expect(summary.warnings).toEqual(['skipped opaque dir foo/']);
  });
});

/**
 * The hardening options a helper's argv sets before `image`, in either the
 * `--flag value` or the `--flag=value` form, so no spelling slips past.
 */
function hardening(argv: string[], image = TARGET.image): Record<string, string[]> {
  const options = argv.slice(0, argv.indexOf(image));
  const out: Record<string, string[]> = {};
  options.forEach((arg, i) => {
    const [flag = '', inline] = arg.split(/=(.*)/s);
    // A boolean flag: any form of it is reported, so the comparison below fails.
    if (flag === '--privileged') (out[flag] ??= []).push(inline ?? 'true');
    if (!['--cap-add', '--cap-drop', '--network', '--security-opt'].includes(flag)) return;
    (out[flag] ??= []).push(inline ?? options[i + 1] ?? '');
  });
  return out;
}

// Each helper drops every capability, then adds back only what its mode needs to
// get past the host user's file modes on a rootful daemon (#7602).
test.each([
  [
    'summary',
    (docker: DockerRunner) => inspectOverlayChanges(docker, TARGET, false),
    ['DAC_READ_SEARCH'],
  ],
  [
    'apply',
    (docker: DockerRunner) => applyOverlayChanges(docker, TARGET, undefined),
    ['CHOWN', 'DAC_OVERRIDE'],
  ],
] as const)('the %s helper keeps only its own capabilities', async (_mode, operation, caps) => {
  const docker = fakeDocker({ stdout: '', stderr: '' });
  await operation(docker);
  const flags = hardening(docker.calls[0] ?? []);
  flags['--cap-add']?.sort();
  expect(flags).toEqual({
    '--cap-drop': ['ALL'],
    '--cap-add': [...caps],
    '--network': ['none'],
    '--security-opt': ['no-new-privileges'],
  });
});

test('the summary helper propagates unexpected runner failures unchanged', async () => {
  const failure = new ReferenceError('broken runner');
  const docker = fakeDocker(() => {
    throw failure;
  });
  await expect(inspectOverlayChanges(docker, TARGET, false)).rejects.toBe(failure);
});

// The writable helper may already have touched the live root when the runner fails, so the
// apply says the attempt may have written: the caller must not retry it or discard the overlay.
test('the apply helper marks an unexpected runner failure as one that may have written', async () => {
  const failure = new ReferenceError('broken runner');
  const docker = fakeDocker(() => {
    throw failure;
  });
  const error = await applyOverlayChanges(docker, TARGET, undefined).catch(
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(WriteBackApplyUncertainError);
  expect((error as Error).cause).toBe(failure);
});

// Nothing is written before the reviewed-state check, so a failure there is provably empty and
// stays retryable: the apply must not mark it as an attempt that may have written.
test('a failed reviewed-state check stays an ordinary failure', async () => {
  const failure = new ReferenceError('broken runner');
  const docker = fakeDocker(() => {
    throw failure;
  });
  await expect(applyOverlayChanges(docker, TARGET, undefined, 'reviewed-digest')).rejects.toBe(
    failure
  );
});

describe('daemonWriteOwner', () => {
  const trackTempRoot = trackTempRoots();

  /** The uid a file this process creates gets, whoever runs the suite. */
  function ownUid(): number {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'write-owner-uid-')));
    writeFileSync(join(dir, 'f'), '');
    return statSync(join(dir, 'f')).uid;
  }

  /** Stands in for the daemon: the probe container's `touch` lands as this process. */
  function daemon(writes = true): DockerRunner & { calls: string[][] } {
    const calls: string[][] = [];
    const runner = (async (args: string[]) => {
      calls.push(args);
      const mount = args[args.indexOf('-v') + 1] ?? '';
      if (writes) writeFileSync(join(mount.slice(0, mount.lastIndexOf(':')), 'written'), '');
      return { stdout: '', stderr: '' };
    }) as DockerRunner & { calls: string[][] };
    runner.calls = calls;
    return runner;
  }

  const probes = (): string[] =>
    existsSync(getArchonTempPath())
      ? readdirSync(getArchonTempPath()).filter(n => n.startsWith('write-owner-'))
      : [];

  test('hands nothing back when the daemon already writes as the host user', async () => {
    const docker = daemon();
    const uid = ownUid();
    expect(await daemonWriteOwner(docker, 'img', { uid, gid: 7 })).toBeUndefined();
    // The probe runs with exactly the apply helper's privileges.
    const flags = hardening(docker.calls[0] ?? [], 'img');
    flags['--cap-add']?.sort();
    expect(flags).toEqual({
      '--cap-drop': ['ALL'],
      '--cap-add': ['CHOWN', 'DAC_OVERRIDE'],
      '--network': ['none'],
      '--security-opt': ['no-new-privileges'],
    });
    expect(probes()).toEqual([]);
  });

  // A rootful daemon: the helper's file is root's, not the host user's (#7602).
  test('hands everything to the host user when the daemon writes as someone else', async () => {
    const host = { uid: ownUid() + 1, gid: 7 };
    expect(await daemonWriteOwner(daemon(), 'img', host)).toBe(host);
    expect(probes()).toEqual([]);
  });

  test('asks nothing where the host has no uids', async () => {
    const docker = daemon();
    expect(await daemonWriteOwner(docker, 'img', undefined)).toBeUndefined();
    expect(docker.calls).toEqual([]);
  });

  test.each([
    [
      'the probe container fails',
      async () => {
        throw new IsolationFailure('unclassified', 'docker run failed', new Error('boom'));
      },
    ],
    ['the probe writes nothing', daemon(false)],
  ] as const)('throws when %s', async (_case, docker) => {
    await expect(daemonWriteOwner(docker, 'img', { uid: ownUid(), gid: 7 })).rejects.toThrow(
      'Could not learn which user the Docker daemon writes files as'
    );
    expect(probes()).toEqual([]);
  });
});

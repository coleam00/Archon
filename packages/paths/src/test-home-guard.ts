/**
 * The test home guard: in a test process, `~` is the scratch home, and removing a path in
 * the operator's real home throws instead of deleting.
 *
 * Why: on a machine that runs Archon and its test suites as one user, a test that reached the
 * real home (through `HOME`, `os.homedir()` or a path captured from either) deleted most of
 * `~/.archon` while suites were running. The scratch `ARCHON_HOME` from `scripts/test-preload.ts`
 * did not stop it, because a test can find the home without asking `getArchonHome()`.
 *
 * `scripts/test-preload.ts` captures the real home before it changes anything, points `HOME`
 * (and `USERPROFILE`) at the scratch home, and calls {@link installTestHomeGuard}:
 *  - `os.homedir()` answers from `HOME` (`USERPROFILE` on Windows), as Node's does. Bun reads the
 *    home once at startup, so without this a preload's `HOME` would not reach the process itself.
 *  - The fs removal calls throw for a path {@link refusedRemoval} refuses: one at or under the
 *    real home or the inherited `ARCHON_HOME`, other than under the system temp directory (on
 *    Windows it is inside the home) and under the repository checkout the tests run from (a
 *    factory checkout lives inside `~/.archon`).
 *
 * Known limits; do not read this as proof that no test touches the real home:
 * 1. It covers the test process. A child it spawns inherits the scratch `HOME`, so its `~` is
 *    the scratch home, but the child has no removal guard and a path passed to it is not checked.
 * 2. It traps `rm`, `rmdir` and `unlink` in their sync, callback and promise forms. Writes,
 *    renames, `Bun.file().delete()`, `Bun.$` and a spawned `rm -rf` are not trapped.
 *
 * A path is checked as written and as it lies on disk: its directory's symlinks are resolved,
 * so removing through a scratch link into the real home is refused too. The entry itself is
 * not followed: removing a symlink removes only the link.
 */
import { mock } from 'bun:test';
import * as realFs from 'node:fs';
import * as realFsPromises from 'node:fs/promises';
import * as realOs from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The trees the guard protects, and the ones inside them it allows. */
export interface TestHomeGuard {
  /** The real home and the inherited `ARCHON_HOME`, captured before the preload changed them. */
  protectedRoots: readonly string[];
  /** Trees inside a protected root that tests own: the temp directory and the checkout. */
  allowedRoots: readonly string[];
}

/** True when `path` is `root` or lies under it. */
function within(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** True when `path` lies strictly under `root`: removing an allowed root itself is refused. */
function strictlyWithin(path: string, root: string): boolean {
  return within(path, root) && resolve(path) !== resolve(root);
}

/** The protected root a removal of `path` would reach, or undefined when it is allowed. */
export function refusedRemoval(path: string, guard: TestHomeGuard): string | undefined {
  const root = guard.protectedRoots.find(protectedRoot => within(path, protectedRoot));
  if (root === undefined) return undefined;
  return guard.allowedRoots.some(allowed => strictlyWithin(path, allowed)) ? undefined : root;
}

type PathArg = string | Buffer | URL;

/**
 * `path` with its directory's symlinks resolved: the nearest existing ancestor through
 * `realpathSync`, then the rest as written. The entry itself is not followed.
 */
function onDisk(path: string): string {
  const absolute = resolve(path);
  let directory = dirname(absolute);
  const rest = [basename(absolute)];
  for (;;) {
    try {
      return join(realFs.realpathSync(directory), ...rest);
    } catch {
      const parent = dirname(directory);
      if (parent === directory) return absolute;
      rest.unshift(basename(directory));
      directory = parent;
    }
  }
}

function pathText(target: PathArg): string {
  if (target instanceof URL) return target.pathname;
  return typeof target === 'string' ? target : target.toString();
}

function refusal(call: string, target: PathArg, root: string): Error {
  return new Error(
    `Test home guard refused ${call}(${pathText(target)}): it is in the real home ${root}. ` +
      'A test removes only what it created under its own mkdtemp directory or the scratch ' +
      'ARCHON_HOME; resolve paths from process.env.ARCHON_HOME or a temp root, never the real home.'
  );
}

const REMOVALS = ['rm', 'rmdir', 'unlink'] as const;

let installed: TestHomeGuard | undefined;

/** The guard the preload installed, for a test that checks it; undefined outside a test run. */
export function installedTestHomeGuard(): TestHomeGuard | undefined {
  return installed;
}

/**
 * Point `os.homedir()` at `HOME` and refuse removals in the protected trees. Called once by the
 * test preload, after it set `HOME` to the scratch home.
 */
export function installTestHomeGuard(guard: TestHomeGuard): void {
  if (installed) return;
  installed = guard;
  const check = (call: string, target: PathArg): void => {
    const path = pathText(target);
    const root = refusedRemoval(path, guard) ?? refusedRemoval(onDisk(path), guard);
    if (root !== undefined) throw refusal(call, target, root);
  };

  const fsOverrides: Record<string, unknown> = {};
  const promiseOverrides: Record<string, unknown> = {};
  for (const name of REMOVALS) {
    const sync = realFs[`${name}Sync`] as (target: PathArg, ...rest: unknown[]) => unknown;
    const callback = realFs[name] as (target: PathArg, ...rest: unknown[]) => unknown;
    const promised = realFsPromises[name] as (target: PathArg, ...rest: unknown[]) => unknown;
    fsOverrides[`${name}Sync`] = (target: PathArg, ...rest: unknown[]): unknown => {
      check(`${name}Sync`, target);
      return sync(target, ...rest);
    };
    fsOverrides[name] = (target: PathArg, ...rest: unknown[]): unknown => {
      check(name, target);
      return callback(target, ...rest);
    };
    promiseOverrides[name] = async (target: PathArg, ...rest: unknown[]): Promise<unknown> => {
      check(`promises.${name}`, target);
      return promised(target, ...rest);
    };
  }
  const realHomedir = realOs.homedir;
  const homedir = (): string =>
    (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) || realHomedir();

  // A named or namespace import reads the module record, which only mock.module replaces; a
  // default import and require() read the module object, which only assignment replaces.
  const promises = { ...realFsPromises, ...promiseOverrides };
  mock.module('node:fs', () => ({ ...realFs, ...fsOverrides, promises }));
  mock.module('node:fs/promises', () => promises);
  mock.module('node:os', () => ({ ...realOs, homedir }));
  const fsObject = require('node:fs') as Record<string, unknown>;
  Object.assign(fsObject, fsOverrides);
  Object.assign(fsObject.promises as Record<string, unknown>, promiseOverrides);
  Object.assign(require('node:fs/promises') as Record<string, unknown>, promiseOverrides);
  Object.assign(require('node:os') as Record<string, unknown>, { homedir });
}

/**
 * Shell-level security tests: run the ACTUAL walk script (the one shipped to the
 * container, in its summary and apply modes) against a real temp dir via
 * `bash -c`, with adversarial overlay contents. These would FAIL on the
 * pre-hardening scripts — they are the regression guard for the C1/C2/M1/M4 findings.
 *
 * Portable subset (runs on macOS + Linux): whiteout-name traversal, setuid
 * stripping, special-file skip, symlink escape/representation, symlink-to-dir,
 * dest-symlink traversal. Char-device (0,0) whiteout detection needs `mknod` (root)
 * and is exercised by the live in-container malicious-overlay smoke instead.
 */
import { describe, test, expect } from 'bun:test';
import { execFileSync } from 'child_process';
import { resolveBashPath } from '@archon/git';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  existsSync,
  lstatSync,
  readlinkSync,
  readdirSync,
  chmodSync,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { IsolationFailure } from '../errors';
import { WriteBackDriftError } from '@archon/workflows/container-context';
import type { DockerRunner } from './docker-exec';
import { applyOverlayChanges, buildWalkScript, inspectOverlayChanges } from './overlay';

// These scripts ONLY ever execute inside the Linux runner container in production.
// Git-Bash on Windows can't create real symlinks (`ln -s` copies) and MSYS mangles
// absolute paths (`/etc/shadow` → `/d/etc/shadow`), so the symlink/dest-traversal
// cases are skipped on win32 — environment reality, not test weakening. Every
// non-symlink case still runs on Windows.
const isWin = process.platform === 'win32';
// FIFO creation needs `mkfifo` (POSIX) — detected once so a missing tool is an
// explicit skip, never a silent pass (R2-F6).
const hasMkfifo = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// Resolved ONCE, via the same helper every production bash spawn uses. A bare
// `execFileSync('bash', …)` is the one thing this file must not do on Windows:
// CreateProcess searches System32 before PATH, so it resolves to the WSL
// launcher (`C:\Windows\System32\bash.exe`) rather than Git-Bash — the exact
// trap resolveBashPath() was written for (#1326). Resolving eagerly also keeps
// the per-test cost to the spawn itself.
const bashPath = resolveBashPath();

/** Run a walk script under bash; returns NUL-split records + raw stdout/stderr. */
function runScript(
  script: string,
  upper: string,
  other: string,
  ws: string,
  ownership?: { env: NodeJS.ProcessEnv; args: string[] }
): { records: { tag: string; fields: string[] }[]; stdout: string; stderr: string; code: number } {
  let stdout = '';
  let stderr = '';
  let code = 0;
  try {
    const args = ['-c', script, 'archon-overlay', upper, other, ws, ...(ownership?.args ?? [])];
    stdout = execFileSync(bashPath, args, {
      encoding: 'utf8',
      env: ownership?.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    code = e.status ?? 1;
    stdout = (e.stdout ?? '').toString();
    stderr = (e.stderr ?? '').toString();
  }
  const records = stdout
    .split('\0')
    .filter(Boolean)
    .map(r => {
      const parts = r.split('\t');
      return { tag: parts[0] ?? '', fields: parts.slice(1) };
    });
  return { records, stdout, stderr, code };
}

// Cleanup used to be a trailing `rmSync` in each test body; the tracker reaps every root
// even when a test fails first, and retries against a bash/tar child that has exited but
// not yet released its handles (#2306).
const trackTempRoot = trackTempRoots();

/** Fresh {upper, dest} pair under a temp root; `data` is the overlay upperdir. */
function makeDirs(): { root: string; upper: string; dest: string; ws: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'overlay-sec-')));
  const upper = join(root, 'upper', 'data');
  const dest = join(root, 'dest');
  mkdirSync(upper, { recursive: true });
  mkdirSync(dest, { recursive: true });
  return { root, upper, dest, ws: dest };
}

describe('apply script — C1 whiteout-name traversal', () => {
  test('`.wh.` (empty decoded name) does NOT wipe the parent dir', () => {
    const { upper, dest, ws } = makeDirs();
    mkdirSync(join(upper, 'subdir'), { recursive: true });
    writeFileSync(join(upper, 'subdir', '.wh.'), ''); // malicious: decodes to empty name
    mkdirSync(join(dest, 'subdir'), { recursive: true });
    writeFileSync(join(dest, 'subdir', 'keepme.txt'), 'precious');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(join(dest, 'subdir', 'keepme.txt'))).toBe(true); // NOT wiped
    expect(records.some(r => r.tag === 'S' && r.fields[1] === 'unsafe-whiteout-name')).toBe(true);
  });

  test('`.wh...` (decoded name `..`) does NOT rm the parent-of-parent', () => {
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, '.wh...'), ''); // decodes to '..'
    const canary = join(dest, 'canary.txt');
    writeFileSync(canary, 'alive');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(canary)).toBe(true);
    expect(existsSync(dest)).toBe(true);
    expect(records.some(r => r.tag === 'S' && r.fields[1] === 'unsafe-whiteout-name')).toBe(true);
  });
});

// The rel/base/dir split uses shell parameter expansion rather than forking
// sed/basename/dirname per entry (#2558). Those are NOT drop-in equivalents, and
// the divergences all live in the path-splitting the traversal guards consume:
// `${rel%/*}` returns rel unchanged when there is no slash where `dirname` returns
// '.', and `${base#.wh.}` strips one prefix occurrence where `cut -c5-` strips
// four characters. Every pre-existing apply test that SUCCEEDS operates at the top
// level, so a wrong `dir` at depth would not have failed any of them. These do.
// These run on Windows wherever the fixture is portable there — that is where the
// fork cost was, so it is where the replacement most needs proving. Only the cases
// whose filenames cannot portably exist on win32 carry a skipIf, individually.
describe('apply script — rel/base/dir splitting', () => {
  test('a legit whiteout inside a subdirectory deletes exactly that nested file', () => {
    const { upper, dest, ws } = makeDirs();
    mkdirSync(join(upper, 'sub'), { recursive: true });
    writeFileSync(join(upper, 'sub', '.wh.gone.txt'), '');
    mkdirSync(join(dest, 'sub'), { recursive: true });
    writeFileSync(join(dest, 'sub', 'gone.txt'), 'bye');
    writeFileSync(join(dest, 'sub', 'stay.txt'), 'keep');
    writeFileSync(join(dest, 'gone.txt'), 'different file, same basename');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(existsSync(join(dest, 'sub', 'gone.txt'))).toBe(false);
    expect(existsSync(join(dest, 'sub', 'stay.txt'))).toBe(true);
    // The decisive assertion: a `dir` that came back empty would resolve the
    // target to top-level 'gone.txt' and delete the wrong file entirely.
    expect(existsSync(join(dest, 'gone.txt'))).toBe(true);
    expect(records.some(r => r.tag === 'D' && r.fields[0] === 'sub/gone.txt')).toBe(true);
  });

  // The expansions are not merely cheaper than the forks they replaced — they are
  // correct where the forks were not, and these two cases were live holes. Nothing
  // in the suite caught either, because the whole pre-PR implementation passes it.
  test.skipIf(isWin)('a whiteout name ending in a newline deletes THAT file, not its stem', () => {
    // `$(basename …)` strips trailing newlines, so `.wh.evil\n` used to decode to
    // `evil` and delete a different, innocent file — while `safe_parent` also
    // confined the wrong path. Skipped on win32 only because a trailing-newline
    // filename is not portably creatable there.
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, '.wh.evil\n'), '');
    writeFileSync(join(dest, 'evil\n'), 'the real target');
    writeFileSync(join(dest, 'evil'), 'innocent bystander');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(existsSync(join(dest, 'evil\n'))).toBe(false);
    expect(existsSync(join(dest, 'evil'))).toBe(true);
    expect(records.some(r => r.tag === 'D' && r.fields[0] === 'evil\n')).toBe(true);
  });

  test('a whiteout under a `-`-prefixed directory still decodes instead of being copied', () => {
    // `basename "-d/.wh.foo"` treats the path as an option and exits 1 (BSD:
    // "illegal option -- d"; GNU: "invalid option -- 'd'"), so `base` came back
    // empty, the `.wh.*` arm never matched, and the marker was applied as an
    // ordinary FILE — planting a `.wh.foo` file in the live root instead of
    // deleting `foo`.
    const { upper, dest, ws } = makeDirs();
    mkdirSync(join(upper, '-d'), { recursive: true });
    writeFileSync(join(upper, '-d', '.wh.foo'), '');
    mkdirSync(join(dest, '-d'), { recursive: true });
    writeFileSync(join(dest, '-d', 'foo'), 'should be deleted');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(existsSync(join(dest, '-d', 'foo'))).toBe(false);
    // The marker itself must never land in the destination.
    expect(existsSync(join(dest, '-d', '.wh.foo'))).toBe(false);
    expect(records.some(r => r.tag === 'D' && r.fields[0] === '-d/foo')).toBe(true);
  });

  test('`.wh..wh.x` decodes to `.wh.x` — one prefix stripped, not four characters', () => {
    // cut -c5- and ${base#.wh.} agree here, and this pins that they keep agreeing.
    // The mutation it catches is `${base##*.wh.}`, which decodes to 'x' and deletes
    // the wrong entry. Note plain `##` is NOT the hazard: with a literal pattern
    // `${base##.wh.}` is byte-identical to `${base#.wh.}` — only adding the `*`
    // makes it greedy.
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, '.wh..wh.x'), '');
    writeFileSync(join(dest, '.wh.x'), 'the real target');
    writeFileSync(join(dest, 'x'), 'must survive');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(existsSync(join(dest, '.wh.x'))).toBe(false);
    expect(existsSync(join(dest, 'x'))).toBe(true);
    expect(records.some(r => r.tag === 'D' && r.fields[0] === '.wh.x')).toBe(true);
  });
});

// Guards that once lived in two hand-duplicated copies (summary and apply), each
// pinned on only one of them. There is one walk now; these pin the guards where the
// writes happen, and the parity test below pins that summary mode agrees.
describe('apply script — record and confinement guards', () => {
  test.skipIf(isWin)('a TAB-bearing entry is refused by the APPLY script, not applied', () => {
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'a\tb'), 'payload');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(records).toEqual([{ tag: 'S', fields: ['a?b', 'unsafe-record-name'] }]);
    // Nothing was written under either the real or the mangled name.
    expect(existsSync(join(dest, 'a\tb'))).toBe(false);
    expect(existsSync(join(dest, 'a?b'))).toBe(false);
  });

  // Records are decoded positionally, so a TAB in a symlink TARGET would forge the
  // fields after it and show the approver a target other than the real one.
  test.skipIf(isWin)('a TAB in a symlink target is refused by the APPLY script too', () => {
    const { upper, dest, ws } = makeDirs();
    symlinkSync('foo\tbar', join(upper, 'x'));

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

    expect(records).toEqual([{ tag: 'S', fields: ['x', 'unsafe-record-target'] }]);
    // Nothing reproduced into the destination under any spelling of the name.
    expect(existsSync(join(dest, 'x'))).toBe(false);
    let landed = true;
    try {
      lstatSync(join(dest, 'x'));
    } catch {
      landed = false;
    }
    expect(landed).toBe(false);
  });

  // R4: the newline fix had two halves and only the whiteout half was pinned. The
  // other half is safe_parent — `$(dirname)` stripped the trailing newline, so it
  // confined `$DEST/d` while the write went through `$DEST/d\n`. With a dest symlink
  // there, that write leaves the live root entirely AND is reported as applied.
  test.skipIf(isWin)(
    'a write cannot escape via a dest symlink whose name ends in a newline',
    () => {
      const { root, upper, dest, ws } = makeDirs();
      const outside = join(root, 'outside');
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(upper, 'd\n'), { recursive: true });
      writeFileSync(join(upper, 'd\n', 'f.txt'), 'exfil');
      symlinkSync(outside, join(dest, 'd\n'));

      const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

      // The decisive assertion: nothing reached the directory outside the root.
      expect(existsSync(join(outside, 'f.txt'))).toBe(false);
      // And it was refused rather than reported applied.
      expect(records.some(r => r.tag === 'A' && r.fields[0] === 'd\n/f.txt')).toBe(false);
    }
  );

  // R7: safe_parent's no-slash branch is observed by nothing. Dropping it makes
  // `_parent` equal the filename for a top-level entry, so the loop tests the entry
  // itself for symlink-ness and refuses a perfectly ordinary overwrite.
  test.skipIf(isWin)(
    'a top-level file whose dest counterpart is a symlink is still applied',
    () => {
      const { root, upper, dest, ws } = makeDirs();
      writeFileSync(join(upper, 'f.txt'), 'new content');
      writeFileSync(join(root, 'elsewhere.txt'), 'old');
      symlinkSync(join(root, 'elsewhere.txt'), join(dest, 'f.txt'));

      const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);

      expect(records.some(r => r.tag === 'M' && r.fields[0] === 'f.txt')).toBe(true);
      // Replaced as a real file, and the symlink's old target left untouched.
      expect(lstatSync(join(dest, 'f.txt')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(root, 'elsewhere.txt'), 'utf8')).toBe('old');
    }
  );
});

describe('apply script — C2 special files + setuid', () => {
  test('setuid/setgid/sticky bits are stripped from applied files', () => {
    const { upper, dest, ws } = makeDirs();
    const src = join(upper, 'tool');
    writeFileSync(src, '#!/bin/sh\n');
    chmodSync(src, 0o6755); // setuid + setgid + rwxr-xr-x

    runScript(buildWalkScript('apply'), upper, dest, ws);
    const applied = join(dest, 'tool');
    expect(existsSync(applied)).toBe(true);
    const mode = lstatSync(applied).mode;
    expect(mode & 0o4000).toBe(0); // no setuid
    expect(mode & 0o2000).toBe(0); // no setgid
    expect(mode & 0o1000).toBe(0); // no sticky
  });

  test.skipIf(!hasMkfifo)('a fifo (special file) is skipped, never reproduced on the host', () => {
    const { upper, dest, ws } = makeDirs();
    execFileSync('mkfifo', [join(upper, 'pipe')]);
    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(join(dest, 'pipe'))).toBe(false);
    expect(records.some(r => r.tag === 'S' && r.fields[0] === 'pipe')).toBe(true);
  });
});

describe('apply script — ownership', () => {
  // Distinct from the temp root's owner and from the test user, whoever runs it.
  const ARCHON_USER = '12345:12346';

  /**
   * A `chown` stand-in on PATH (a script, never a copied system binary) that logs
   * each call's arguments and exits `chownExit`, plus the owner argument the engine
   * passes (`owner`, or empty for no hand-back).
   */
  function ownership(
    root: string,
    owner: string,
    chownExit = 0
  ): { env: NodeJS.ProcessEnv; args: string[]; log: string } {
    const bin = join(root, 'bin');
    const log = join(root, 'chown.log');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'chown'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit ${chownExit}\n`
    );
    chmodSync(join(bin, 'chown'), 0o755);
    return {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      args: [owner],
      log,
    };
  }

  function chownCalls(log: string): string[] {
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  }

  /** One of each write apply performs, plus a delete. */
  function seedChanges(upper: string, dest: string): void {
    writeFileSync(join(upper, 'added'), 'new');
    writeFileSync(join(upper, 'modified'), 'new');
    writeFileSync(join(dest, 'modified'), 'old');
    mkdirSync(join(upper, 'dir'));
    writeFileSync(join(upper, 'dir', 'inner'), 'new');
    symlinkSync('added', join(upper, 'link'));
    writeFileSync(join(upper, '.wh.deleted'), '');
    writeFileSync(join(dest, 'deleted'), 'old');
  }

  // On a rootful daemon the helper's writes are root's unless handed to the user
  // who ran Archon (#7602).
  test.skipIf(isWin)('given an owner, everything apply creates is handed to it', () => {
    const { root, upper, dest, ws } = makeDirs();
    seedChanges(upper, dest);
    const own = ownership(root, ARCHON_USER);

    const { code } = runScript(buildWalkScript('apply'), upper, dest, ws, own);
    expect(code).toBe(0);
    expect(chownCalls(own.log).sort()).toEqual(
      ['added', 'dir', 'dir/inner', 'link', 'modified'].map(p => `-h ${ARCHON_USER} ${dest}/${p}`)
    );
    expect(existsSync(join(dest, 'deleted'))).toBe(false);
  });

  test.skipIf(isWin)('given no owner, apply lands everything and chowns nothing', () => {
    const { root, upper, dest, ws } = makeDirs();
    seedChanges(upper, dest);
    const own = ownership(root, '');

    const { code, records } = runScript(buildWalkScript('apply'), upper, dest, ws, own);
    expect(code).toBe(0);
    expect(records.map(r => r.tag).sort()).toEqual(['A', 'A', 'A', 'D', 'L', 'M']);
    expect(readFileSync(join(dest, 'added'), 'utf8')).toBe('new');
    expect(chownCalls(own.log)).toEqual([]);
  });

  test.skipIf(isWin)('a refused chown stops apply and is not reported as completed', () => {
    const { root, upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'added'), 'new');
    const own = ownership(root, ARCHON_USER, 1);

    const { code, records, stderr } = runScript(buildWalkScript('apply'), upper, dest, ws, own);
    expect(code).toBe(3);
    expect(stderr).toContain('ERR chown added');
    expect(records).toEqual([]);
  });

  test.skipIf(isWin)('the summary never chowns', () => {
    const { root, upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'added'), 'new');
    const own = ownership(root, ARCHON_USER);
    const { code, records } = runScript(buildWalkScript('summary'), upper, dest, ws, own);
    expect(code).toBe(0);
    expect(records).toEqual([{ tag: 'A', fields: ['added'] }]);
    expect(chownCalls(own.log)).toEqual([]);
  });
});

describe('apply script — M1/M4 symlinks', () => {
  test.skipIf(isWin)('a symlink whose target escapes the project root is REFUSED', () => {
    const { upper, dest, ws } = makeDirs();
    symlinkSync('/etc/passwd', join(upper, 'leak')); // absolute, outside ws
    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(join(dest, 'leak'))).toBe(false);
    expect(records.some(r => r.tag === 'S' && r.fields[1] === 'escaping-symlink')).toBe(true);
  });

  test.skipIf(isWin)('a relative `..` symlink target is refused', () => {
    const { upper, dest, ws } = makeDirs();
    symlinkSync('../../../../etc/hosts', join(upper, 'up'));
    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(join(dest, 'up'))).toBe(false);
    expect(records.some(r => r.tag === 'S' && r.fields[1] === 'escaping-symlink')).toBe(true);
  });

  test.skipIf(isWin)('an in-project relative symlink is reproduced as a symlink', () => {
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'real.txt'), 'x');
    symlinkSync('real.txt', join(upper, 'link'));
    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(lstatSync(join(dest, 'link')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dest, 'link'))).toBe('real.txt');
    expect(records.some(r => r.tag === 'L' && r.fields[0] === 'link')).toBe(true);
  });

  test.skipIf(isWin)('M4: a symlink-to-dir is applied as a SYMLINK, not a real directory', () => {
    const { upper, dest, ws } = makeDirs();
    mkdirSync(join(upper, 'realdir'), { recursive: true });
    symlinkSync('realdir', join(upper, 'dirlink'));
    runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(lstatSync(join(dest, 'dirlink')).isSymbolicLink()).toBe(true);
  });
});

describe('apply script — dest-symlink traversal confinement', () => {
  test.skipIf(isWin)('a write through a pre-existing dest symlink parent is refused', () => {
    const { root, upper, dest, ws } = makeDirs();
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(dest, 'evil')); // dest/evil -> outside/
    mkdirSync(join(upper, 'evil'), { recursive: true });
    writeFileSync(join(upper, 'evil', 'pwned.txt'), 'x');

    const { records } = runScript(buildWalkScript('apply'), upper, dest, ws);
    expect(existsSync(join(outside, 'pwned.txt'))).toBe(false); // did NOT traverse
    expect(records.some(r => r.tag === 'S' && r.fields[1] === 'escaping-file')).toBe(true);
  });
});

describe('the summary lists exactly what apply does', () => {
  /**
   * Stands in for docker: runs the wrappers' own `bash -c <script> …` with each
   * container path mapped back through the `-v` mounts the wrapper passed, so the
   * test exercises the mode and arguments production actually requests.
   */
  function dockerAsBash(): DockerRunner & { stdouts: string[] } {
    const stdouts: string[] = [];
    const runner = (async (args: string[]) => {
      const mounts = args.flatMap((arg, i) => {
        if (args[i - 1] !== '-v') return [];
        const [host = '', container = ''] = arg.split(':');
        return [{ host, container }];
      });
      const fromContainer = (value: string): string => {
        const mount = mounts.find(
          m => value === m.container || value.startsWith(`${m.container}/`)
        );
        return mount ? mount.host + value.slice(mount.container.length) : value;
      };
      const c = args.indexOf('-c');
      const [script = '', ...positional] = args.slice(c + 1);
      const stdout = execFileSync(bashPath, ['-c', script, ...positional.map(fromContainer)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      stdouts.push(stdout);
      return { stdout, stderr: '' };
    }) as DockerRunner & { stdouts: string[] };
    runner.stdouts = stdouts;
    return runner;
  }

  // The approver consents to the summary, so it must list exactly what apply does.
  // Every entry under the live `docs -> outside` symlink is refused by apply; the
  // summary used to report the add as `A`, and the approver approved a change that
  // never landed (#7131).
  test.skipIf(isWin)('summary and apply walk the overlay to the same records', async () => {
    const { root, upper, dest, ws } = makeDirs();
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(dest, 'docs'));
    mkdirSync(join(upper, 'docs', 'sub'), { recursive: true });
    writeFileSync(join(upper, 'docs', 'new.md'), 'lost');
    writeFileSync(join(upper, 'docs', '.wh.old'), '');
    symlinkSync('x', join(upper, 'docs', 'ln'));
    writeFileSync(join(upper, 'added'), 'new');
    writeFileSync(join(upper, 'modified'), 'new');
    writeFileSync(join(dest, 'modified'), 'old');
    writeFileSync(join(upper, 'dangling'), 'new');
    symlinkSync('nowhere', join(dest, 'dangling'));
    writeFileSync(join(upper, '.wh.deleted'), '');
    writeFileSync(join(dest, 'deleted'), 'old');
    symlinkSync('added', join(upper, 'link'));
    symlinkSync('/etc/shadow', join(upper, 'escape'));
    writeFileSync(join(upper, 'a\tb'), 'tab');
    writeFileSync(join(upper, '.wh..wh..opq'), '');
    mkdirSync(join(upper, 'empty'));
    mkdirSync(join(upper, 'kept'));
    writeFileSync(join(upper, 'kept', 'inner.md'), 'inner');
    writeFileSync(join(dest, 'kept'), 'a live file where the run has a directory');
    // makeDirs' upper is `<volume>/data`, the subpath the wrappers read.
    const target = { volume: join(root, 'upper'), hostRoot: ws, image: 'fixture' };

    const docker = dockerAsBash();
    const { summary } = await inspectOverlayChanges(docker, target, false);
    const applied = await applyOverlayChanges(docker, target, undefined);

    const [summaryStdout, applyStdout] = docker.stdouts;
    expect(applyStdout).toBe(summaryStdout);
    expect(summary).toEqual({
      added: expect.arrayContaining(['added', 'empty/']),
      // A dangling live symlink is replaced, so it is a modify, not an add.
      modified: expect.arrayContaining(['modified', 'dangling']),
      deleted: ['deleted'],
      symlinks: [{ path: 'link', target: 'added' }],
      skipped: expect.arrayContaining([
        { path: 'docs/new.md', reason: 'escaping-file' },
        { path: 'docs/old', reason: 'escaping-delete' },
        { path: 'docs/ln', reason: 'escaping-symlink-path' },
        { path: 'docs/sub', reason: 'escaping-dir' },
        { path: 'escape', reason: 'escaping-symlink' },
        { path: 'a?b', reason: 'unsafe-record-name' },
        { path: '.wh..wh..opq', reason: 'opaque-dir-marker' },
        { path: 'kept', reason: 'live-path-not-directory' },
        { path: 'kept/inner.md', reason: 'escaping-file' },
      ]),
      totalCount: 6,
      truncated: false,
    });
    expect(summary.added).toHaveLength(2);
    expect(summary.modified).toHaveLength(2);
    expect(summary.skipped).toHaveLength(9);
    expect(applied).toEqual({
      filesApplied: 5,
      filesDeleted: 1,
      warnings: expect.arrayContaining(['skipped docs/new.md: escaping-file']),
    });
    expect(applied.warnings).toHaveLength(9);

    // Nothing went through the symlinked parent; everything listed landed.
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(dest, 'added'), 'utf8')).toBe('new');
    expect(readFileSync(join(dest, 'modified'), 'utf8')).toBe('new');
    expect(lstatSync(join(dest, 'dangling')).isSymbolicLink()).toBe(false);
    expect(existsSync(join(dest, 'deleted'))).toBe(false);
    expect(readlinkSync(join(dest, 'link'))).toBe('added');
    expect(lstatSync(join(dest, 'empty')).isDirectory()).toBe(true);
    // A live file is never replaced by a directory the summary did not list.
    expect(readFileSync(join(dest, 'kept'), 'utf8')).toBe(
      'a live file where the run has a directory'
    );
  });

  test.skipIf(isWin)(
    'a live edit after review makes the approved digest refuse every write',
    async () => {
      const { root, upper, dest, ws } = makeDirs();
      writeFileSync(join(upper, 'notes.md'), 'agent copy');
      writeFileSync(join(dest, 'notes.md'), 'v1');
      const target = { volume: join(root, 'upper'), hostRoot: ws, image: 'fixture' };
      const docker = dockerAsBash();
      const reviewed = await inspectOverlayChanges(docker, target, true);

      writeFileSync(join(dest, 'notes.md'), 'user edit v2');
      await expect(
        applyOverlayChanges(docker, target, undefined, reviewed.reviewDigest)
      ).rejects.toBeInstanceOf(WriteBackDriftError);
      expect(readFileSync(join(dest, 'notes.md'), 'utf8')).toBe('user edit v2');
      expect(docker.stdouts).toHaveLength(2); // the review and the refuse-only preflight
    }
  );

  test.skipIf(isWin)(
    'an upper edit after review makes the approved digest refuse every write',
    async () => {
      const { root, upper, dest, ws } = makeDirs();
      writeFileSync(join(upper, 'notes.md'), 'reviewed upper');
      writeFileSync(join(dest, 'notes.md'), 'v1');
      const target = { volume: join(root, 'upper'), hostRoot: ws, image: 'fixture' };
      const docker = dockerAsBash();
      const reviewed = await inspectOverlayChanges(docker, target, true);

      writeFileSync(join(upper, 'notes.md'), 'changed after review');
      await expect(
        applyOverlayChanges(docker, target, undefined, reviewed.reviewDigest)
      ).rejects.toBeInstanceOf(WriteBackDriftError);
      expect(readFileSync(join(dest, 'notes.md'), 'utf8')).toBe('v1');
      expect(docker.stdouts).toHaveLength(2);
    }
  );

  test.skipIf(isWin)('an unchanged live folder applies against its review digest', async () => {
    const { root, upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'notes.md'), 'agent copy');
    writeFileSync(join(dest, 'notes.md'), 'v1');
    const target = { volume: join(root, 'upper'), hostRoot: ws, image: 'fixture' };
    const docker = dockerAsBash();
    const reviewed = await inspectOverlayChanges(docker, target, true);

    const applied = await applyOverlayChanges(docker, target, undefined, reviewed.reviewDigest);
    expect(applied.filesApplied).toBe(1);
    expect(readFileSync(join(dest, 'notes.md'), 'utf8')).toBe('agent copy');
  });

  test('a partial apply counts completed deletes and links, never skips', async () => {
    const stdout = 'D\tgone\0L\tlink\tadded\0S\tleak\tescaping-symlink\0';
    const cause = Object.assign(new Error('apply failed'), { stdout });
    const failure = new IsolationFailure('unclassified', 'apply failed', cause);
    const target = { volume: 'fixture', hostRoot: '/fixture', image: 'fixture' };
    await expect(
      applyOverlayChanges(
        async () => {
          throw failure;
        },
        target,
        undefined
      )
    ).rejects.toThrow('2 path(s) confirmed completed');
  });
});

// The approval digest needs the upper's contents, but one record per upper file
// overflows the helper's 16 MiB stdout cap on a dependency-sized overlay. The walk
// folds every per-file hash into ONE aggregate record instead.
describe('the approval fingerprint pass', () => {
  test.skipIf(isWin)('a multi-file upper yields exactly one aggregate F record', () => {
    const { upper, dest, ws } = makeDirs();
    for (let i = 0; i < 12; i++) writeFileSync(join(upper, `file-${i}.md`), `content ${i}`);
    // Adversarial names: the aggregate must not carry path bytes across the pipe.
    writeFileSync(join(upper, 'a\tb'), 'tab');
    writeFileSync(join(upper, 'new\nline'), 'newline');
    writeFileSync(join(upper, 'two  spaces'), 'spaces');

    const { records, code } = runScript(buildWalkScript('summary', true), upper, dest, ws);

    expect(code).toBe(0);
    // 14 regular files, one fingerprint record: never one per file.
    expect(records.filter(r => r.tag === 'A')).toHaveLength(14);
    const fingerprints = records.filter(r => r.tag === 'F');
    expect(fingerprints).toHaveLength(1);
    expect(fingerprints[0]?.fields).toHaveLength(1);
    expect(fingerprints[0]?.fields[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  test.skipIf(isWin)('the aggregate covers every upper file, not just the first', () => {
    const { upper, dest, ws } = makeDirs();
    for (let i = 0; i < 12; i++) writeFileSync(join(upper, `file-${i}.md`), `content ${i}`);
    const script = buildWalkScript('summary', true);

    const reviewed = runScript(script, upper, dest, ws).records.filter(r => r.tag === 'F');
    writeFileSync(join(upper, 'file-11.md'), 'edited after review');
    const edited = runScript(script, upper, dest, ws).records.filter(r => r.tag === 'F');

    expect(reviewed).toHaveLength(1);
    expect(edited).toHaveLength(1);
    expect(edited[0]?.fields[0]).not.toBe(reviewed[0]?.fields[0]);
  });

  // A list that cannot be created or appended to leaves the digest without its
  // upper-content binding (or with a partial one), so the walk must fail rather than
  // print an `F` record. The walk names its list `/tmp/archon-overlay-fingerprints.$$`:
  // a wrapper blocks that path with a dangling symlink before the script starts, and
  // `exec` keeps its pid, so the blocked name is the one the walk uses.
  test.skipIf(isWin)('a fingerprint list that cannot be written fails the walk', () => {
    const { upper, dest, ws } = makeDirs();
    writeFileSync(join(upper, 'a.md'), 'agent copy');
    const pidFile = join(upper, 'pid');
    const wrapper = [
      'printf %s "$$" > "$PIDFILE"',
      'ln -sfn "$DANGLING" "/tmp/archon-overlay-fingerprints.$$"',
      'exec "$BASH" -c "$WALK" archon-overlay "$1" "$2" "$3"',
    ].join('\n');
    let code = 0;
    let stdout = '';
    let stderr = '';
    try {
      stdout = execFileSync(bashPath, ['-c', wrapper, 'archon-overlay-wrapper', upper, dest, ws], {
        encoding: 'utf8',
        env: {
          ...process.env,
          BASH: bashPath,
          WALK: buildWalkScript('summary', true),
          DANGLING: join(upper, 'missing-dir', 'list'),
          PIDFILE: pidFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
      code = e.status ?? 1;
      stdout = (e.stdout ?? '').toString();
      stderr = (e.stderr ?? '').toString();
    } finally {
      if (existsSync(pidFile))
        rmSync(`/tmp/archon-overlay-fingerprints.${readFileSync(pidFile, 'utf8')}`, {
          force: true,
        });
    }

    expect(code).toBe(3);
    expect(stderr).toContain('ERR list');
    expect(stdout).not.toContain('F\t');
  });
});

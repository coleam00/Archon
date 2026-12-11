// @archon-test-windows
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { showOperation } from './update-move';
import type { Command } from './update-report';

const track = trackTempRoots();
const win32 = process.platform === 'win32';

/**
 * A scratch directory of step scripts: `mark(name)` writes the marker `name` beside them,
 * `exit(code)` exits with `code`. Generated scripts, never a copied system binary.
 */
function scratch() {
  const dir = realpathSync(track(mkdtempSync(join(tmpdir(), 'archon-operation-'))));
  const script = (name: string, body: string): string => {
    const path = join(dir, win32 ? `${name}.cmd` : name);
    writeFileSync(path, win32 ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
    return path;
  };
  return {
    dir,
    marker: (name: string) => join(dir, name),
    mark: (name: string): Command => ({
      argv: [
        script(
          `mark-${name}`,
          win32 ? `type nul > "${join(dir, name)}"` : `: > '${join(dir, name)}'`
        ),
      ],
    }),
    exit: (code: number): Command => ({
      argv: [
        script(`exit-${String(code)}`, win32 ? `exit /b ${String(code)}` : `exit ${String(code)}`),
      ],
    }),
  };
}

/** Runs the shown text the way an operator pastes it: sh, or PowerShell on Windows. */
function paste(text: string): number | null {
  const run = win32
    ? spawnSync('powershell', ['-NoProfile', '-Command', text], { encoding: 'utf8' })
    : spawnSync('/bin/sh', ['-c', text], { encoding: 'utf8' });
  return run.status;
}

describe('showOperation', () => {
  it('runs the steps in order and stops at the first that fails, with a nonzero exit', () => {
    const { dir, marker, mark, exit } = scratch();
    // A directory sh and PowerShell both have to quote.
    const quoted = join(dir, "it's a dir");
    mkdirSync(quoted);
    const status = paste(showOperation([{ ...mark('A'), cwd: quoted }, exit(3), mark('B')]));
    expect(status).not.toBe(0);
    if (!win32) expect(status).toBe(3);
    expect(existsSync(marker('A'))).toBe(true);
    expect(existsSync(marker('B'))).toBe(false);
  });

  it('stops when a move of a missing file fails, as the rollback restore does', () => {
    const { marker, mark } = scratch();
    const missing = marker('missing');
    const restore: Command = win32
      ? {
          argv: [
            'Move-Item',
            '-LiteralPath',
            missing,
            '-Destination',
            marker('to'),
            '-Force',
            '-ErrorAction',
            'Stop',
          ],
          kind: 'cmdlet',
        }
      : { argv: ['mv', '-f', missing, marker('to')] };
    expect(paste(showOperation([restore, mark('after')]))).not.toBe(0);
    expect(existsSync(marker('after'))).toBe(false);
  });

  it('runs every step when none fails', () => {
    const { marker, mark } = scratch();
    expect(paste(showOperation([mark('A'), mark('B')]))).toBe(0);
    expect([existsSync(marker('A')), existsSync(marker('B'))]).toEqual([true, true]);
  });

  it('quotes each word for sh or PowerShell, and shows one step as the bare command', () => {
    expect(showOperation([{ argv: ['archon', 'doctor'] }], 'linux')).toBe('archon doctor');
    expect(
      showOperation(
        [
          { argv: ['/opt/my archon/archon', 'validate', "it's"], cwd: '/p q' },
          { argv: ['archon', 'doctor'] },
        ],
        'linux'
      )
    ).toBe("(cd '/p q' && '/opt/my archon/archon' validate 'it'\\''s') &&\n  archon doctor");
    expect(showOperation([{ argv: ['archon', "it's", 'a,b', '@x'] }], 'win32')).toBe(
      "& archon 'it''s' 'a,b' '@x'"
    );
    expect(
      showOperation(
        [{ argv: ['C:\\Program Files\\archon.exe', 'doctor'], cwd: "C:\\it's" }],
        'win32'
      )
    ).toBe(
      [
        '& {',
        "  $ErrorActionPreference = 'Stop'",
        "  Push-Location -LiteralPath 'C:\\it''s'; try { & 'C:\\Program Files\\archon.exe' doctor; if ($LASTEXITCODE -ne 0) { throw ('C:\\Program Files\\archon.exe exited ' + $LASTEXITCODE) } } finally { Pop-Location }",
        '}',
      ].join('\n')
    );
  });
});

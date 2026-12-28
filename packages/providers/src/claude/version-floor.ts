/**
 * The oldest Claude Code Archon runs, and the one judgement of a binary against it.
 * `archon doctor` (assessClaudeCodeVersion) and a node start (requireSupportedClaudeCode)
 * both read the verdict here, so an operator sees the same text in either place.
 */
import { createLogger } from '@archon/paths';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VersionAssessment } from '../shared/binary-diagnostics';
import { ClassifiedProviderError } from '../shared/failure';

const execFileAsync = promisify(execFile);

/** Needed for `settingsDelivery: 'initialize'`. Raise it when the SDK options need a newer Claude Code. */
export const CLAUDE_CODE_MIN_VERSION = '2.1.327';

export type ClaudeCodeVersionVerdict =
  | { kind: 'ok'; version: string }
  | { kind: 'below'; version: string; message: string }
  | { kind: 'unknown'; reason: string };

function parts(version: string): number[] {
  return version.split('.').map(Number);
}

function isBelowFloor(version: string): boolean {
  const have = parts(version);
  const floor = parts(CLAUDE_CODE_MIN_VERSION);
  for (let i = 0; i < floor.length; i++) {
    const a = have[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

/**
 * Judge `claude --version` output. The version is the first dotted number in it, a machine
 * token (`2.1.354 (Claude Code)`); output without one is an honest unknown, never a refusal.
 */
export function judgeClaudeCodeVersion(output: string): ClaudeCodeVersionVerdict {
  const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
  if (version === undefined) {
    return { kind: 'unknown', reason: 'could not read a version from `--version` output' };
  }
  if (!isBelowFloor(version)) return { kind: 'ok', version };
  return {
    kind: 'below',
    version,
    message:
      `Claude Code ${version} is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest version Archon supports. ` +
      'Run `claude update`, or point CLAUDE_BIN_PATH or assistants.claude.claudeBinaryPath at a newer Claude Code.',
  };
}

/**
 * Verdicts by binary path. A below-floor verdict is not kept, so `claude update`, which
 * replaces the binary at the same path, takes effect on the next node start without a restart.
 */
const verdicts = new Map<string, Promise<ClaudeCodeVersionVerdict>>();

async function probe(path: string): Promise<ClaudeCodeVersionVerdict> {
  try {
    const { stdout } = await execFileAsync(path, ['--version'], { timeout: 5000 });
    return judgeClaudeCodeVersion(stdout);
  } catch (error) {
    return {
      kind: 'unknown',
      reason: redactCredentialValues(error instanceof Error ? error.message : String(error)),
    };
  }
}

/** Spawn `<path> --version` and judge it against {@link CLAUDE_CODE_MIN_VERSION}. */
async function checkClaudeCodeVersion(path: string): Promise<ClaudeCodeVersionVerdict> {
  const cached = verdicts.get(path);
  if (cached) return cached;
  const pending = probe(path);
  verdicts.set(path, pending);
  const verdict = await pending;
  if (verdict.kind === 'below') verdicts.delete(path);
  return verdict;
}

/**
 * Node start: refuse a host Claude Code below the floor before it fails mid-start with its
 * own error. An unreadable version proceeds: the floor is a known break, not a gate on guesses.
 */
export async function requireSupportedClaudeCode(path: string): Promise<void> {
  const verdict = await checkClaudeCodeVersion(path);
  if (verdict.kind === 'below') throw new ClassifiedProviderError('misconfigured', verdict.message);
  if (verdict.kind === 'unknown') {
    createLogger('provider.claude').debug(
      { binaryPath: path, reason: verdict.reason },
      'claude.version_unknown'
    );
  }
}

/** Doctor's Claude binary row: the version, failing below the floor with the node-start text. */
export function assessClaudeCodeVersion(output: string): VersionAssessment {
  const verdict = judgeClaudeCodeVersion(output);
  switch (verdict.kind) {
    case 'ok':
      return { status: 'ok', message: `Claude Code ${verdict.version}` };
    case 'below':
      return { status: 'fail', message: verdict.message };
    case 'unknown':
      return { status: 'warn', message: `version unknown (${verdict.reason})` };
  }
}

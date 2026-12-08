/**
 * Where a run's live-owner endpoint is, the lock beside it that names the process holding it,
 * and the one rule for when a failed connection proves that nobody owns the run.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  currentProcessOwner,
  isLocalOwnerProvablyGone,
  parseProcessOwner,
  type ProcessOwner,
} from '@archon/paths/process-owner';

function endpointToken(runId: string): string {
  return createHash('sha256').update(runId).digest('hex').slice(0, 32);
}

function ownerDirectory(): string {
  const uid = process.getuid?.();
  const directory =
    process.platform === 'win32'
      ? join(tmpdir(), 'archon-run-control')
      : `/tmp/archon-${uid === undefined ? 'user' : String(uid)}`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Run live-owner path is not a directory: ${directory}`);
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`Run live-owner directory is owned by another user: ${directory}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`Run live-owner directory must have mode 0700: ${directory}`);
    }
  }
  return directory;
}

/** A bounded, user-scoped endpoint: Unix socket on POSIX, named pipe on Windows. */
export function runLiveOwnerPath(runId: string): string {
  const token = endpointToken(runId);
  if (process.platform === 'win32') return `\\\\.\\pipe\\archon-workflow-${token}`;
  return join(ownerDirectory(), `${token}.sock`);
}

export function runLiveOwnerLockPath(runId: string): string {
  return join(ownerDirectory(), `${endpointToken(runId)}.lock`);
}

/** Create the lock, naming this process as the endpoint's holder (`endpointHolder`). */
export function createOwnerLock(lockPath: string): number {
  const fd = openSync(lockPath, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(currentProcessOwner));
  } catch (error) {
    // A full disk: the caller never gets the descriptor, so the lock is released here.
    releaseOwnerLock(lockPath, fd);
    throw error;
  }
  return fd;
}

export function releaseOwnerLock(lockPath: string, lockFd: number): void {
  const owned = fstatSync(lockFd);
  closeSync(lockFd);
  try {
    const current = statSync(lockPath);
    if (current.dev === owned.dev && current.ino === owned.ino) rmSync(lockPath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
  }
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

/** Who opened an endpoint: `unnamed` when no record says, `unreadable` when it cannot be read. */
export type EndpointHolder = ProcessOwner | 'unnamed' | 'unreadable';

/**
 * True when a failed connection to an endpoint proves nothing owns its run: the one rule
 * every probe, watch, stop and takeover judges by.
 *
 * - ENOENT: no socket or pipe. That is proof whatever process is alive, because an owner
 *   removes its endpoint when it ends the run and can live on, as a server does.
 * - ECONNREFUSED: a socket a dead owner left, or a live one that stopped accepting. macOS
 *   refuses once 128 connections are queued, and every probe that gave up stays queued. So
 *   it is proof only when the `holder` that opened the endpoint is gone too.
 *
 * Anything else leaves an owner possible, such as EBUSY from a Windows pipe in use.
 */
export function provesNoListener(error: NodeJS.ErrnoException, holder: EndpointHolder): boolean {
  if (error.code === 'ENOENT') return true;
  if (error.code !== 'ECONNREFUSED' || holder === 'unreadable') return false;
  return holder === 'unnamed' || isLocalOwnerProvablyGone(holder);
}

/** The process that opened `runId`'s endpoint, as its lock names it; older locks are empty. */
export function endpointHolder(runId: string): EndpointHolder {
  const lockPath = runLiveOwnerLockPath(runId);
  let recorded: string;
  try {
    recorded = readFileSync(lockPath, 'utf8');
  } catch (error) {
    return isNodeError(error) && error.code === 'ENOENT' ? 'unnamed' : 'unreadable';
  }
  try {
    return parseProcessOwner(JSON.parse(recorded), lockPath);
  } catch {
    return 'unnamed';
  }
}

/**
 * What an operator does about an owner that can neither be asked nor ruled out. It never
 * says to stop a pid unchecked: the system may have given it to another process since.
 */
export function unprovenOwnerAdvice(runId: string): string {
  const owner = endpointHolder(runId);
  const holder =
    typeof owner === 'object' ? `pid ${String(owner.pid)}` : 'the process recorded for the run';
  return (
    `Try again. If that does not help, check whether ${holder} is an Archon process that was ` +
    'already running when the run last made progress. If it is, stop it and try again.' +
    (process.platform === 'win32'
      ? ''
      : ` If it is not, the run's process is gone: remove ${runLiveOwnerPath(runId)} and try again.`)
  );
}

/**
 * The way into `archon update` from its command line: the flags, the install the running
 * Archon is (`updateEntry`) and the CLI the update and its checks run, then the update itself
 * (`updateInstall`) and its printed report.
 */
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { archonCliInvocation, stableExecutable } from '@archon/paths/cli-command';
import {
  homebrewPrefix,
  resolveInstallKind,
  type InstallKind,
  type InstallKindInput,
} from '@archon/paths/install-kind';
import { readImageBuild } from '@archon/paths/image-build';
import { pathFrom } from '../routes/context';
import { writeStdout } from '../utils/stdout';
import { updateInstall, type UpdateDeps, type UpdateEntry, type UpdateFlags } from './update';
import { onMount } from './update-image';
import { renderResult } from './update-report';
import type { PlainExit } from '../utils/exit-codes';

/** The checkout this CLI runs from: the repository root above `packages/cli`. */
export function runningCheckout(): string {
  // Real path, so `archon` on PATH, which resolves through links, compares with it.
  return realpathSync(resolve(import.meta.dir, '..', '..', '..', '..'));
}

/**
 * Where the pre-upgrade backup goes by default: beside the home (`~/.archon-backups` for
 * `~/.archon`), so deleting the home does not delete its backup. In Docker, in the user's home:
 * beside `/.archon` is the container's own layer, which goes with the container.
 */
function defaultBackupDir(archonHome: string, installKind: InstallKind): string {
  const home = resolve(archonHome);
  return join(installKind === 'docker' ? homedir() : dirname(home), `${basename(home)}-backups`);
}

/**
 * Every flag the CLI parsed, as argv again. Not `--ref`: the Docker update, which repeats them,
 * refuses it.
 */
function givenFlags(values: Record<string, unknown>): string[] {
  return Object.entries(values).flatMap(([name, value]) => {
    if (name === 'ref' || value === undefined || value === false) return [];
    return value === true ? [`--${name}`] : [`--${name}`, String(value)];
  });
}

export function parseUpdateFlags(
  values: Record<string, unknown>,
  archonHome: string,
  cwd: string,
  installKind: InstallKind
): UpdateFlags {
  const text = (name: string) => (typeof values[name] === 'string' ? values[name] : undefined);
  const waitMinutes = Number(text('wait-minutes') ?? '60');
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0)
    throw new Error(`--wait-minutes takes a number of minutes, got '${text('wait-minutes')}'`);
  const source = pathFrom(cwd, values['workflow-source']);
  return {
    dryRun: values['dry-run'] === true,
    ref: text('ref'),
    backupDir: pathFrom(cwd, values['backup-dir']) ?? defaultBackupDir(archonHome, installKind),
    waitMinutes,
    pollSeconds: 30,
    restartSeconds: 120,
    databaseBackedUp: values['database-backed-up'] === true,
    workflowSources: source === undefined ? [] : [source],
    given: givenFlags(values),
  };
}

export async function updateCommand(
  json: boolean,
  flags: UpdateFlags,
  entry: UpdateEntry
): Promise<PlainExit> {
  const result = await updateInstall(flags, entry);
  await writeStdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${renderResult(result)}\n`);
  return result.ok ? 0 : 1;
}

/** The running Archon, as the route reads it from its process. */
export interface RunningArchon extends InstallKindInput {
  /** The version this build reports. */
  version: string;
  /** The directory the CLI loaded its environment from, as a real path. */
  cwd: string;
}

/**
 * How the update reaches this install: its kind, and the CLI the update and its checks run. A
 * release binary runs as its executable path, so after the swap every command runs the new
 * binary; a Homebrew binary runs as `<prefix>/bin/archon` (`stableExecutable`), the link
 * `brew upgrade` repoints, for the same reason.
 */
export function updateEntry(
  running: RunningArchon,
  archonHome: string,
  connect: (archon: [string, ...string[]]) => Promise<UpdateDeps>
): UpdateEntry {
  const installKind = resolveInstallKind(running);
  if (installKind === 'docker')
    return {
      installKind,
      version: running.version,
      release: readImageBuild()?.release ?? null,
      home: archonHome,
      invokedFrom: running.cwd,
      onMount,
      connect: () => connect(archonCliInvocation()),
    };
  if (installKind === 'homebrew') {
    const executable = stableExecutable(running.execPath);
    // The brew of the prefix this keg sits under, so a launchd job and a shell find the same.
    const prefix = homebrewPrefix(running.execPath);
    const brew = prefix === undefined ? undefined : join(prefix, 'bin', 'brew');
    return {
      installKind,
      executable,
      brew: brew !== undefined && existsSync(brew) ? brew : null,
      version: running.version,
      invokedFrom: running.cwd,
      connect: () => connect([executable]),
    };
  }
  if (installKind === 'quick-installer')
    return {
      installKind,
      executable: running.execPath,
      version: running.version,
      invokedFrom: running.cwd,
      connect: () => connect([running.execPath]),
    };
  const checkout = runningCheckout();
  return {
    installKind,
    checkout,
    invokedFrom: running.cwd,
    connect: () => connect(archonCliInvocation()),
  };
}

/** `archon update` from its command line. */
export async function updateFromCommandLine(
  values: Record<string, unknown>,
  archonHome: string,
  /** The invocation's directory, which a relative path flag is read from. */
  cwd: string,
  running: RunningArchon,
  connect: (archon: [string, ...string[]]) => Promise<UpdateDeps>
): Promise<PlainExit> {
  const entry = updateEntry(running, archonHome, connect);
  const flags = parseUpdateFlags(values, archonHome, cwd, entry.installKind);
  return updateCommand(values.json === true, flags, entry);
}

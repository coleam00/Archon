/**
 * What tells an operator that their install still names the hand-written sources file Archon
 * no longer reads: the variable `ARCHON_WEBHOOK_SOURCES`, a wake job that passes `--sources`,
 * or a watcher of an older Archon that loaded it. Every report of it is built here, and only
 * `archon event move` reads the file.
 */
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { readWakeLastPass } from './wake-last-pass';

/** The command that moves the old file into the owned set, and finishes a move begun. */
export const EVENT_MOVE_COMMAND = 'archon event move';

export const OLD_SOURCES_VARIABLE = 'ARCHON_WEBHOOK_SOURCES';

/** The file the variable names in `env`; blank counts as unset. */
export function oldSourcesPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[OLD_SOURCES_VARIABLE]?.trim() || undefined;
}

/** The file a command line passes with `--sources`, such as an installed wake job's. */
export function sourcesArgument(programArguments: readonly string[]): string | undefined {
  const at = programArguments.indexOf('--sources');
  return at === -1 ? undefined : programArguments[at + 1]?.trim() || undefined;
}

/** How an install still names the old file: by whom, and which file. */
export interface OldSourcesUse {
  by: 'variable' | 'argument' | 'watcher';
  path: string;
}

const USED_BY: Record<OldSourcesUse['by'], string> = {
  variable: `${OLD_SOURCES_VARIABLE} names this file`,
  argument: 'a wake watcher or its installed job passes this file with --sources',
  watcher: 'the installed wake watcher last loaded this file, so it runs an older Archon',
};

/** One report per file still named, saying every way it is. */
export function oldSourcesNotices(uses: readonly OldSourcesUse[]): TriggerFileReport[] {
  return [...new Set(uses.map(({ path }) => path))].map(path => ({
    file: path,
    reason: `${[...new Set(uses.filter(use => use.path === path).map(({ by }) => USED_BY[by]))].join(', and ')}, but Archon no longer reads it: event sources and bindings live in ARCHON_HOME/events, so nothing in it runs`,
    fix: EVENT_MOVE_COMMAND,
  }));
}

/** The ways this process's environment and the installed wake job's record name the old file. */
export async function oldSourcesUses(
  env: NodeJS.ProcessEnv = process.env
): Promise<OldSourcesUse[]> {
  const named = oldSourcesPath(env);
  const recorded = await readWakeLastPass();
  const loaded = recorded.kind === 'read' ? recorded.pass.sources?.trim() : undefined;
  return [
    ...(named === undefined ? [] : [{ by: 'variable' as const, path: named }]),
    ...(loaded ? [{ by: 'watcher' as const, path: loaded }] : []),
  ];
}

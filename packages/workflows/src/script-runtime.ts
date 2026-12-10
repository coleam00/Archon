import { findableCommand } from '@archon/paths/owned-tree';

export type ScriptRuntime = 'bun' | 'uv';

const EXTENSION_RUNTIME_MAP: Readonly<Partial<Record<string, ScriptRuntime>>> = {
  '.ts': 'bun',
  '.js': 'bun',
  '.py': 'uv',
};

export function getRuntimeForExtension(ext: string): ScriptRuntime | undefined {
  return EXTENSION_RUNTIME_MAP[ext];
}

/** The file extensions a runtime runs, in declaration order (`.ts`, `.js` for bun). */
export function extensionsForRuntime(runtime: ScriptRuntime): string[] {
  return Object.entries(EXTENSION_RUNTIME_MAP)
    .filter(([, mapped]) => mapped === runtime)
    .map(([ext]) => ext);
}

/** How to install each runtime, for a check that finds it missing. */
export const SCRIPT_RUNTIME_INSTALL_HINTS: Readonly<Record<ScriptRuntime, string>> = {
  bun: 'Install bun: https://bun.sh — or run: curl -fsSL https://bun.sh/install | bash',
  uv: 'Install uv: https://docs.astral.sh/uv/getting-started/installation/ — or run: curl -LsSf https://astral.sh/uv/install.sh | sh',
};

/**
 * Whether a script run on this host would find `runtime`. It is the spawn's own lookup on
 * the env a host run gets (the project's `env:` over the process env, as `runSubprocess`
 * merges it), so doctor, `archon validate` and the run cannot disagree.
 */
export function scriptRuntimeOnHostPath(
  runtime: ScriptRuntime,
  envVars?: Readonly<Record<string, string>>
): boolean {
  return findableCommand(runtime, { env: { ...process.env, ...envVars } });
}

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

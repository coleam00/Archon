/** The Claude Code mod shapes this plugin reads; see `scripts/fixtures/claude-code-mods.d.ts`. */
export interface ModProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ModProcessSpawnRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface ModProcessChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ModProcessSpawnResult {
  /** The child's exit status, or null when a signal ended it. */
  code: number | null;
  /** What ended the child from outside, or null when it exited on its own. */
  signal: string | null;
}

export interface ModProcessStream extends AsyncIterable<ModProcessChunk | string> {
  /** Resolves with how the child ended once the stream has been read to its end. */
  result: Promise<ModProcessSpawnResult>;
}

/** Why a watch ended, or null when it exited cleanly on its own. */
export function watchExitDiagnostic(
  exit: ModProcessSpawnResult | null,
  stderr: string
): string | null {
  if (exit === null) return null;
  const ended =
    exit.signal !== null
      ? `signal ${exit.signal}`
      : exit.code !== null && exit.code !== 0
        ? `exit code ${String(exit.code)}`
        : null;
  if (ended === null) return null;
  return stderr.length > 0 ? `watch ended with ${ended}: ${stderr}` : `watch ended with ${ended}`;
}

export interface ModUiOpenOptions {
  id: string;
  title: string;
  focus?: boolean;
  closeOnEscape?: boolean;
  placement?: 'dock' | 'inline';
  rows?: number;
}

export interface ModUiElements {
  Box: (props: Record<string, unknown>) => unknown;
  Text: (props: Record<string, unknown>) => unknown;
  Button: (props: Record<string, unknown>) => unknown;
  Input: (props: Record<string, unknown>) => unknown;
}

export interface ModUiRenderEvent {
  requestId?: string;
  component?: string;
}

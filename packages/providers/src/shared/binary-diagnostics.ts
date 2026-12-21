import { redactCredentialValues } from '@archon/paths/credential-redaction';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProviderDiagnostics } from '@archon/provider-contract';

const execFileAsync = promisify(execFile);

type DiagnosticCheck = ProviderDiagnostics['checks'][number];

/** A provider's judgement of its binary's `--version` output, for the row's status and text. */
export type VersionAssessment = {
  status: Exclude<DiagnosticCheck['status'], 'skip'>;
  message: string;
};

/**
 * Resolve a provider binary and spawn it with `--version`. Without `assess` a binary that
 * spawns is `ok`; with it, the provider judges the version output it printed.
 */
export async function diagnoseBinary(
  id: string,
  label: string,
  resolve: () => Promise<{ path: string; source: string } | undefined>,
  signal: AbortSignal,
  assess?: (versionOutput: string) => VersionAssessment
): Promise<ProviderDiagnostics> {
  try {
    signal.throwIfAborted();
    const binary = await resolve();
    if (!binary)
      return {
        checks: [
          { id, label, status: 'skip', message: 'dev mode (SDK resolves via node_modules)' },
        ],
      };
    const { stdout } = await execFileAsync(binary.path, ['--version'], { timeout: 5000, signal });
    if (!assess) {
      const message = `${binary.path} (via ${binary.source}, spawns OK)`;
      return { checks: [{ id, label, status: 'ok', message }] };
    }
    const { status, message } = assess(stdout);
    return {
      checks: [{ id, label, status, message: `${binary.path} (via ${binary.source}): ${message}` }],
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      checks: [
        {
          id,
          label,
          status: 'fail',
          message: `${label} could not resolve or spawn: ${redactCredentialValues(error instanceof Error ? error.message : String(error))}`,
          remedy: 'Install the provider CLI or configure its binary path',
        },
      ],
    };
  }
}

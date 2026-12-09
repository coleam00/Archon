// @archon-test-isolated
/**
 * The attention operations through the CLI: each input goes in as `--data-file`, and the
 * outcome is read back from stdout and the exit code, as a script would read them.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  runAttentionConformance,
  type AttentionSurfaceOutcome,
} from '@archon/core/operations/attention-operations.conformance';
import { captureCommand } from '../test-support/command';
import { ATTENTION_REFUSAL_EXIT, runAttentionOperation } from './attention-operations';

const track = trackTempRoots();

runAttentionConformance('the CLI', ({ deps, store }) => {
  return {
    call: async (op, input) => {
      const file = join(
        track(await mkdtemp(join(tmpdir(), 'archon-attention-cli-'))),
        'input.json'
      );
      await writeFile(file, JSON.stringify(input));
      const { status, stdout, stderr } = await captureCommand({}, () =>
        runAttentionOperation({ ...deps, store }, op, { 'data-file': file }, true)
      );
      const printed = JSON.parse(stdout) as { ok: boolean } & Record<string, unknown>;
      if (printed.ok) {
        if (status !== 0) throw new Error(`ok with exit ${String(status)}: ${stderr}`);
        const { ok: _ok, ...result } = printed;
        return { ok: true, result };
      }
      const outcome = printed as unknown as Extract<AttentionSurfaceOutcome, { ok: false }>;
      if (status !== ATTENTION_REFUSAL_EXIT[outcome.refusal.code])
        throw new Error(`refusal ${outcome.refusal.code} exited ${String(status)}: ${stderr}`);
      return outcome;
    },
  };
});

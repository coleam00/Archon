// @archon-test-isolated
/**
 * The attention operations through the CLI's command layer: each input goes in as JSON, as
 * `--data-file` carries it, so a key the operation does not take reaches its schema, and the
 * outcome is read back from stdout and the exit code, as a script would read them. Which
 * flags each command takes is the route's (`ATTENTION_COMMAND_ROUTES`): `answer` takes no
 * `--data-file`, and `cli.test.ts` proves the route refuses it.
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
import { ATTENTION_REFUSAL_EXIT, runAttentionCommand } from './attention-operations';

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
        runAttentionCommand({ ...deps, store }, op, { 'data-file': file }, true)
      );
      const printed = JSON.parse(stdout) as { ok: boolean } & Record<string, unknown>;
      if (printed.ok) {
        if (status !== 0) throw new Error(`ok with exit ${String(status)}: ${stderr}`);
        const { ok: _ok, ...result } = printed;
        return { ok: true, result };
      }
      const outcome = printed as unknown as Extract<AttentionSurfaceOutcome, { ok: false }>;
      if (status !== ATTENTION_REFUSAL_EXIT)
        throw new Error(`refusal ${outcome.refusal.code} exited ${String(status)}: ${stderr}`);
      return outcome;
    },
  };
});

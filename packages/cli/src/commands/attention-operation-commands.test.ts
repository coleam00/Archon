// @archon-test-isolated
/**
 * Every attention operation's CLI command, as `ATTENTION_OPERATION_COMMANDS` maps it, reaches
 * that operation's `run` through the CLI's own dispatch, and prints its refusal with the
 * refusal's exit code.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  attentionOperations,
  type AttentionOperationName,
} from '@archon/core/operations/attention-operations';
import { captureCli } from '../test-support/command';
import { ATTENTION_OPERATION_COMMANDS, ATTENTION_REFUSAL_EXIT } from './attention-operations';

const track = trackTempRoots();
const names = Object.keys(ATTENTION_OPERATION_COMMANDS) as AttentionOperationName[];

test.each(names)('the %s command routes to its operation', async name => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-attention-commands-')));
  const refusal = { code: 'unknown_ref', message: 'Nothing here.' } as const;
  const run = spyOn(attentionOperations[name], 'run').mockResolvedValue({
    ok: false,
    refusal,
  });
  try {
    const argv = [...ATTENTION_OPERATION_COMMANDS[name].argv, '--ref', 'ask:a1', '--json'];
    const { status, stdout } = await captureCli([...argv, '--cwd', home], { ARCHON_HOME: home });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toEqual({ ref: 'ask:a1' });
    expect(run.mock.calls[0]?.[3]).toBe('cli');
    expect(JSON.parse(stdout)).toEqual({ ok: false, refusal });
    expect(status).toBe(ATTENTION_REFUSAL_EXIT.unknown_ref);
  } finally {
    run.mockRestore();
  }
});

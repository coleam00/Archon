// @archon-test-isolated
/**
 * Every attention operation's CLI command, as its operator-table entry's CLI address names
 * it, reaches that operation's `run` through the CLI's own dispatch, and prints its refusal
 * with the refusal's exit code.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { attentionOperationEntries } from '@archon/core/operations/attention-operations';
import { operationNames } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { captureCli } from '../test-support/command';

const track = trackTempRoots();
const names = operationNames(attentionOperationEntries);

/**
 * What each command is given and the input its operation receives: a ref, and for label an
 * edit, or its input schema refuses it; the feed takes its mode flag and a cursor.
 */
const BY_REF = { argv: ['--ref', 'ask:a1'], input: { ref: 'ask:a1' } };
const CASES: Partial<Record<(typeof names)[number], { argv: string[]; input: object }>> = {
  label: {
    argv: [...BY_REF.argv, '--set', 'class=ci'],
    input: { ...BY_REF.input, set: { class: 'ci' } },
  },
  attentionFeed: { argv: ['--wait', '--after', 'c1'], input: { after: 'c1' } },
};

test.each(names)('the %s command routes to its operation', async name => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-attention-commands-')));
  const refusal = { code: 'unknown_ref', message: 'Nothing here.' } as const;
  const run = spyOn(operatorOperations[name], 'run').mockResolvedValue({
    ok: false,
    refusal,
  });
  try {
    const given = CASES[name] ?? BY_REF;
    const argv = [...operatorOperations[name].cli.command, ...given.argv, '--json'];
    const { status, stdout } = await captureCli([...argv, '--cwd', home], { ARCHON_HOME: home });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toEqual(given.input);
    expect(run.mock.calls[0]?.[3]).toBe('cli');
    expect(JSON.parse(stdout)).toEqual({ ok: false, refusal });
    expect(status).toBe(2);
  } finally {
    run.mockRestore();
  }
});

test.each([
  [['workflow', 'withdraw', '--ref', 'ask:a1', '--choose', 'keep'], '--choose'],
  [['workflow', 'withdraw', '--ref', 'ask:a1', '--text', 'why'], '--text'],
  [['workflow', 'answer', '--ref', 'ask:a1', '--withdraw', 'ask:a2'], '--withdraw'],
  [['workflow', 'attention', '--ref', 'ask:a1', '--all'], '--all'],
  [['workflow', 'answer', '--ref', 'ask:a1', '--occurrence', 'p1'], '--occurrence'],
  // A ref is read across the install: a project scope would be silently ignored.
  [['workflow', 'withdraw', '--ref', 'ask:a1', '--chat-project-id', 'p1'], '--chat-project-id'],
  // A wait answers once; the stream and the list are other modes, never merged into it.
  [['workflow', 'attention', '--wait', '--watch'], '--watch'],
  [['workflow', 'attention', '--wait', '--all'], '--all'],
  [['workflow', 'attention', '--wait', '--as', 'me'], '--as'],
  [['workflow', 'attention', '--wait', '--chat-project-id', 'p1'], '--chat-project-id'],
])('%p is refused for %s, and no operation runs', async (argv, flag) => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-attention-commands-')));
  const runs = names.map(name => spyOn(operatorOperations[name], 'run'));
  try {
    const { status, stdout } = await captureCli([...argv, '--json', '--cwd', home], {
      ARCHON_HOME: home,
    });
    expect(status).toBe(1);
    expect((JSON.parse(stdout) as { error: string }).error).toContain(`${flag} does not apply`);
    for (const run of runs) expect(run).not.toHaveBeenCalled();
  } finally {
    for (const run of runs) run.mockRestore();
  }
});

// The form `workflow signal` had before it took a ref: refused before anything runs.
test.each([
  [['workflow', 'signal', '0a63be1c-4c53-44d3-9126-e6db59d126fd']],
  [['workflow', 'signal', '0a63be1c-4c53-44d3-9126-e6db59d126fd', '--event', 'ready']],
  [['workflow', 'signal', '--ref', 'r', '--event', 'ready']],
  [['workflow', 'signal', '--ref', 'r', '--occurrence', 'p1']],
  [['workflow', 'signal', '--ref', 'r', '--resume-at', '2026-12-11T10:00:00.000Z']],
  [['workflow', 'signal', '--ref', 'r', '--data', '{}']],
])('%p is refused, and no signal runs', async argv => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-signal-commands-')));
  const run = spyOn(operatorOperations['wait-signal'], 'run');
  try {
    const { status } = await captureCli([...argv, '--json', '--cwd', home], {
      ARCHON_HOME: home,
    });
    expect(status).toBe(1);
    expect(run).not.toHaveBeenCalled();
  } finally {
    run.mockRestore();
  }
});

test('an input the schema refuses is input_invalid before the caller is resolved', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-attention-commands-')));
  const file = join(home, 'answer.json');
  await writeFile(file, '{}');
  // A node's call with no node identity cannot be resolved; the input is refused first.
  const { status, stdout } = await captureCli(
    ['workflow', 'answer', '--data-file', file, '--json', '--cwd', home],
    { ARCHON_HOME: home, WORKFLOW_ID: 'run-without-identity' }
  );
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, refusal: { code: 'input_invalid' } });
  expect(status).toBe(2);
});

test('--chat-project-id on a ref is refused with the text it has always had', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-attention-commands-')));
  const { status, stdout } = await captureCli(
    ['workflow', 'withdraw', '--ref', 'ask:a1', '--chat-project-id', 'p1', '--json', '--cwd', home],
    { ARCHON_HOME: home }
  );
  expect(status).toBe(1);
  expect((JSON.parse(stdout) as { error: string }).error).toBe(
    '--chat-project-id does not apply to a ref: a ref names one item across the install, and project scope on refs comes in a later change.\n' +
      'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]'
  );
});

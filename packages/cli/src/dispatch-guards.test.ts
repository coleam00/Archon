import { describe, expect, it } from 'bun:test';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { DRY_RUN_COMMANDS, modeOf } from './accepted-flags';
import { rejectInDryRun } from './dispatch-guards';

/** `workflow attention --watch` as the words and the flags it is typed with. */
function argvOf(line: string): [string[], Record<string, true>] {
  const words = line.split(' ');
  const flags = words.filter(word => word.startsWith('--')).map(word => [word.slice(2), true]);
  return [words.filter(word => !word.startsWith('--')), Object.fromEntries(flags)];
}

describe('rejectInDryRun', () => {
  it.each([
    'hold set --install',
    'item end',
    'project add',
    'trigger add',
    'trigger drain',
    'start execute',
    'trigger remove',
    'trigger schedule install',
    'trigger schedule remove',
    'workflow run',
    'workflow run --internal-resume-run',
    'workflow try',
  ])('refuses %s, which can change the install', line => {
    const refusal = rejectInDryRun(...argvOf(line));
    expect(refusal?.code).toBe('dry_run');
    expect(refusal?.message).toMatch(/^archon .* does not work in a dry run/);
    expect(refusal?.message).not.toContain('WORKFLOW_ID');
  });

  it.each(['hold list', 'state get', 'state get --raw', 'trigger fire', 'workflow get'])(
    'allows %s',
    line => {
      expect(rejectInDryRun(...argvOf(line))).toBeUndefined();
    }
  );

  it('decides an operation added later by its readOnly alone', () => {
    const { holdList, holdSet } = operatorDeclarations;
    const at = (word: string) => ({ command: ['later', word], input: {} }) as const;
    const later = {
      laterRead: { ...holdList, cli: at('read') },
      laterWrite: { ...holdSet, cli: at('write') },
    };
    expect(rejectInDryRun(['later', 'read'], {}, later)).toBeUndefined();
    expect(rejectInDryRun(['later', 'write'], {}, later)?.message).toStartWith(
      'archon later write'
    );
  });

  it('lists only command modes that exist', () => {
    const listed = DRY_RUN_COMMANDS.map(line => modeOf(...argvOf(line)));
    expect(listed.map(mode => mode?.kind === 'command' && mode.path)).toEqual([
      ...DRY_RUN_COMMANDS,
    ]);
  });
});

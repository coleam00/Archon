import { describe, expect, it } from 'bun:test';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { DRY_RUN_COMMANDS, declaredPaths, flagModesOf, modeOf } from './accepted-flags';
import { rejectFlags, rejectInDryRun } from './dispatch-guards';
import { helpEntries } from './help';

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

describe('rejectFlags counts the words of a command', () => {
  const FREE_WORDS = ['chat', 'continue', 'help', 'plugin search', 'provider add'];
  /** The modes whose help line does not show how many words they read, with that number. */
  const NOT_IN_HELP: Readonly<Record<string, number>> = {
    'home backup-schedule run': 0,
    'isolation cleanup': 0,
    'isolation cleanup schedule run': 0,
    version: 0,
    'workflow attention --watch': 0,
    'workflow run --internal-resume-run': 0,
    'workflow wait': 1,
    'workflow wake schedule install': 0,
    'workflow wake schedule remove': 0,
    'workflow wake schedule status': 0,
  };
  const modes = declaredPaths().flatMap(path => [
    ...(modeOf(path.split(' '), {})?.kind === 'command' ? [path] : []),
    ...flagModesOf(path).map(flag => `${path} --${flag}`),
  ]);

  /** How many words the help line of `mode` shows after its path, or undefined without one. */
  function documentedWords(mode: string): number | undefined {
    const [path = '', flag] = mode.split(' --');
    const words = path.split(' ');
    for (const { kind, spec } of helpEntries) {
      // A group's line lists its subcommands, not the words they read.
      if (kind === 'group') continue;
      if (flag !== undefined && !new RegExp(`--${flag}(?![\\w-])`).test(spec)) continue;
      const shown = spec
        .replace(/\(--[^)]*\)|\[--[^\]]*\](\.\.\.)?|--[\w-]+( <\S+)?/g, '')
        .trim()
        .split(/\s+/);
      // `install|remove|status` is one line for three commands.
      const names = (word: string, index: number): boolean =>
        shown[index]?.replace(/^<|>$/g, '').split('|').includes(word) === true;
      if (words.every(names)) return shown.length - words.length;
    }
    return undefined;
  }

  it.each(modes.filter(mode => !FREE_WORDS.includes(mode)))(
    '%s takes the words its help shows, and not one more',
    mode => {
      const count = NOT_IN_HELP[mode] ?? documentedWords(mode);
      if (count === undefined) throw new Error(`No help line shows the words of ${mode}`);
      const [path, flags] = argvOf(mode);
      const full = [...path, ...Array.from({ length: count }, (_, index) => `word${index}`)];
      expect(rejectFlags(full, flags)).toBeUndefined();
      expect(rejectFlags([...full, 'surplus'], flags)).toBeDefined();
    }
  );

  it.each(FREE_WORDS)('%s takes any number of words', command => {
    // The words of `help` are a command's.
    const words = command === 'help' ? ['workflow', 'list', 'a', 'b'] : ['a', 'b', 'c', 'd'];
    expect(rejectFlags([...command.split(' '), ...words], {})).toBeUndefined();
  });

  it('counts from the operation a flag selects, not from a longer command path', () => {
    const words = ['isolation', 'cleanup', 'schedule', 'install'];
    expect(rejectFlags(words, { days: '3' })).toStartWith("'schedule' does not apply");
  });
});

import { describe, it, expect } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { cliForgeJsonSchemas } from '@archon/forge';
import { forgeRequestSchema } from '@archon/forge/operations';
import { convertOutputSchema } from '@archon/workflows/output-types/schema-to-ts';
import { z } from 'zod';
import {
  formatSpecLine,
  helpEntries,
  helpOperations,
  helpOptionGroups as helpOptionGroupsWith,
  type HelpFacts,
  renderHelp as renderHelpWith,
  renderHelpFor as renderHelpForWith,
  usageFor as usageForWith,
} from './help';
import { callerRefusals, commandFacts, commandRefusals } from './help-table/command-refusals';
import { inputText, operationFacts, resultOutline } from './help-table/operation-facts';
import { forgeRequestHelp } from './help-table/forge-request';
import { kebab } from '@archon/core/operations/operation-names';
import { cliArgOptions, SHARED_FLAGS } from './args';
import {
  type AnyOperation,
  type OperationDeclaration,
  operationRefusals,
  PERMISSION_PHRASES,
} from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { itemOpenMessage, type OpenItem } from '@archon/core/operations/item-open-refusal';
import {
  ACCEPTED_FLAGS,
  COMMAND_FLAGS,
  hasOwnDocument,
  declaredCommand,
  declaredPaths,
  modeOf,
  UNADVERTISED_PATHS,
} from './accepted-flags';
import { rejectFlags } from './dispatch-guards';
import { inputFlagSpec, operationSpec, takesDataFile } from './routes/operator-operations';
import { flagNameOf, flagsIn, OPERATION_FLAG_ROWS, orderedFlags } from './help-table/options';
import { attachmentCommands } from './attachment-commands';
import { DETACHED_RUN_FAILED_EXIT_CODE } from './utils/exit-codes';
import { removeTempTree } from '@archon/paths/test-utils';
import { captureCli } from './test-support/command';

// Help as the CLI renders it: with the text of each operation input it shows.
type Values = Readonly<Record<string, unknown>>;
const helpOptionGroups = (argv: readonly string[], values: Values = {}) =>
  helpOptionGroupsWith(argv, values, { input: inputText });
const renderHelp = (command?: string, subcommand?: string): string =>
  renderHelpWith(command, subcommand, undefined, { input: inputText });
const renderHelpFor = (
  argv: readonly string[],
  values: Values = {},
  facts: HelpFacts = {}
): string => renderHelpForWith(argv, values, { ...facts, input: inputText });
const usageFor = (argv: readonly string[]): string => usageForWith(argv, {}, { input: inputText });

function indentType(type: string): string {
  return type.replace(/^/gm, '  ');
}

/** The `--data` templates of the request examples in a forge operation's scoped help. */
function exampleTemplates(help: string, subcommand: string): string[] {
  const prefix = `  archon forge ${subcommand} --data '`;
  const lines = help.split('\n').filter(l => l.startsWith(prefix));
  expect(lines.length, `no request example in forge ${subcommand} --help`).toBeGreaterThan(0);
  return lines.map(line => line.slice(prefix.length, -1));
}

/** A template as a tree, each bare `<...>` placeholder read as the string it shows. */
function templateData(template: string): unknown {
  return JSON.parse(template.replace(/<[^<>"]+>/g, token => JSON.stringify(token)));
}

/**
 * The `Options:` block that `archon <argv...> --help` prints.
 *
 * Scoped-flag assertions target this slice rather than the whole render. A flag
 * name or wording that also appears in the entry's `spec` or Commands-block
 * description would otherwise keep the test green with the entry's
 * `scopedFlags` deleted, which is the fake guard #3153 recorded for
 * `isolation cleanup --merged`. Deleting a
 * `scopedFlags` entry drops its line from this slice; deleting the whole block
 * suppresses the section and fails the marker assertion below.
 */
function scopedHelpOptions(argv: string[], values: Record<string, unknown> = {}): string {
  const output = renderHelpFor(argv, values);
  const marker = '\nOptions:\n';
  const start = output.indexOf(marker);
  expect(start, `no Options block in 'archon ${argv.join(' ')} --help'`).toBeGreaterThanOrEqual(0);
  const body = output.slice(start + marker.length);
  const end = body.indexOf('\n\n');
  return end === -1 ? body : body.slice(0, end);
}

it("renders every scopedFlags entry in its command's own --help", () => {
  const owners = helpEntries.flatMap(entry =>
    entry.kind === 'command' && entry.scopedFlags ? [entry] : []
  );
  expect(owners.length).toBeGreaterThan(0);
  for (const { command, subcommand, scopedFlags = [] } of owners) {
    const argv = [command, ...(subcommand?.split(' ') ?? [])];
    // In the bare command's block, or in that of the mode the flag selects.
    const options = helpOptionGroups(argv).flatMap(({ flags }) => flags);
    for (const flag of scopedFlags) {
      const shown = options.filter(({ spec }) => spec === flag.spec);
      expect(shown, `archon ${argv.join(' ')} --help ${flag.spec}`).not.toBeEmpty();
      // An operation input's row has no text of its own; its operation's help is checked below.
      if ('description' in flag)
        expect(shown.map(({ description }) => description)).toContain(flag.description);
    }
  }
});

it('advertises only flags the strict parser accepts', () => {
  for (const { spec } of orderedFlags) {
    const name = flagNameOf(spec);
    expect(Object.hasOwn(cliArgOptions, name), `${spec} is missing from cliArgOptions`).toBe(true);
  }
});

describe('help shows only flags the command accepts', () => {
  /**
   * The argv positionals a help spec advertises: the literal words it starts with, each
   * `a|b` or `<a|b>` alternative its own invocation, after `base` when the spec is relative
   * to its entry.
   */
  const invocationsOf = (spec: string, base: readonly string[]): string[][] => {
    let invocations = [[...base]];
    for (const token of spec.split(/\s+/)) {
      const words = token
        .replace(/,$/, '')
        .replace(/^<(.*\|.*)>$/, '$1')
        .split('|');
      if (!words.every(word => /^[a-z][a-z0-9.-]*$/.test(word))) break;
      invocations = invocations.flatMap(invocation => words.map(word => [...invocation, word]));
    }
    return invocations;
  };

  /** The refusal the dispatch guard gives `archon <positionals>` with these flags, if any. */
  const refusal = (positionals: readonly string[], flags: readonly string[]): string | undefined =>
    rejectFlags(positionals, Object.fromEntries(flags.map(flag => [flag, true])));

  /** The declared paths a help entry covers: its own, and those that extend it. */
  const commandsOf = (entry: string): string[] =>
    declaredPaths().filter(path => path === entry || path.startsWith(`${entry} `));

  /** False for a bare group, as `trigger <list|schedule|...>` names one: its commands have entries. */
  const namesNoGroup = (positionals: readonly string[]): boolean => {
    const { path, runs } = declaredCommand(positionals);
    return runs || path.length < positionals.length;
  };

  it('every declared command has a help entry', () => {
    const covered = new Set(
      helpEntries.flatMap(({ command, subcommand }) =>
        commandsOf([command, ...(subcommand === undefined ? [] : [subcommand])].join(' '))
      )
    );
    const missing = declaredPaths().filter(path => !covered.has(path));
    expect(missing.filter(path => !UNADVERTISED_PATHS.includes(path))).toEqual([]);
  });

  describe('the overview', () => {
    const lines = renderHelp().split('\n');
    const commands = lines.slice(lines.indexOf('Commands:') + 1);
    const bySpecLength = [...helpEntries].sort((a, b) => b.spec.length - a.spec.length);
    /** The entries `archon --help` prints, in order: a row starts at column 2, its description further in. */
    const listed = commands.slice(0, commands.indexOf('')).flatMap(line => {
      if (!/^ {2}\S/.test(line)) return [];
      const entry = bySpecLength.find(({ spec }) => `${line} `.startsWith(`  ${spec} `));
      return entry === undefined ? [] : [entry];
    });
    const specs = listed.map(({ spec }) => spec);
    const within = (path: string, prefix: string): boolean => `${path} `.startsWith(`${prefix} `);
    const words = (spec: string, base: readonly string[] = []): string[] =>
      // A bracketed word may be left out: `metrics [name]`.
      invocationsOf(spec.replace(/\[([a-z]+)\]/g, '$1'), base).map(path => path.join(' '));
    const groups = listed.flatMap(({ kind, spec }) => (kind === 'group' ? words(spec) : []));
    const inGroup = (path: string): boolean => groups.some(group => within(path, group));

    it('lists every command, or names it in the row of its group', () => {
      const named = listed.flatMap(entry =>
        entry.kind === 'command'
          ? [
              ...words(entry.spec),
              ...(entry.scopedFlags ?? []).flatMap(({ spec }) =>
                words(spec, [entry.command, ...(entry.subcommand?.split(' ') ?? [])])
              ),
            ]
          : []
      );
      const missing = declaredPaths({}).filter(
        path =>
          !path.startsWith('forge ') &&
          !UNADVERTISED_PATHS.includes(path) &&
          !inGroup(path) &&
          !named.some(shown => within(shown, path))
      );
      expect(missing).toEqual([]);
    });

    it('lists every operator operation, or names it in the row of its group', () => {
      const missing = Object.values<OperationDeclaration>(operatorDeclarations)
        .filter(({ cli }) => {
          const path = cli.command.join(' ');
          // `workflow attention` has one row for its list and its two operations.
          return path !== 'workflow attention' && !inGroup(path);
        })
        .map(({ cli }) => operationSpec(cli))
        .filter(spec => !specs.includes(spec));
      expect(missing).toEqual([]);
    });

    it('lists two forge commands: the rest are reached through `archon forge <operation> --help`', () => {
      expect(specs.filter(spec => within(spec, 'forge'))).toEqual([
        'forge resolve [--json]',
        'forge checks [--json]',
      ]);
    });

    it('lists no entry twice', () => {
      expect(specs.filter((spec, index) => specs.indexOf(spec) !== index)).toEqual([]);
    });

    it('prints usage, commands, options and examples in that order', () => {
      expect(lines.filter(line => /^\S.*:$/.test(line))).toEqual([
        'Usage:',
        'Commands:',
        'Options:',
        'Examples:',
      ]);
    });
  });

  it('every owner of a listed flag accepts it, and a flag no command owns is shared', () => {
    const shared: readonly string[] = SHARED_FLAGS;
    for (const { spec, owners = [] } of orderedFlags)
      for (const name of flagsIn(spec)) {
        if (owners.length === 0) expect(shared, spec).toContain(name);
        for (const { command, subcommand } of owners) {
          const path = [command, ...(subcommand?.split(' ') ?? [])].join(' ');
          const accepting = commandsOf(path).filter(
            words => refusal(words.split(' '), [name]) === undefined
          );
          expect(accepting, `${path}: ${spec}`).not.toEqual([]);
        }
      }
  });

  it('every entry is a declared command, and each invocation its synopsis and scoped help show accepts the flags it shows', () => {
    for (const entry of helpEntries) {
      const base = [entry.command, ...(entry.subcommand?.split(' ') ?? [])];
      expect(commandsOf(base.join(' ')), base.join(' ')).not.toEqual([]);
      const scopedFlags = entry.kind === 'command' ? (entry.scopedFlags ?? []) : [];
      for (const flag of [{ spec: entry.spec }, ...scopedFlags]) {
        // A synopsis names its command; a scoped spec is relative to its entry. The flags one
        // spec shows go in one argv, so they select the mode as dispatch would. `--json` has
        // its own test below: a synopsis may offer it in place of another flag.
        const relativeTo = flag.spec.startsWith(`${entry.command} `) ? [] : base;
        for (const positionals of invocationsOf(flag.spec, relativeTo).filter(namesNoGroup))
          expect(
            refusal(
              positionals,
              flagsIn(flag.spec).filter(name => name !== 'json')
            ),
            `${positionals.join(' ')}: ${flag.spec}`
          ).toBeUndefined();
      }
    }
  });

  const shared: readonly string[] = SHARED_FLAGS;
  /** The flags that are not shared, as each Options block of `archon <argv> --help` shows them, by its title. */
  const optionBlocks = (
    argv: readonly string[],
    values: Record<string, unknown> = {}
  ): Map<string, string[]> =>
    new Map(
      helpOptionGroups(argv, values).map(({ title, flags }) => [
        title,
        flags
          .flatMap(({ spec }) => flagsIn(spec))
          .filter(flag => !shared.includes(flag))
          .sort(),
      ])
    );
  const acceptedOf = (argv: readonly string[], values: Record<string, unknown>): string[] =>
    [...(modeOf(argv, values)?.flags ?? [])].filter(flag => !shared.includes(flag));

  /**
   * The flags that select an operation: its mode flag, its selecting input flag, or
   * `--data-file` where that carries its input (`takesDataFile`); and the title of its block in
   * the overview, when the command has another mode.
   */
  const selectionOf = (
    cli: OperationDeclaration['cli']
  ): { title: string | undefined; selector: Record<string, unknown> } => {
    if (cli.modeFlag !== undefined)
      return {
        title: `Options with --${cli.modeFlag.flag}:`,
        selector: { [cli.modeFlag.flag]: true },
      };
    if (cli.selectedBy === undefined) return { title: undefined, selector: { 'data-file': 'x' } };
    const flag = kebab(cli.selectedBy);
    const orDataFile = takesDataFile(cli) ? ' or --data-file' : '';
    return { title: `Options with --${flag}${orDataFile}:`, selector: { [flag]: 'x' } };
  };

  it("an operation's help lists exactly the flags its mode accepts, and the overview gives it its own block", () => {
    for (const { cli } of Object.values<OperationDeclaration>(operatorDeclarations)) {
      const argv = [...cli.command];
      const { title, selector } = selectionOf(cli);
      expect(modeOf(argv, selector)?.kind, argv.join(' ')).toBe('operation');
      const accepted = acceptedOf(argv, selector).sort();
      expect([...optionBlocks(argv, selector).values()], argv.join(' ')).toEqual([accepted]);
      // Bare, each mode is its own block: the command mode first, then the operation.
      const overview = optionBlocks(argv);
      // An operation no flag selects is its command's default mode: its block is `Options:`,
      // beside the blocks of any mode-flag operations on the same command.
      if (title === undefined) expect(overview.get('Options:'), argv.join(' ')).toEqual(accepted);
      else {
        expect(overview.get(title), argv.join(' ')).toEqual(accepted);
        const commandMode = acceptedOf(argv, {});
        for (const flag of overview.get('Options:') ?? []) expect(commandMode).toContain(flag);
      }
    }
  });

  it("an operation's help describes each input flag as its schema does", () => {
    const descriptionOf = (field: z.ZodType): string | undefined =>
      field.description ??
      (field instanceof z.ZodOptional ? descriptionOf(field.unwrap() as z.ZodType) : undefined);
    const inputs = (schema: z.ZodType): [string, z.ZodType][] =>
      schema instanceof z.ZodUnion
        ? schema.options.flatMap(option => inputs(option as z.ZodType))
        : Object.entries((schema as z.ZodObject).shape as Record<string, z.ZodType>);
    for (const { name, cli, input } of Object.values<AnyOperation>(operatorOperations)) {
      const rows = helpOptionGroups(cli.command, selectionOf(cli).selector).flatMap(
        ({ flags }) => flags
      );
      for (const [key, field] of inputs(input)) {
        const flag = cli.input[key];
        if (flag === undefined || key === cli.word) continue;
        const shown = rows.find(({ spec }) => spec === inputFlagSpec(key, flag))?.description;
        expect(shown?.replace(/\s+/g, ' '), `${name}.${key}`).toStartWith(
          descriptionOf(field) ?? 'a description on the schema'
        );
      }
    }
  });

  it('lists every flag a command path accepts', () => {
    for (const [path, flags] of Object.entries(ACCEPTED_FLAGS)) {
      // The argv an installed timer runs; no operator types it.
      if (path === 'home backup-schedule run') continue;
      const shown = [...optionBlocks(path.split(' ')).values()].flat();
      expect(shown, path).toEqual(
        expect.arrayContaining(flags.filter(flag => !shared.includes(flag)))
      );
    }
  });

  it('help with a mode selected, by a flag or a positional, shows only flags that mode accepts', () => {
    for (const entry of helpEntries) {
      const base = [entry.command, ...(entry.subcommand?.split(' ') ?? [])];
      const shown = new Set([...optionBlocks(base).values()].flat());
      // A word after a command that has subcommands is an unknown subcommand, which dispatch
      // refuses and which selects no mode (`trigger scratch`); elsewhere it is a positional.
      const positional =
        entry.subcommand !== undefined ||
        !helpEntries.some(e => e.command === entry.command && e.subcommand !== undefined);
      const selectors = [...shown].map((flag): [string[], Record<string, unknown>] => [
        base,
        { [flag]: 'x' },
      ]);
      if (positional) selectors.push([[...base, 'scratch'], {}]);
      for (const [argv, values] of selectors) {
        if (modeOf(argv, values) === undefined || rejectFlags(argv, values) !== undefined) continue;
        const accepted = acceptedOf(argv, values);
        for (const flag of [...optionBlocks(argv, values).values()].flat())
          expect(accepted, `${argv.join(' ')} ${JSON.stringify(values)}`).toContain(flag);
      }
    }
  });

  it('the usage of a wrong use is a line of its --help, with every flag its command declares', () => {
    // `isolation cleanup` prints the usage of the two operations it chooses between.
    const without = [...UNADVERTISED_PATHS, 'isolation cleanup'];
    for (const [path, flags] of Object.entries(COMMAND_FLAGS)) {
      const words = path.split(' ');
      if (without.includes(path) || hasOwnDocument(words[0])) continue;
      const usage = usageFor(words);
      const [line = ''] = usage.split('\n');
      const spec = line.replace('Usage: archon ', '');
      expect(
        helpEntries.map(entry => entry.spec),
        path
      ).toContain(spec);
      expect(renderHelpFor(words), path).toContain(`\n  ${spec}`);
      const shown = flagsIn(usage);
      for (const flag of flags) expect(shown, path).toContain(flag);
    }
  });

  it('a command accepts --json exactly when its usage shows [--json]', () => {
    for (const entry of helpEntries) {
      if (entry.kind === 'group') continue;
      for (const positionals of invocationsOf(entry.spec, []))
        expect(refusal(positionals, ['json']) === undefined, positionals.join(' ')).toBe(
          flagsIn(entry.spec).includes('json')
        );
    }
  });

  it('attention --watch is its own mode: its help omits the list flags it refuses', () => {
    const argv = ['workflow', 'attention'];
    const overview = [...optionBlocks(argv).values()].flat();
    const watch = { watch: true };
    const refused = overview.filter(flag => !acceptedOf(argv, watch).includes(flag));
    expect(refused).toEqual(expect.arrayContaining(['sort', 'count-by', 'since']));
    for (const flag of refused) expect(rejectFlags(argv, { ...watch, [flag]: 'x' })).toBeDefined();
    const shown = [...optionBlocks(argv, watch).values()].flat();
    for (const flag of refused) expect(shown).not.toContain(flag);
  });

  it('reads `<a|b>` alternatives in a synopsis as one invocation each', () => {
    expect(invocationsOf('trigger schedule <install|remove|status> --binding <file>', [])).toEqual([
      ['trigger', 'schedule', 'install'],
      ['trigger', 'schedule', 'remove'],
      ['trigger', 'schedule', 'status'],
    ]);
  });
});

describe('whose flag a description is', () => {
  const pathOf = ({ command, subcommand }: (typeof helpEntries)[number]): string[] => [
    command,
    ...(subcommand?.split(' ') ?? []),
  ];
  const row = (argv: string[], spec: string): string[] =>
    helpOptionGroups(argv)
      .flatMap(({ flags }) => flags)
      .find(flag => flag.spec === spec)
      ?.description.split('\n') ?? [];

  it("a group's help keeps each command's own description of a flag, labelled with the command", () => {
    const everywhere = new Set(Object.values(OPERATION_FLAG_ROWS).map(flag => flag.description));
    for (const group of new Set(helpEntries.map(entry => entry.command))) {
      const commands = new Map(
        helpEntries
          .filter(entry => entry.command === group && entry.kind !== 'group')
          .map(entry => [entry.subcommand ?? '', pathOf(entry)])
      );
      if (commands.size < 2) continue;
      const lines = helpOptionGroups([group])
        .flatMap(({ flags }) => flags)
        .flatMap(({ spec, description }) => description.split('\n').map(text => ({ spec, text })));
      for (const [subcommand, path] of commands)
        for (const { spec, description } of helpOptionGroups(path).flatMap(({ flags }) => flags)) {
          const [first = ''] = description.split('\n');
          const shown = lines.some(line => {
            if (line.spec !== spec || !line.text.endsWith(first)) return false;
            const label = line.text.slice(0, line.text.length - first.length);
            // Unlabelled only when it holds for every command of the group.
            if (label === '')
              return (
                everywhere.has(description) ||
                [...commands.values()].every(other =>
                  helpOptionGroups(other).some(({ flags }) =>
                    flags.some(flag => flag.spec === spec && flag.description === description)
                  )
                )
              );
            return label.replace(/: $/, '').split('|').includes(subcommand);
          });
          expect(shown, `${group}: ${path.join(' ')} ${spec}`).toBe(true);
        }
    }
  });

  /** The flags several commands explain, one row for each account. */
  const explainedByEach = orderedFlags.filter(
    ({ spec }) => orderedFlags.filter(other => other.spec === spec).length > 1
  );

  it("one command's help describes a flag in its own words, not another command's", () => {
    for (const { spec, description, owners = [] } of explainedByEach)
      for (const owner of owners) {
        const argv = [owner.command, ...(owner.subcommand?.split(' ') ?? [])];
        expect(row(argv, spec).join('\n'), `${argv.join(' ')}: ${spec}`).toBe(description);
      }
  });

  it('the overview labels each account of a flag with the commands it is about', () => {
    for (const { spec, description, owners = [] } of explainedByEach) {
      const [first = ''] = description.split('\n');
      const label = row([], spec)
        .find(line => line.endsWith(first))
        ?.slice(0, -first.length);
      for (const { command, subcommand = '' } of owners) {
        expect(label, spec).toContain(command);
        expect(label, spec).toContain(subcommand);
      }
    }
  });

  it("only one command's own help says what it prints and deletes", () => {
    const remove = renderHelpFor(['trigger', 'remove']);
    expect(remove).toContain(' Prints: ');
    expect(remove).toContain(' Deletes: ');
    for (const help of [renderHelp(), renderHelp('trigger')])
      expect(help).not.toMatch(/ (Prints|Deletes): /);
  });
});

it('shows workflow run as the runStart operation, with its file and follow flags', () => {
  const options = scopedHelpOptions(['workflow', 'run']);
  for (const flag of [
    '--workflow <name>',
    '--project <project>',
    '--input <name=value>',
    '--input-file <name=path>',
    '--config <path>',
    '--no-follow',
    '--no-queue',
  ])
    expect(options).toContain(flag);
  for (const removed of ['--dry-run', '--detach', '--folder', '--workflow-source', '--no-wait'])
    expect(options).not.toContain(removed);
});

it('shows the dry run and the local-source start as their own commands', () => {
  expect(scopedHelpOptions(['workflow', 'dry-run'])).toContain('--stubs <path>');
  const tryOptions = scopedHelpOptions(['workflow', 'try']);
  expect(tryOptions).toContain('--source <dir>');
  expect(tryOptions).toContain('--workflow <name>');
});

describe('the refusal of an order for an item in work', () => {
  type Read = NonNullable<OpenItem['read']>;
  const ordered = {
    item: { projectKey: 'acme/gadgets', key: 'ticket-1' },
    project: { id: 'cb-1', name: 'gadgets' },
    cwd: '/work/gadgets',
  };
  const read = (state: Read['standing']['state'], facts: Partial<Read> = {}): OpenItem => ({
    waiting: undefined,
    read: {
      standing: { runId: 'r1', state, pack: null },
      runs: [],
      queued: [],
      questions: [],
      waits: [],
      workOrder: null,
      ...facts,
    },
  });
  const run = (status: string) => ({ runs: [{ id: 'r1', status }] }) as Partial<Read>;
  const asked = (question: object) => ({ questions: [question] }) as Partial<Read>;
  const attention = 'archon workflow attention --project cb-1';
  const end = 'archon item end --project cb-1 --item ticket-1 --reason <why> --as <name>';

  /** Each state, the commands its refusal prints in order, and whether it can be ended at once. */
  const cases: [string, OpenItem, string[], boolean][] = [
    [
      'an unprepared start',
      { read: null, waiting: { startId: 's-1', receiptId: 'r-1', bindingId: 'build' } },
      ['archon start inspect s-1', 'archon start withdraw --start s-1', end],
      false,
    ],
    [
      'a running run',
      read('running', run('running')),
      ['archon workflow get r1', 'archon workflow cancel --run r1', end],
      false,
    ],
    [
      'a paused run',
      read('waiting', run('paused')),
      ['archon workflow get r1', 'archon workflow abandon --run r1', end],
      false,
    ],
    [
      'a queued start',
      read('queued', { queued: [{ requestId: 'q1', movesItem: true }] as Read['queued'] }),
      ['archon start inspect q1', 'archon start withdraw --start q1', end],
      false,
    ],
    [
      'an open wait',
      read('waiting', {
        waits: [{ event: 'merged', about: 'abc123', runId: 'r1' }] as Read['waits'],
      }),
      ['archon workflow runs --item-of r1', 'archon workflow withdraw --ref wait:r1', end],
      false,
    ],
    ['an open question', read('waiting', asked({ kind: 'ask' })), [attention, end], false],
    [
      'a failure with an unknown outcome',
      read(
        'failed',
        asked({
          kind: 'stopped',
          failed: { error: null, outcomeUnknown: ['n'], resumeRefusal: null },
        })
      ),
      [attention, end],
      false,
    ],
    ['a stopped item', read('stopped', asked({ kind: 'stopped' })), [attention, end], true],
    [
      'an item waiting on another',
      read('waiting'),
      ['archon workflow runs --item-of r1', end],
      true,
    ],
    [
      'an item with no readable run',
      read('resting', { standing: { runId: null, state: 'resting', pack: null } }),
      ['archon workflow runs --item ticket-1 --cwd /work/gadgets', end],
      true,
    ],
    [
      'a work order with an open part',
      read('resting', {
        workOrder: {
          state: 'open',
          members: [
            { item: { id: 'a', projectKey: 'acme/gadgets', key: 'ticket-2' }, state: 'merged' },
            { item: { id: 'b', projectKey: 'acme/gadgets', key: 'ticket-3' }, state: 'open' },
          ],
        },
      }),
      ['archon workflow runs --item-of r1', end.replace('ticket-1', 'ticket-3')],
      true,
    ],
  ];

  it.each(cases)('prints commands the CLI takes for %s', (_state, open, commands, endsNow) => {
    const message = itemOpenMessage(ordered, open);
    const printed = [...message.matchAll(/\(on the CLI: `([^`]+)`\)/g)].map(match => match[1]);
    expect(printed).toEqual(commands);
    expect(message.includes('Then, if the item is still in work')).toBe(!endsNow);
    for (const command of commands) {
      const { positionals, values } = parseArgs({
        args: command.split(' ').slice(1),
        options: cliArgOptions,
        allowPositionals: true,
      });
      expect(modeOf(positionals, values), command).toBeDefined();
      expect(rejectFlags(positionals, values), command).toBeUndefined();
    }
  });
});

describe('help spec spacing', () => {
  it.each([
    [26, 29],
    [27, 30],
    [28, 31],
    [35, 38],
  ])('separates a %i-character spec from its description', (length, descriptionColumn) => {
    const spec = 'x'.repeat(length);
    const rendered = formatSpecLine(spec, 'Description');
    expect(rendered).toBe(`  ${spec} Description`);
    expect(rendered.indexOf('Description')).toBe(descriptionColumn);
  });

  it('wraps the description after a 36-character spec', () => {
    const spec = 'x'.repeat(36);
    expect(formatSpecLine(spec, 'Description')).toBe(
      `  ${spec}\n                             Description`
    );
  });
});

describe('exit codes in help', () => {
  /** Each code and its meaning in `archon <argv> --help`, or undefined without the section. */
  const exitCodes = (
    argv: readonly string[],
    values: Record<string, unknown> = {}
  ): Record<string, string> | undefined => {
    const [, body] = renderHelpFor(argv, values).split('\nExit codes:\n');
    if (body === undefined) return undefined;
    const rows = (body.split('\n\n')[0] ?? '').trimEnd().replace(/\n {29}/g, ' ');
    const entries = rows.split('\n').map(row => {
      const [, code = '', means = ''] = /^ {2}(\d+) +(.+)$/.exec(row) ?? [];
      return [code, means] as const;
    });
    expect(new Set(entries.map(([code]) => code)).size, rows).toBe(entries.length);
    return Object.fromEntries(entries);
  };

  const refusal = expect.stringContaining('{ ok: false, refusal: { code, message } }');
  const plain = { 0: 'Done', 1: 'Failed, or used wrongly' };
  const cases: [string, readonly string[], Record<string, unknown>, Record<string, unknown>][] = [
    [
      'a deadline',
      ['workflow', 'wait'],
      {},
      {
        0: expect.stringContaining('needs attention'),
        1: expect.stringContaining('wait failed'),
        2: refusal,
        3: expect.stringContaining('--timeout passed first'),
      },
    ],
    ['an operation refusal', ['workflow', 'abandon'], {}, { ...plain, 2: refusal }],
    [
      'an operation whose result gives codes',
      ['workflow', 'run'],
      {},
      {
        0: expect.stringContaining('completed'),
        1: expect.stringContaining('failed'),
        2: refusal,
        130: expect.stringContaining('Ctrl-C'),
      },
    ],
    [
      'both modes of a command',
      ['workflow', 'attention'],
      {},
      {
        ...plain,
        2: refusal,
        3: expect.stringContaining('--wait'),
        4: expect.stringContaining('--watch'),
      },
    ],
    [
      'only the mode selected',
      ['workflow', 'attention'],
      { wait: true },
      { ...plain, 2: refusal, 3: expect.stringContaining('--timeout') },
    ],
    [
      'the watch of a command',
      ['workflow', 'wake'],
      {},
      { ...plain, 2: refusal, 75: expect.stringContaining('Archon changed') },
    ],
    [
      'every code of a command with subcommands',
      ['state'],
      {},
      {
        0: 'Done',
        1: expect.stringContaining('put: also a document that is not valid JSON'),
        2: expect.stringContaining('claimed'),
        3: expect.stringContaining('revision moved'),
        4: expect.stringContaining('invalid'),
        5: expect.stringContaining('different store'),
      },
    ],
    [
      'a command-wide code of a subcommand',
      ['forge', 'pr.view'],
      {},
      { ...plain, 2: expect.stringContaining('could not be recorded') },
    ],
    [
      'a report code',
      ['metrics'],
      {},
      {
        ...plain,
        2: refusal,
        4: expect.stringContaining('some records were refused'),
      },
    ],
    [
      'a refusal two operations share, once',
      ['isolation', 'cleanup'],
      {},
      { ...plain, 2: refusal },
    ],
  ];
  for (const [what, argv, values, expected] of cases)
    it(`lists ${what}: ${argv.join(' ')}${values.wait === true ? ' --wait' : ''}`, () => {
      expect<Record<string, unknown> | undefined>(exitCodes(argv, values)).toEqual(expected);
    });

  it('gives workflow try the codes of the start it makes', () => {
    expect(exitCodes(['workflow', 'try'])).toEqual(exitCodes(['workflow', 'run']));
  });

  it('lists the refusal of a command that only refuses by who calls it', () => {
    expect(exitCodes(['doctor'])).toEqual({ ...plain, 2: refusal });
  });

  it('prints no section for a group of commands, or a command that ends only with 0 or 1', () => {
    for (const argv of [[], ['workflow'], ['version'], ['workflow', 'status']])
      expect(exitCodes(argv), argv.join(' ')).toBeUndefined();
  });

  it('says in the help of every operator command how --json prints a refusal', () => {
    for (const { cli } of Object.values(operatorDeclarations))
      expect(exitCodes(cli.command), cli.command.join(' ')).toMatchObject({ 2: refusal });
  });

  it('never shows the code private to a detached run', () => {
    for (const { command, subcommand } of helpEntries)
      expect(exitCodes([command, ...(subcommand?.split(' ') ?? [])]) ?? {}).not.toHaveProperty(
        String(DETACHED_RUN_FAILED_EXIT_CODE)
      );
  });
});

describe('what the help of an operator command says from the operator table', () => {
  /** The titled blocks of the help somebody asks for, by title. */
  const sections = (
    argv: readonly string[],
    values: Record<string, unknown> = {}
  ): Map<string, string> =>
    new Map(
      renderHelpFor(argv, values, { operation: operationFacts, command: commandFacts })
        .split('\n\n')
        .map(block => {
          const [title = '', ...body] = block.trimEnd().split('\n');
          return [title.replace(/:$/, ''), body.join('\n')];
        })
    );
  const factTitles = (found: Map<string, string>): string[] =>
    [...found.keys()].filter(title => /^(Who may use it|Deletes|Refusals|Result)\b/.test(title));

  it('gives every operation its permission, losses, refusals and result, under its mode', () => {
    const operations: AnyOperation[] = Object.values(operatorOperations);
    for (const operation of operations) {
      const { name, cli, permission, deletes, result } = operation;
      const mode = helpOperations(cli.command).find(shown => shown.name === name)?.mode;
      const suffix = mode === undefined ? '' : ` ${mode}`;
      const found = sections(cli.command);

      expect(found.get(`Who may use it${suffix}`), name).toStartWith(
        `  ${PERMISSION_PHRASES[permission]}.`
      );
      expect(found.get(`Deletes${suffix}`)?.replace(/^ {2}/gm, ''), name).toBe(
        deletes ?? undefined
      );
      expect(found.get(`Refusals${suffix} (refusal.code)`), name).toBe(
        [
          ...operationRefusals(operation),
          ...(operation.readOnly ? [] : [{ code: 'dry_run', ...callerRefusals.dry_run }]),
        ]
          .map(({ code, meaning }) => formatSpecLine(code, meaning))
          .join('\n')
      );
      const fields = resultOutline(result);
      expect(fields.length, name).toBeGreaterThan(0);
      expect(found.get(`Result${suffix} (--json prints it whole, beside ok: true)`), name).toBe(
        fields.map(({ field, holds }) => formatSpecLine(field, holds)).join('\n')
      );
    }
  });

  it('says that workflow abandon deletes uncommitted files in the worktree', () => {
    expect(sections(['workflow', 'abandon']).get('Deletes')).toContain('Uncommitted files');
  });

  const modes: [string, Record<string, Record<string, unknown>>][] = [
    [
      'isolation cleanup',
      { 'with --days or --data-file': { days: '3' }, 'with --merged': { merged: true } },
    ],
    [
      'workflow cleanup',
      {
        'without --orphans or --retention': { days: '3' },
        'with --orphans': { orphans: true },
        'with --retention': { retention: true },
      },
    ],
    [
      'workflow attention',
      { 'with --ref or --data-file': { ref: 'r' }, 'with --wait': { wait: true } },
    ],
  ];
  for (const [command, selecting] of modes)
    it(`names the mode of every section of ${command}, and shows only a selected one`, () => {
      const argv = command.split(' ');
      expect(helpOperations(argv).map(({ mode }) => mode)).toEqual(Object.keys(selecting));
      const all = sections(argv);
      for (const [mode, values] of Object.entries(selecting)) {
        const own = factTitles(all).filter(title => title.includes(` ${mode}`));
        const alone = sections(argv, values);
        expect(factTitles(alone)).toEqual(own.map(title => title.replace(` ${mode}`, '')));
        for (const title of own)
          expect(alone.get(title.replace(` ${mode}`, ''))).toBe(all.get(title));
      }
    });

  it('gives a command its declared refusal codes, then those by who calls it', () => {
    const codes = (path: string): string[] =>
      [
        ...(sections(path.split(' ')).get('Refusals (exit 2, refusal.code)') ?? '').matchAll(
          /^ {2}(\w+)/gm
        ),
      ].map(([, code = '']) => code);
    for (const [path, declared] of Object.entries(commandRefusals))
      expect(codes(path).slice(0, Object.keys(declared).length), path).toEqual(
        Object.keys(declared)
      );
    expect(codes('workflow get')).toEqual(['unknown_run', 'run_ambiguous']);
    expect(codes('workflow list')).toEqual(['unknown_workflow']);
    expect(codes('doctor')).toEqual(['not_permitted']);
    expect(codes('trigger add')).toEqual(['not_permitted', 'dry_run']);
  });

  it('says of workflow try what it says of the start it makes', () => {
    const facts = (argv: string[]): (string | undefined)[] => {
      const found = sections(argv);
      // Beside its own refusals, which are only those by who calls it.
      found.delete('Refusals (exit 2, refusal.code)');
      return factTitles(found).map(title => `${title}\n${found.get(title)}`);
    };
    expect(facts(['workflow', 'try'])).toEqual(facts(['workflow', 'run']));
  });

  it('adds nothing to the index, a group, another command, or a usage error', () => {
    for (const [argv, values] of [
      [[], {}],
      [['workflow'], {}],
      [['isolation'], {}],
      [['workflow', 'artifacts'], {}],
      [['workflow', 'attention'], { watch: true }],
    ] as const) {
      expect(helpOperations(argv, values)).toEqual([]);
      expect(renderHelpFor(argv, values, { operation: operationFacts })).toBe(
        renderHelpFor(argv, values)
      );
    }
    // A usage error prints no refusals.
    expect(renderHelpFor(['workflow', 'abandon'])).not.toContain('Refusals');
  });

  it('writes no permission by hand', () => {
    for (const { description } of helpEntries) expect(description).not.toContain('Admin only');
  });

  it('outlines a result by its fields and the names one level down', () => {
    const outline = (schema: z.ZodType): Record<string, string> =>
      Object.fromEntries(resultOutline(schema).map(({ field, holds }) => [field, holds]));
    expect(
      outline(
        z.object({
          id: z.string(),
          note: z.string().nullable().optional(),
          state: z.enum(['on', 'off']),
          byKey: z.record(z.string(), z.number()),
          any: z.unknown(),
          rows: z.array(z.object({ a: z.object({ deep: z.string() }), b: z.string().optional() })),
        })
      )
    ).toEqual({
      id: 'string',
      'note?': 'string | null',
      state: '"on" | "off"',
      byKey: 'map',
      any: 'any JSON value',
      rows: 'list of { a, b? }',
    });
    // Only some variants have `path` and, one level down, `size`.
    expect(
      outline(
        z.discriminatedUnion('done', [
          z.object({ done: z.literal(false), item: z.object({ id: z.string() }) }),
          z.object({
            done: z.literal(true),
            path: z.string(),
            item: z.object({ id: z.string(), size: z.number() }),
          }),
        ])
      )
    ).toEqual({ done: 'false | true', item: '{ id, ... }', 'path?': 'string' });
    expect(
      outline(z.intersection(z.object({ a: z.string() }), z.object({ b: z.number().optional() })))
    ).toEqual({ a: 'string', 'b?': 'number' });
    expect(() =>
      outline(z.object({ odd: z.record(z.string(), z.string()).and(z.string()) }))
    ).toThrow('intersects');
  });
});

describe('CLI help output', () => {
  const help = renderHelp();

  it('lists session reset and event emission globally and in workflow help', () => {
    for (const output of [help, renderHelp('workflow')]) {
      expect(output).toContain('workflow reset-sessions --workflow <name>');
      expect(output).toContain('workflow event emit');
    }
  });

  // The global anchor must disappear from a scoped slice, rather than
  // merely appending the same content under a different heading.
  it('produces scoped workflow run --help that differs from archon --help and scopes to run-only flags', () => {
    const global = renderHelp();
    const scoped = renderHelp('workflow', 'run');
    expect(global).not.toBe(scoped);
    expect(global).toContain('--cwd <path>');
    expect(scoped).not.toContain('--cwd <path>');
    expect(scoped).toContain('--no-follow');
  });

  it('documents --container in workflow run options', () => {
    expect(scopedHelpOptions(['workflow', 'run'])).toContain('--container');
    expect(scopedHelpOptions(['workflow', 'answer'])).not.toContain('--container');
  });

  it('scopes workflow logs --help to its own flags and excludes run-only flags', () => {
    // Proves the partition is not a one-off for workflow run: another
    // subcommand gets only its own flags, while a run-only flag drops out.
    const scoped = renderHelp('workflow', 'logs');
    expect(scoped).toContain('--follow');
    expect(scoped).toContain('--format <jsonl|text>');
    expect(scoped).not.toContain('--stubs');
  });

  for (const sub of ['cleanup', 'reset-sessions', 'event']) {
    it(`renders a non-empty Commands block for workflow ${sub} --help`, () => {
      const scoped = renderHelp('workflow', sub);
      expect(scoped).toContain(`workflow ${sub}`);
      // Include the final newline that console.log adds to the rendered text.
      expect(`${scoped}\n`.split('\n').length).toBeGreaterThan(9);
    });
  }

  it('widens a word that names no help entry to a slice that has entries', () => {
    const cases: [readonly string[], Record<string, unknown>, string][] = [
      [['workflow', 'bogus'], {}, renderHelp('workflow')],
      // A flag beside the unknown subcommand selects no mode.
      [['workflow', 'bogus'], { input: ['a=b'] }, renderHelp('workflow')],
      [['bogus'], {}, renderHelp()],
      // `chat` has no subcommands: its message is its positional.
      [['chat', 'hello'], {}, renderHelp('chat')],
    ];
    for (const [positionals, values, expected] of cases) {
      const rendered = renderHelpFor(positionals, values);
      expect(rendered).toBe(expected);
      expect(rendered).not.toMatch(/Commands:\n\n/);
    }
  });

  it('names no approve, reject or respond: a pause is decided only by answer --ref', () => {
    const workflowHelp = renderHelp('workflow');
    for (const verb of ['approve', 'reject', 'respond'])
      expect(workflowHelp).not.toContain(`workflow ${verb}`);
    expect(renderHelp('workflow', 'answer')).toContain('workflow answer --ref <ref>');
  });

  type Schema = Record<string, unknown>;

  /** Whether an example value shows `constant`, as itself or in a choice placeholder. */
  function showsConst(value: unknown, constant: unknown): boolean {
    if (value === constant) return true;
    const choice = typeof value === 'string' ? /^<[^<>:]+: ([^<>]+)>$/.exec(value) : null;
    return choice?.[1]?.split('|').includes(String(constant)) ?? false;
  }

  /**
   * The alternative whose required properties the example has and whose `const` properties
   * it names, such as a subject's `kind`.
   */
  function chosenAlternative(alternatives: Schema[], value: unknown): Schema {
    const chosen = alternatives.find(alternative => {
      const properties = alternative.properties as Record<string, Schema> | undefined;
      if (typeof value !== 'object' || value === null) return properties === undefined;
      const required = (alternative.required as string[] | undefined) ?? [];
      if (!required.every(key => key in value)) return false;
      return Object.entries(properties ?? {}).every(
        ([key, child]) => !('const' in child) || showsConst((value as Schema)[key], child.const)
      );
    });
    expect(chosen, `no alternative matches ${JSON.stringify(value)}`).toBeDefined();
    return chosen ?? {};
  }

  /**
   * Every value of an example but a `const` is a placeholder, so none can be copied as real.
   * Every list shows one item.
   */
  function expectPlaceholders(schema: Schema, value: unknown): void {
    if ('const' in schema)
      return void expect(showsConst(value, schema.const), `${String(value)} shows no const`).toBe(
        true
      );
    const alternatives = (schema.anyOf ?? schema.oneOf) as Schema[] | undefined;
    if (alternatives) return expectPlaceholders(chosenAlternative(alternatives, value), value);
    if (schema.type === 'object') {
      const properties = schema.properties as Record<string, Schema>;
      for (const [key, child] of Object.entries(value as Schema))
        expectPlaceholders(properties[key] ?? {}, child);
      return;
    }
    if (schema.type === 'array') {
      expect(value as unknown[], 'a list in a template shows one item').toHaveLength(1);
      for (const item of value as unknown[]) expectPlaceholders(schema.items as Schema, item);
      return;
    }
    expect(String(value), 'example value is not a placeholder').toMatch(/^<[^<>]+>$/);
  }

  // Every operation's request type and template come from its schema, and every value the
  // caller supplies is a bare placeholder, so an unfilled template is not JSON at all.
  for (const { op, request } of cliForgeJsonSchemas().operations) {
    for (const subcommand of op === 'checks.state' ? [op, 'checks'] : [op]) {
      it(`renders the request and a template example in forge ${subcommand} --help`, () => {
        const scoped = renderHelpFor(['forge', subcommand]);
        expect(scopedHelpOptions(['forge', subcommand])).toContain('--data <json>');
        expect(scoped).toContain(
          `Request (--data):\n${indentType(convertOutputSchema(request).type)}`
        );
        for (const template of exampleTemplates(scoped, subcommand)) {
          expectPlaceholders(request as Schema, templateData(template));
          expect(() => JSON.parse(template)).toThrow();
        }
      });
    }
  }

  // Filling a template with deliberate values, keyed by field path, gives a request the
  // host accepts.
  const repo = { 'repo.host': '"forge.example"', 'repo.path': '"a/b"' };
  const ref = { 'ref.repo.host': '"forge.example"', 'ref.repo.path': '"a/b"', 'ref.number': '4' };
  const filled: Record<string, Record<string, string>> = {
    'pr.merge': { ...ref, method: '"squash"', 'conditions.head': '"abc123"' },
    'pr.close': ref,
    'workitem.create': {
      ...repo,
      title: '"Title"',
      marker: '"<!-- item-31 -->"',
      body: '"<!-- item-31 -->\\nBody"',
    },
    'workitem.edit-body': { ...ref, body: '"New body"' },
    'workitem.label.add': {
      'subject.kind': '"pr"',
      'subject.ref.repo.host': '"forge.example"',
      'subject.ref.repo.path': '"a/b"',
      'subject.ref.number': '4',
      name: '"queued"',
    },
  };
  for (const [op, values] of Object.entries(filled)) {
    it(`fills the forge ${op} template into a request the host accepts`, () => {
      const [template = '', ...others] = exampleTemplates(renderHelpFor(['forge', op]), op);
      expect(others).toEqual([]);
      const tree = templateData(template);
      // Walk the tree for each placeholder's path, then write that path's value in its place.
      const paths: string[] = [];
      const walk = (value: unknown, path: string): void => {
        if (typeof value === 'object' && value !== null)
          for (const [key, child] of Object.entries(value))
            walk(child, path ? `${path}.${key}` : key);
        else if (typeof value === 'string' && value.startsWith('<')) paths.push(path);
      };
      walk(tree, '');
      let index = 0;
      const request = template.replace(/<[^<>"]+>/g, () => {
        const value = values[paths[index++] ?? ''];
        expect(value, `no deliberate value for ${paths[index - 1]}`).toBeDefined();
        return value ?? '';
      });
      const parsed = { ...JSON.parse(request), op, operationId: 'help' };
      expect(forgeRequestSchema.safeParse(parsed).success).toBe(true);
    });
  }

  it('shows the pull request and the head pr.merge is pinned to, and only what it needs', () => {
    const scoped = renderHelp('forge', 'pr.merge');
    expect(scoped).toMatch(/readonly ref: \{\n\s+readonly repo: \{/);
    expect(scoped).toContain('readonly number: number;');
    expect(scoped).toContain('readonly head: string;');
    expect(
      exampleTemplates(renderHelpFor(['forge', 'pr.merge']), 'pr.merge').map(templateData)
    ).toEqual([
      {
        ref: { repo: { host: '<host>', path: '<path>' }, number: '<number: integer>' },
        method: '<method: merge|squash>',
        conditions: { head: '<head>' },
      },
    ]);
  });

  it('states a field added to a request schema in both the type and the example', () => {
    const base = {
      type: 'object',
      properties: { ref: { type: 'integer' }, note: { type: 'string' } },
      required: ['ref'],
      additionalProperties: false,
    };
    const added = {
      ...base,
      properties: { ...base.properties, pinned: { type: 'string' } },
      required: ['ref', 'pinned'],
    };
    expect(forgeRequestHelp('op', base)).toEqual({
      type: '{\n  readonly ref: number;\n  readonly note?: string;\n}',
      notes: [],
      examples: [`archon forge op --data '{"ref":<ref: integer>}'`],
    });
    const help = forgeRequestHelp('op', {
      ...added,
      properties: { ...added.properties, pinned: { type: 'string', description: 'Pinned value' } },
    });
    expect(help.type).toContain('readonly pinned: string;');
    expect(help.notes).toEqual(['pinned: Pinned value']);
    expect(help.examples).toEqual([
      `archon forge op --data '{"ref":<ref: integer>,"pinned":<pinned>}'`,
    ]);
  });

  const at = { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] };
  const owner = (kind: string, idType: string) => ({
    type: 'object',
    properties: { kind: { const: kind }, id: { type: idType } },
    required: ['kind', 'id'],
  });
  const sampleRequest = {
    type: 'object',
    properties: {
      target: {
        anyOf: [
          { type: 'object', properties: { mode: { const: 'a' }, at }, required: ['mode', 'at'] },
          { type: 'object', properties: { mode: { const: 'b' }, at }, required: ['mode', 'at'] },
        ],
      },
      source: {
        anyOf: [
          {
            type: 'object',
            properties: { mode: { const: 'one' }, id: { type: 'integer' } },
            required: ['mode', 'id'],
          },
          { type: 'object', properties: { mode: { const: 'all' } }, required: ['mode'] },
        ],
      },
      owner: { anyOf: [owner('login', 'string'), owner('account', 'integer')] },
      tags: { type: 'array', items: { type: 'string' } },
      steps: { type: 'array', items: { type: 'string' }, minItems: 1 },
      ids: { type: 'array', items: { type: 'string' }, minItems: 0 },
      label: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['target', 'source', 'owner', 'tags', 'steps', 'ids', 'label'],
  };

  it('prints one template per combination of field alternatives, merging only alternatives that differ in nothing but a fixed value, and none for null', () => {
    const target = '"target":{"mode":<mode: a|b>,"at":{"id":<id: integer>}}';
    const one = '"source":{"mode":"one","id":<id: integer>}';
    const all = '"source":{"mode":"all"}';
    const login = '"owner":{"kind":"login","id":<id>}';
    const account = '"owner":{"kind":"account","id":<id: integer>}';
    const rest = '"tags":[<tags>],"steps":[<steps>],"ids":[<ids>],"label":<label>';
    expect(forgeRequestHelp('op', sampleRequest).examples).toEqual([
      `archon forge op --data '{${target},${one},${login},${rest}}'`,
      `archon forge op --data '{${target},${one},${account},${rest}}'`,
      `archon forge op --data '{${target},${all},${login},${rest}}'`,
      `archon forge op --data '{${target},${all},${account},${rest}}'`,
    ]);
  });

  it('notes each list that may be empty, including one with an explicit minItems of 0', () => {
    expect(forgeRequestHelp('op', sampleRequest).notes).toEqual([
      'tags: May be empty.',
      'ids: May be empty.',
    ]);
  });

  it('prints one template per alternative when the alternatives differ in two fixed values', () => {
    const pair = (kind: string, mode: string) => ({
      type: 'object',
      properties: { kind: { const: kind }, mode: { const: mode }, id: { type: 'integer' } },
      required: ['kind', 'mode', 'id'],
    });
    expect(forgeRequestHelp('op', { anyOf: [pair('a', 'x'), pair('b', 'y')] }).examples).toEqual([
      `archon forge op --data '{"kind":"a","mode":"x","id":<id: integer>}'`,
      `archon forge op --data '{"kind":"b","mode":"y","id":<id: integer>}'`,
    ]);
  });

  it('prints a template once when two alternatives give the same one', () => {
    const code = {
      anyOf: [
        { type: 'string', pattern: '^a' },
        { type: 'string', maxLength: 3 },
      ],
    };
    const help = forgeRequestHelp('op', {
      type: 'object',
      properties: { code },
      required: ['code'],
    });
    expect(help.examples).toEqual([`archon forge op --data '{"code":<code>}'`]);
  });

  it('gives no may-be-empty note to a list inside a list, which shares the path of the outer list', () => {
    const grid = {
      type: 'array',
      minItems: 1,
      items: { type: 'array', items: { type: 'string' } },
    };
    const help = forgeRequestHelp('op', {
      type: 'object',
      properties: { grid },
      required: ['grid'],
    });
    expect(help.notes).toEqual([]);
  });

  // The template shows required fields only, so the notes carry the rule for the two optional ones.
  it('says in forge pr.edit --help that an edit names a title, a body or both', () => {
    expect(renderHelp('forge', 'pr.edit')).toContain('Name a title, a body or both.');
  });

  it('prints the subject kind as a choice in forge workitem.label.add --help', () => {
    const templates = exampleTemplates(
      renderHelpFor(['forge', 'workitem.label.add']),
      'workitem.label.add'
    );
    expect(templates).toHaveLength(1);
    expect(templates[0]).toContain('"subject":{"kind":<kind: issue|pr>,"ref":');
    expect(templates[0]).not.toContain('"kind":"issue"');
  });

  it('prints one template for each selector of forge pr.view and checks.commit and each target of check, without relying on their order', () => {
    const repo = { host: '<host>', path: '<path>' };
    const expected: Record<string, unknown[]> = {
      'pr.view': [
        { selector: { kind: 'number', ref: { repo, number: '<number: integer>' } } },
        { selector: { kind: 'head', repo, head: '<head>' } },
      ],
      'checks.commit': [
        { repo, at: { kind: 'revision', revision: '<revision>' } },
        { repo, at: { kind: 'default_branch' } },
        { repo, at: { kind: 'branch', name: '<name>' } },
      ],
      check: [
        { operations: ['<operations>'], host: '<host>' },
        { operations: ['<operations>'], remote: '<remote>' },
        { operations: ['<operations>'], repo },
      ],
    };
    for (const [op, wanted] of Object.entries(expected)) {
      const templates = exampleTemplates(renderHelpFor(['forge', op]), op).map(templateData);
      expect(templates).toHaveLength(wanted.length);
      expect(templates).toEqual(expect.arrayContaining(wanted));
    }
  });

  it('says which forge request lists may be empty, keeping the field description, and not checks.rerun units, which need at least one', () => {
    const create = cliForgeJsonSchemas().operations.find(({ op }) => op === 'workitem.create');
    const { labels } = (create?.request as { properties: Record<string, Schema> }).properties;
    expect(renderHelpFor(['forge', 'pr.review.submit'])).toContain('\n  comments: May be empty.\n');
    expect(renderHelpFor(['forge', 'check'])).toContain('\n  operations: May be empty.\n');
    expect(renderHelpFor(['forge', 'workitem.labels.set'])).toContain(
      '\n  labels: May be empty.\n'
    );
    expect(renderHelpFor(['forge', 'workitem.create'])).toContain(
      `\n  labels: ${String(labels.description)} May be empty.\n`
    );
    expect(renderHelpFor(['forge', 'checks.rerun'])).not.toMatch(/^ {2}units: .*May be empty\.$/m);
  });

  it('says in forge workitem.create --help that the marker is chosen per item', () => {
    expect(renderHelpFor(['forge', 'workitem.create'])).toContain(
      'marker: Chosen for this one item and used by no other'
    );
  });

  it('points forge --help to each operation without printing every request', () => {
    const forge = renderHelp('forge');
    expect(forge).toContain('archon forge <operation> --help');
    expect(forge).not.toContain('Request (--data):');
    for (const forgeName of ['github', 'gitlab', 'gitea', 'forgejo', 'bitbucket'])
      expect(forge.toLowerCase()).not.toContain(forgeName);
  });

  it('archon help <cmd> [<subcmd>] matches archon <cmd> [<subcmd>] --help', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-help-parity-'));
    const invoke = (args: string[]) =>
      captureCli([...args, '--cwd', root], { ARCHON_HOME: join(root, 'home') });
    try {
      for (const argv of [
        ['workflow', 'run'],
        ['isolation', 'cleanup'],
        ['workflow', 'logs'],
        ['workflow', 'attention', 'label'],
        ['workflow', 'abandon'],
      ]) {
        const viaHelp = await invoke(['help', ...argv]);
        const viaFlag = await invoke([...argv, '--help']);
        expect(viaHelp.status).toBe(0);
        expect(viaFlag.status).toBe(0);
        expect(viaHelp.stdout).toBe(viaFlag.stdout);
        expect(viaFlag.stdout).toBe(
          `${renderHelpFor(argv, {}, { operation: operationFacts, command: commandFacts })}\n`
        );
      }
    } finally {
      await removeTempTree(root);
    }
  });

  it('does not promise a prompt in workflow reset-sessions --help', () => {
    expect(scopedHelpOptions(['workflow', 'reset-sessions'])).not.toContain('prompt');
  });
});

it('provider and plugin add help exposes the supported commands and plugin example', () => {
  expect(renderHelp('provider', 'add')).toContain('provider add <id...>');
  const plugin = renderHelp('plugin', 'add');
  expect(plugin).toContain('plugin add <folder|owner/repo[/path][@tag]>');
  expect(plugin).toContain('archon plugin add coleam00/Archon/plugins/forge-github');
});

it('every supported attachment verb has scoped and global help', () => {
  const global = renderHelp();
  for (const [command, verbs] of Object.entries(attachmentCommands)) {
    for (const [verb, entry] of Object.entries(verbs)) {
      const spec = `${command} ${verb} ${entry.args}`.trimEnd();
      expect(renderHelp(command, verb)).toContain(spec);
      expect(global).toContain(spec);
    }
  }
});

it('no help advertises the removed plugin and skill install verbs', () => {
  for (const help of [
    renderHelp(),
    renderHelp('plugin', 'install'),
    renderHelp('skill', 'install'),
  ]) {
    expect(help).not.toContain('plugin install');
    expect(help).not.toContain('skill install');
  }
});

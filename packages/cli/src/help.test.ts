import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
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
  helpOptionGroups,
  renderHelp,
  renderHelpFor,
} from './help';
import { operationFacts, resultOutline } from './help-table/operation-facts';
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
  declaredCommand,
  declaredPaths,
  modeOf,
  UNADVERTISED_PATHS,
} from './accepted-flags';
import { rejectFlags } from './dispatch-guards';
import { flagNameOf, flagsIn, OPERATION_FLAG_ROWS, orderedFlags } from './help-table/options';
import { attachmentCommands } from './attachment-commands';
import { DETACHED_RUN_FAILED_EXIT_CODE } from './utils/exit-codes';

const CLI_ENTRY = join(import.meta.dir, 'cli.ts');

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

it('renders every scopedFlags entry in its own scoped --help Options block', () => {
  const owners = helpEntries.flatMap(entry =>
    entry.kind === 'command' && entry.scopedFlags ? [entry] : []
  );
  expect(owners.length).toBeGreaterThan(0);
  for (const { command, subcommand, scopedFlags = [] } of owners) {
    const argv = [command, ...(subcommand?.split(' ') ?? [])];
    const options = scopedHelpOptions(argv);
    for (const flag of scopedFlags) {
      expect(options, `archon ${argv.join(' ')} --help`).toContain(
        formatSpecLine(flag.spec, flag.description)
      );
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
   * `--data-file`, which selects every operation that has no mode flag; and the title of its
   * block in the overview, when the command has another mode.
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
    return { title: `Options with --${flag} or --data-file:`, selector: { [flag]: 'x' } };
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

  it("a command's own account of a global flag is not shown for the operation beside it", () => {
    const showing = helpOptionGroups(['workflow', 'runs'])
      .filter(({ flags }) => flags.some(({ spec }) => flagsIn(spec).includes('verbose')))
      .map(({ title }) => title);
    expect(showing).toEqual(['Options:']);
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

  it('start --help gives --binding and --start the meaning of each command that takes them', () => {
    const labels = (spec: string) => row(['start'], spec).map(line => line.split(':')[0]);
    const commands = ['retry', 'withdraw', 'recover-preparation'];
    expect(labels('--binding <binding-id>')).toEqual(commands);
    expect(labels('--start <start-id>')).toEqual(commands);
  });

  it("one command's help does not describe another command's flag", () => {
    const wait = renderHelpFor(['workflow', 'wait']);
    expect(wait).not.toContain('trigger fire');
    expect(wait).not.toContain('workflow runs');
    expect(row(['workflow', 'wait'], '--item <key>').join(' ')).toMatch(
      /runs.*starts still waiting/
    );
    expect(renderHelpFor(['workflow', 'dry-run'])).not.toContain('trigger fire');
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

  it('separates the real forge workitem.label.remove row from its description', () => {
    expect(renderHelp('forge')).toContain(
      '  forge workitem.label.remove [--json]\n                             Remove one label from an issue or pull request, keeping the rest'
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
      { ...plain, 75: expect.stringContaining('Archon changed') },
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
        2: expect.stringContaining('--by-model'),
        4: expect.stringContaining('refused'),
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

  it('prints no section for a group of commands, or a command that ends only with 0 or 1', () => {
    for (const argv of [
      [],
      ['workflow'],
      ['doctor'],
      ['validate', 'workflows'],
      ['workflow', 'test'],
    ])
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
      renderHelpFor(argv, values, operationFacts)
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
        operationRefusals(operation)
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

  it('says of workflow try what it says of the start it makes', () => {
    const facts = (argv: string[]): (string | undefined)[] => {
      const found = sections(argv);
      return factTitles(found).map(title => `${title}\n${found.get(title)}`);
    };
    expect(facts(['workflow', 'try'])).toEqual(facts(['workflow', 'run']));
  });

  it('adds nothing to the index, a group, another command, or a usage error', () => {
    for (const [argv, values] of [
      [[], {}],
      [['workflow'], {}],
      [['isolation'], {}],
      [['workflow', 'get'], {}],
      [['workflow', 'attention'], { watch: true }],
    ] as const) {
      expect(helpOperations(argv, values)).toEqual([]);
      expect(renderHelpFor(argv, values, operationFacts)).toBe(renderHelpFor(argv, values));
    }
    // A usage error prints the text without the table.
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
    expect(workflowHelp).not.toContain('<run-id> --occurrence <id>          In place of --ref');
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
        { selector: { kind: 'head', repo, headRepo: repo, head: '<head>' } },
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

  const EXPECTED_GLOBAL_HELP = `
Archon CLI - Run AI workflows from the command line

Usage:
  archon <command> [subcommand] [options] [arguments]

Commands:
  state <get|put|patch|delete|log|list|claim>
                             Read and audit durable project or install JSON documents
  metrics [name] [--json]    Aggregate metric records by name, window and instrument
  home status [--json]       Show what the home holds per project and what the next retention pass frees
  home backup --to <dir> [--inside-home] [--data-file <path|->] [--json]
                             Back up the database and the operator files to a new directory under <dir>, while the install runs
  home backups --from <dir> [--data-file <path|->] [--json]
                             List the backups in <dir>: when, by which install and version, and what each holds
  home restore --backup <path> [--data-file <path|->] [--as <name>] [--json]
                             Put a backup back, with the server and every waker stopped; what it replaces is kept under restores/
  home compact [--data-file <path|->] [--as <name>] [--json]
                             Shrink the SQLite database file, with the server and every waker stopped
  home recreate-tables [--data-file <path|->] [--json]
                             Recreate the engine tables a PostgreSQL database has lost, empty; their rows come back only from a backup
  home backup-schedule install|remove|status [--json]
                             Manage the OS timer that backs up the install to a directory and keeps its newest backups there
  tracker sync [--json]      Bring every tracked project's item tracker up to date in one pass (no server needed)
  tracker release --project <key> [--data-file <path|->] [--json]
                             Let go of a project's tracker pass held by a process this host cannot prove gone
  forge resolve [--json]     Resolve an explicit remote through optional forge plugins
  forge checks [--json]      Observe checks for an explicit qualified pull request
  user <list|link|role>      List users, link identities and manage roles as the operator
  operator token create --name <name> [--data-file <path|->] [--json]
                             Create a named operator token for HTTP and MCP callers; it is shown only once
  operator token list [--data-file <path|->] [--json]
                             List the live operator tokens by id and name
  operator token revoke --id <id> [--data-file <path|->] [--json]
                             Revoke an operator token; its next request is refused
  operator oauth-grant list [--data-file <path|->] [--json]
                             List the OAuth grants hosted MCP clients hold, never a token
  operator oauth-grant revoke --client-id <client-id> --user-id <user-id> [--data-file <path|->] [--json]
                             Revoke an OAuth grant; its tokens are refused on their next use
  operator whoami [--data-file <path|->] [--as <name>] [--json]
                             Print who the call acts as: the name its writes record and its role
  project list [--data-file <path|->] [--json]
                             List registered projects (id, kind, name, key, path)
  project config <id|name|key> [--json]
                             Show a project's merged config, by id, name or key, with secrets removed (env key names only)
  project add [--url <url>] [--path <path>] [--folder] [--base-branch <name>] [--name <name>] [--data-file <path|->] [--json]
                             Register a project before its first run: clone --url, or register --path in place
                             (--folder for a directory to run in place, with or without git). A taken name or storage folder
                             is not refused: a new project gets the first free suffix, such as owner/repo-2, _local/<name>-2
                             for a repository without an owner, or <name>-2 for a folder project
  project rename --project <id|name|key> --name <name> [--repository <owner/repo>] [--data-file <path|->] [--json]
                             Rename a project; refused when another project has the name
  project move --project <id|name|key> --path <path> [--data-file <path|->] [--json]
                             Move a project to another checkout path; refused on a held checkout or a storage move
  project set --project <id|name|key> [--base-branch <name>] [--clear-base-branch] [--data-file <path|->] [--json]
                             Set a project's base branch (--base-branch), or follow the remote default (--clear-base-branch)
  project remove --project <id|name|key> [--force] [--data-file <path|->] [--json]
                             Remove a project and its worktrees; refused while work holds its checkouts
  trigger <list|fire|drain|add|remove|check|retry-hand-off|schedule|whoami>
                             Start configured workflows and inspect durable resource admission
  start <inspect|retry|withdraw|execute|recover-preparation>
                             Inspect, retry, withdraw or run one start by its id
  event <list|add|set|remove|source|move>
                             List and change the event sources and bindings that start work;
                             a running watcher takes a change on its next pass
  event list [--project <id|name|key>] [--data-file <path|->] [--json]
                             List each project's event bindings: what each starts, how it is served, its last read and
                             fault; its clock rules with their next and last time; its fire-only bindings with
                             their command; and the watchers
  hold set [--project <id|name|key>] [--item <key>] [--install] [--until-item <key>] [--until-pull-request <url>] [--reason <text>] [--data-file <path|->] [--as <name>] [--json]
                             Hold new runs on a --project, an --item in it, or the whole --install;
                             running runs continue. With --until-item or --until-pull-request, hold the --item
                             only until that item has landed or that pull request has merged
  hold allow --project <id|name|key> [--item <key>] [--reason <text>] [--data-file <path|->] [--as <name>] [--json]
                             Allow a project, or an --item in it, through every broader hold that keeps it,
                             then drain, so what that opens starts
  hold withdraw [--project <id|name|key>] [--item <key>] [--install] [--run <run-id>] [--set-id <id>] [--data-file <path|->] [--json]
                             Withdraw the hold, or the allows, on the --install, a --project or an --item in it,
                             or the hold on an ended --run whose commands were not confirmed stopped,
                             then drain, so what it kept starts
  hold list [--data-file <path|->] [--json]
                             List every hold, every allow through one, and the holds on ended runs
  credential use --vendor <vendor> [--name <name>] [--project <id|name|key>] [--clear] [--data-file <path|->] [--json]
                             Set (--name) or --clear the AI credential the install, or a --project, spends for a --vendor
  credential list [--data-file <path|->] [--json]
                             List stored AI credentials, never a value, and every default
  capacity list [--resource <name>] [--data-file <path|->] [--json]
                             Show each resource's limit and its source, holders, the paused runs waiting for it
                             and its queue (--resource <name> for one)
  capacity set --resource <name> --limit <n> [--data-file <path|->] [--json]
                             Set how many runs a resource admits at once in the install config, then drain, so queued
                             starts that now fit start; lowering it ends no running run
  capacity release --attempt <attempt-id> [--data-file <path|->] [--json]
                             Release a provider attempt that ai capacity lists, once you have verified its owner
                             process is gone
  pack graph <pack> [--json] Show a pack's stages, their outcomes and the run-ended and asks-settled arrows between them,
                             each active in this install or declared and inactive
  pack bindings <pack> --repo <host>/<owner>/<name> [--json]
                             Write a pack's recommended trigger bindings as files for one repository;
                             with --apply, also register them and bring its files and timers in step with the pack. Needs --repo; prints each default it uses
  chat [--project <id|name|key>] <message>
                             Send a message to the orchestrator. It acts on the current folder's registered project,
                             unless --project names one
  setup [--scope <home|project>] Interactive setup wizard for credentials and config
  workflow list [name] [--full] [--json]
                             List compact workflow descriptions
                             Use <name> --full for one exact description
  workflow run --workflow <name> --project <project> [--item <key>] [--message <text>] [--input <name=value>]... [--input-file <name=path>]... [--config <path>] [--model <tier|@alias>=<provider>/<model>]... [--config-from-run <run-id>] [--branch <name>] [--from <ref>] [--base <branch>] [--no-worktree] [--container] [--adopt <run-id>] [--supersedes <run-id>] [--conversation <id>] [--no-follow] [--no-queue] [--data-file <path|->] [--json]
                             Start a run as the console, the API and chat do: recorded for this install's host,
                             which admits, queues or refuses it, then follow its output to its end and exit with
                             its result. Ctrl-C stops following, leaves the run or queued start as it is, and prints how
                             to end it. --json does not follow: it prints the start once it is admitted or queued, as
                             --no-follow does
  workflow dry-run <name> [--json] Trace a workflow's DAG through the simulator, without creating a run or contacting a provider.
                             It looks for the workflow as a run does: on the project's base branch, with the uncommitted
                             files of this directory on top, so one committed only on a local branch is not found. One that
                             sets worktree.enabled: false there is then traced as this directory has it, also when the base
                             branch cannot be read. A folder project, or a directory in no repository, is read as it is
  workflow try --workflow <name> --project <project> [--source <dir>] [--json]
                             Start a run, as 'workflow run' does, of a workflow read from a local checkout as it is
                             (<dir>/.archon/workflows, default: the current directory) instead of the project's
  workflow status [--json]   Show running/paused workflows for this project
  workflow runs [--json]     List recent runs (all statuses) for this project; to ask what failed since a time, use --since
  workflow runs --since <40m|24h|7d|2w|ISO> [--failed] [--outcome <name>] [--project <id|name|key>] [--all] [--limit <n>] [--data-file <path|->] [--json]
                             List the runs that failed since a time, by status or by the boolean outcome they completed
                             with, each with why; or, with --outcome, those that completed with that named outcome
  workflow get <run-id> [--json] Show detail for a single run (any status)
  workflow artifacts <run-id> [path] [--json]
                             List a run's artifact files, or print one
  workflow logs <run-id>     Print or follow a run's JSONL transcript
  workflow wait <run-id> | --item <key> [--json]
                             Block until the run ends or needs attention
                             With --item: until a run on the item, live or waiting to start, does; names the run
  workflow attention [<run-id>] [--json]
                             List, count or stream the attention queue, wait for it to change, or read the item one
                             run stands for (defaults to the current project)
  workflow pause [--run <run-id>] [--project <project>] [--item <key>] [--all] [--data-file <path|->] [--as <name>] [--json]
                             Request a pause before a running run's next node, loop round or list item
                             What is running finishes first, a loop or list inside a round or an item and a
                             sub-run included; a run with nothing left to start completes
                             Once paused it keeps its slot and item; resume it with 'workflow resume'
                             With --item: the item's running run; refuses when several are
  workflow resume [--run <run-id>] [--project <project>] [--item <key>] [--all] [--data-file <path|->] [--json]
                             Resume a failed, paused or killed run from completed nodes, in a background owner
                             With --item: the item's failed or paused run; refuses when several are
                             Returns once the run continues; follow it with 'workflow logs <run-id> --follow'
                             A refusal's final says whether resuming again can work without something else
                             changing the run first
  workflow restart [--run <run-id>] [--project <project>] [--item <key>] [--data-file <path|->] [--json]
                             Start a stopped run again from its record, without its completed nodes: its workflow,
                             message, inputs, definitions, item, base branch and checkout hand-off, recorded as
                             replacing it; the new run starts in the background
                             With --item: the run attention lists as the item's stop
  workflow wake [--watch] [--json] Wake due continuations across this install
  workflow signal --ref <ref> [--data-file <path|->] [--json]
                             Signal the event wait a ref names, as workflow get and status show it
  workflow cancel [--run <run-id>] [--project <project>] [--item <key>] [--all] [--data-file <path|->] [--json]
                             Cancel a pending run before it starts, or a running or paused one while a process executes it
                             A run no process executes is refused, unchanged; the refusal says what ends it
                             With --item: the item's pending or running run; refuses when several are
  workflow abandon [--run <run-id>] [--project <project>] [--item <key>] [--all] [--data-file <path|->] [--json]
                             Mark a run cancelled, stopping a live owner first, and release its worktrees
                             With --item: the item's pending, running or paused run; refuses when several are
  workflow release-container --run <run-id> [--data-file <path|->] [--json]
                             Remove again an ended container run's managed container that its own teardown left behind,
                             as a container_leaked attention item names it
  workflow cleanup [--days <n>] [--yes] [--data-file <path|->] [--json]
                             List runs that ended more than n days ago (default: 7), and state revisions older than that;
                             with --yes, delete them with their artifacts, logs and frozen sources
  workflow cleanup --orphans [--yes] [--data-file <path|->] [--json]
                             List the files of runs this store has no row for; with --yes, remove them
                             Refuses to remove while this home also holds another store history
  workflow cleanup --retention [--yes] [--data-file <path|->] [--json]
                             List the files and streamed provider events of runs that ended more than retention.days
                             ago; with --yes, remove them, keeping their rows and every other event
  workflow end-turn [--run <run-id>] [--project <project>] [--item <key>] [--data-file <path|->] [--json]
                             Record a request to end a running run's stalled turns, discarding their unfinished work;
                             the run keeps running, and its owner ends a stall still observed at its next check
                             With --item: the item's running run with a stalled turn
                             --data-file may add stalls: the ones you saw; refused if they changed since
  workflow answer --ref <ref> [--choose <id>]... [--recommended] [--text <text>] [--data-file <path|->] [--as <name>] [--json]
                             Answer a paused attention wait, or an ask, by its ref
  workflow withdraw --ref <ref> [--data-file <path|->] [--as <name>] [--json]
                             Withdraw an ask, or the open waits (wait:<run-id>), a completed run left;
                             it closes unanswered
  workflow claim --ref <ref> [--minutes <minutes>] [--data-file <path|->] [--as <name>] [--json]
                             Claim an attention item by its ref before working it: another operator's answer is refused
                             (claim_held) until the lease ends (--minutes, default 15, at most 120) or you release it.
                             Claiming again renews it; --as names who holds it
  workflow release --ref <ref> [--data-file <path|->] [--as <name>] [--json]
                             Release your claim on an attention item by its ref, so another operator can claim it
  workflow label --ref <ref> [--set <k=v>]... [--unset <k>]... [--data-file <path|->] [--json]
                             Set or remove labels on the attention wait a ref names; only a paused run's
                             wait: attention takes labels
  workflow reset-sessions --workflow <name> [--scope <key>] [--all-scopes] [--node <id>] [--data-file <path|->] [--json]
                             Delete a workflow's persisted per-node sessions, so its nodes start fresh: in one scope
                             (--scope), or in every scope (--all-scopes); --node narrows it to one node
  ruling record --project <id|name|key> --item <key> --text <text> [--data-file <path|->] [--as <name>] [--json]
                             Record a ruling on an item: a decision made without a question. Every later read of the
                             item shows it with the answers; lists the starts already waiting on the item that will run
                             without it, with how to stop each
  ruling withdraw --ruling <id> [--data-file <path|->] [--as <name>] [--json]
                             Withdraw a ruling by its id; the record stays and says so. Lists the waiting starts that
                             will run with it still standing
  item order --url <url> [--priority] [--input <name=value>]... [--data-file <path|->] [--json]
                             Order an issue or pull request by its URL: finds the project's registered order binding
                             (archon pack bindings --apply registers a pack's) and fires it, as trigger fire would.
                             Refused when the item is already in work, naming what it is at
  item end --project <id|name|key> --item <key> --reason <text> [--data-file <path|->] [--as <name>] [--json]
                             End an item: nothing more will happen on it, so it rests and the refused starts already on it leave attention, until a new step, start or resume opens it; a run that failed with an unknown outcome stays listed and keeps it failed until it is resumed or abandoned
                             Reads show who ended it and why. Refused while anything on the item is active or waiting,
                             naming it; --as records who ends it
  link record --project <id|name|key> --item <key> --kind <depends_on|part_of|duplicate_of> --to <key> [--data-file <path|->] [--as <name>] [--json]
                             Record a link from one item to another of the same project: depends_on, part_of or
                             duplicate_of, read from --item to --to. Recording it again leaves one link
  link withdraw --link <id> [--project <id|name|key>] [--data-file <path|->] [--as <name>] [--json]
                             Withdraw a link by its id; the record stays and says who withdrew it and when
  item list --project <id|name|key> [--state <state>]... [--data-file <path|->] [--json]
                             A project's items, run or not, by where they stand now, most recently active first;
                             without --state, every item not done or resting, so what is in flight or needs a decision
  workflow items [--json]    This project's items with a run started in a window (default the last 30 days),
                             each with all its runs, questions, answers and merge, ordered by item id: the history read
                             (item list reads where items stand now)
  workflow result <run-id> --project-of <run-id> [--json]
                             A run's returned result and outcome, read only in the project of the run
                             --project-of names (archon:script runResult())
  item merge-record --project <id|name|key> --item <key> --change <ref> --at <ISO time> [--commit <sha>] [--branch <name>] [--data-file <path|->] [--json]
                             Record that an item's change merged, as the forge reported it. Recorded once: a second
                             report keeps the first; never creates the item
  landing record --project <id|name|key> --item <key> --branch <name> [--from <start-point>] [--data-file <path|->] [--json]
                             Record the branch an item's change lands on. Every fresh run on the item, and on
                             an item part_of it that records none, is cut from it and proposes against it.
                             Recording again replaces it. With --from, first create the branch on the remote
  workflow config --project <project> [--item <key>] --config <absolute path> [--data-file <path|->] [--as <name>] [--json]
                             Set the run config an item runs on from its next start; without --item, every open item
                             of the project. Runs in progress and queued starts keep theirs, and are listed
  item title-set --project <id|name|key> --item <key> --title <title> [--data-file <path|->] [--json]
                             Set what an item is called, writing the item on first use. Every read of the item returns
                             it beside the key. Setting it again replaces it
  item priority-set --project <id|name|key> --item <key> [--data-file <path|->] [--json]
                             Give an item priority, writing the item on first use. Its queued starts, and those of items
                             part_of it, go ahead of ordinary queued starts on each resource at the next drain; a held
                             slot is never taken
  item priority-withdraw --project <id|name|key> --item <key> [--data-file <path|->] [--json]
                             Remove an item's own priority; one it has from a work order it is part_of stays until
                             withdrawn there
  item change-record --project <id|name|key> --item <key> --change <ref> [--data-file <path|->] [--json]
                             Record the change proposed for an item, such as its pull request URL. A run's end on
                             the item records a merge the forge reports for it, however it was merged. Recording
                             again replaces it
  workflow notice <text> [--json] Inside a workflow node: say what the run did, for whoever watches attention
                             with --notices. Never pauses the run and cannot be answered
  workflow event emit --run-id <id> --type <event-type> [--data <json>]
                             Emit a workflow event into a run
  workflow test [<name>|<folder>|<path>] [--json]
                             Run declared dry-run fixtures (fixtures/*.stubs.yaml) for a
                             workflow, a workflow folder or pack (by name or directory
                             path); relative paths resolve from the invoking directory before the
                             repository root. With no target, runs every fixture. Never creates a
                             run or contacts a provider; exec-code fixtures execute in a
                             scratch worktree of HEAD
  workflow types <name|folder|path> [--json]
                             Generate TypeScript for each node's output_format: the node
                             output types and every enum's values. A pack (by name or
                             directory path) writes <pack>/.shared/outputs.generated.ts; a single
                             workflow needs --out. --check fails when the file is stale
  script types [--json]      Print the TypeScript declaration of the archon:script module a workflow
                             script imports, for an editor or tsc over a pack's scripts
  script preload --out <file> [--json]
                             Write the preload file that provides the archon:script module, to run or
                             test a workflow script outside a run: bun --preload <file> script.ts
  isolation list [--data-file <path|->] [--json]
                             List all active worktrees/environments
  isolation cleanup --days <n> [--data-file <path|->] [--json]
                             Remove eligible worktrees inactive for n+ days, and containers created n+ days ago
  isolation cleanup --merged [--include-closed] [--release-gone] [--data-file <path|->] [--json]
                             Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote
  isolation complete --branch <name> [--force] [--data-file <path|->] [--json]
                             Remove a branch's worktree and local branch; keep its remote branch
  isolation cleanup schedule install|remove|status [--json]
                             Manage the OS timer that runs the merged cleanup
  serve                      Start the web UI server (binary installs download server and UI on first run)
  skill add [path]           Add archon-cli into .claude/skills and .agents/skills
  skill export --out <dir>   Write the archon-attention skill /mcp serves into <dir>/archon-attention/
  provider add <id...>       Add maintained providers matching this Archon release (connects your agent CLI or SDK)
  plugin search [words] [--json] Find plugins listed on archon.diy/plugins
  plugin check <folder|owner/repo[/path][@tag]> [--json]
                             For publishers: whether a plugin can be installed, on which platforms, and what to fix.
                             It never starts the plugin, so a pass does not prove that it runs
  plugin add <folder|owner/repo[/path][@tag]>
                             Add a plugin from GitHub (default: binary plugins the latest release, workflow packs the default branch),
                             or a workflow pack from a folder on this machine, as the folder is now. Files Git ignores are
                             left out; outside a repository, the folder's own .gitignore files decide. A folder that exists is taken
                             before a GitHub id of the same name. Its pack is added as <owner>/<name> from its manifest
  plugin update <id>[@tag]   Reinstall an installed plugin at a tag, or its latest release or default branch;
                             a pack from a folder, as the folder is now, without the files Git ignores
  plugin remove <id>         Delete the files an installed plugin wrote
  plugin copy <id|bundled-pack> Copy an installed or bundled workflow pack into this project's .archon/workflows/
  plugin list [--json]       Show installed plugins with tag and commit, or the folder a pack came from
  doctor [--json]            Verify installed provider diagnostics, DB, holds, and adapters. Not only a read: it refreshes
                             each subscription login stored in Archon that has expired or expires within five minutes and
                             saves the new grant, and when it checks Pi it runs the key commands Pi is configured with
  update [--json]            Update a source, quick-installer or Homebrew install: hold new starts, wait for live runs,
                             back up, move to the new code, check, and withdraw only the hold it set; Docker is told what to run
  auth github                Connect your GitHub identity via device flow (multi-user installs)
  ai key set <vendor> --name <n> Store a named AI API key for the install (key read from prompt/stdin)
  ai login <vendor> --name <n> [--token]
                             Store a named Claude, ChatGPT/Codex, or Copilot subscription
  ai logout <vendor> --name <n> Remove a stored AI credential
  ai tier set <t> <p> <m> [--effort <e>] [--scope <user|install>]
                             Set a model tier (small/medium/large) → provider/model
  ai tier list [--json]      Show configured tiers (install + yours) vs built-in defaults
  ai tier unset <tier> [--scope <user|install>]
                             Unset a tier override (built-ins: claude/codex only)
  ai alias set <@n> <p> <m> [--effort <e>] [--scope <user|install>]
                             Set a @custom model alias
  ai alias list [--json]     Show configured @custom aliases (install + yours)
  ai alias unset <@name> [--scope <user|install>]
                             Remove a @custom alias
  ai capacity [list] [--json] Show provider attempts holding concurrency.providers capacity
  ai default <p> [<model>] [--scope <user|install>]
                             Set the default assistant (+ chat model)
                             A --scope user default covers chat and, for claude and codex, the tiers nobody has set, unless --config sets an assistant.
                             A workflow node uses the install or repo default when it, its workflow and --config give no provider.
  telemetry status           Show anonymous telemetry state (enabled, reason, ID, host)
  telemetry reset            Rotate the anonymous install UUID
  telemetry no-match         Record an agent decision that no workflow fits
  docs [<page>[#<heading>]]  Read this version's documentation offline: what to read when and the folder holding
                             every page and example pack, or one page as Markdown
  validate workflows [name] [--json] Validate one workflow, or the project's and the Archon home's own
  validate commands [name] [--json] Validate one command file, or every command file and script
  version, --version, -V     Show version info (also -v when used alone)
  help [command] [subcommand] Show this help message

Options:
  --chat-project-id <id>     workflow artifacts|attention|event|get|items|logs|result|runs|status|wait: Confine the command to one registered project, by id, as chat does
  --cwd <path>               Override working directory (default: current directory)
  --base-branch <name>       project add|set: The branch the project's worktrees start from; omit at registration to follow the remote
                             default. It must exist on the selected remote, or as a local branch when the
                             repository has no remote. Use --base for a run's override.
  --folder                   project add: Register the directory --path names, with or without git, as a folder project
  --input <name>=<value>     workflow dry-run: Supply a declared workflow input; repeat per input
  --input-file <name>=<path> workflow dry-run: Supply a declared workflow input from a file's contents; repeat per input
  --model <name>=<spec>      workflow dry-run: Rebind small/medium/large or @alias for one run; repeat per binding
  --config <path>            workflow dry-run: Load a sparse YAML config layer for the dry run
  --stubs <path>             workflow dry-run: YAML node-output map for the dry run
  --stubs-init <path>        workflow dry-run: Write a dry-run stub scaffold and exit; omits child workflows.
                             Reached child workflows need authored stubs unless fan-out items resolve to [].
  --default-stubs            workflow dry-run: Fill missing reached AI, bash, and script nodes with validated placeholders during the dry run.
                             With --exec-code, unstubbed bash/script nodes execute locally instead. Explicit stubs suppress bodies, not probes.
                             Reached child workflows need authored stubs unless fan-out items resolve to [].
  --exec-code                workflow dry-run: Execute trusted unstubbed bash/script bodies and loop until_bash probes locally during the dry run, even with --default-stubs.
                             Explicit stubs suppress bodies, not probes; default is no code execution.
  --providers <ids>          setup: Add comma-separated maintained providers, skipping the setup provider question
  --spawn                    setup: Open the setup wizard in a new terminal window
  --quiet, -q                Log warnings and errors only (the default except for serve)
  --verbose, -v              Show debug-level logs (on stderr; on stdout for serve)
  --json                     Print JSON, on a command whose usage shows [--json]; any other command refuses it
  --events                   workflow status|get: With --json --verbose: raw event rows instead of node summaries
  --as <name>                The name the operator acting declares for itself, recorded as said (never checked)
  --lost                     workflow status: Only active runs reported unreachable: their recorded owner on this host does not answer
  --all                      workflow status: All projects, not only the current one
  --status <status>          workflow runs: Only runs in one status (running, completed, failed, ...)
  --item <key>               workflow runs: Read the item's runs, open questions and answers
                             workflow wait: The item to wait on: its live runs, and its starts still waiting to run
                             trigger fire: The item the start belongs to
  --no-item                  trigger fire: Start the run on no item instead of inheriting the firing run's item
  --priority                 trigger fire: Give the start's item priority once, when the fire is accepted
  --open                     workflow runs: The open-work inbox: failed runs nothing has adopted or superseded; items whose end holds are left out
  --limit <n>                workflow items: Items a page (default 20, at most 100)
  --timeout <seconds>        workflow wait: Give up after N seconds (default: wait indefinitely)
  --follow                   workflow logs: Stream appended rows until the run ends
  --format <jsonl|text>      workflow logs: jsonl (default) prints the exact transcript;
                             text renders it as progress lines for a human
  --port <port>              serve: Override the server port (default: 3090)
  --download-only            serve: Download server and web UI without starting the server
  --no-wake                  serve: Continue no paused runs and record no waker pass; another waker continues them
  --force                    setup: Overwrite existing values instead of merging

Examples:
  archon chat "What does the orchestrator do?"
  archon workflow list
  archon workflow run --workflow sdlc-triage --project my-app --item issue-42 --input issue=42
  archon workflow run --workflow sdlc-build --project my-app --item issue-42 --input issue=42 --branch fix/login
  archon workflow run --workflow sdlc-triage --project my-app --item issue-42 --input issue=42 --no-follow --json
  archon workflow dry-run sdlc-triage --input issue=42 --stubs ./stubs.yaml --json
  archon workflow try --workflow my-draft --project my-app --source ../my-app-draft
  archon workflow runs --json
  archon workflow runs --since 7d --failed
  archon workflow get <run-id> --json
  archon workflow artifacts <run-id> plan.md
  archon project list --json
  archon project add --path . --json
  archon project config <id|name|key> --json
  archon project set --project <id|name|key> --clear-base-branch
  archon project remove --project <id|name|key> --json
  archon workflow logs <run-id> --follow
  archon workflow logs <run-id> --follow --format text
  archon workflow wait <run-id> --json
  archon workflow pause --run <run-id>
  archon workflow resume --run <run-id>
  archon workflow restart --run <run-id>
  archon workflow cancel --run <run-id>
  archon workflow cancel --project my-app --item issue-42
  archon workflow runs --open
  archon workflow run --workflow sdlc-review --project my-app --item issue-42 --input issue=42 --adopt <run-id>
  archon forge <operation> --help    # that operation's request fields and an example
  archon skill add
  archon skill add /path/to/project
  archon skill add --pack owner/repo
  archon plugin add coleam00/Archon/plugins/forge-github

`;

  it('advertises throughput on the two run-history views', () => {
    expect(scopedHelpOptions(['workflow', 'get'])).toContain('--throughput');
    expect(scopedHelpOptions(['workflow', 'get'])).toContain('per recorded agent attempt and run');
    expect(scopedHelpOptions(['workflow', 'runs'])).toContain('--throughput');
    expect(scopedHelpOptions(['workflow', 'runs'])).toContain('across listed runs');
  });

  it('archon --help matches the supported global index byte-for-byte', () => {
    expect(`${renderHelp()}\n`).toBe(EXPECTED_GLOBAL_HELP);
  });

  it('archon help <cmd> [<subcmd>] matches archon <cmd> [<subcmd>] --help', () => {
    for (const argv of [
      ['workflow', 'run'],
      ['isolation', 'cleanup'],
      ['workflow', 'logs'],
      ['workflow', 'attention', 'label'],
      ['workflow', 'abandon'],
    ]) {
      const viaHelp = spawnSync(process.execPath, [CLI_ENTRY, 'help', ...argv], {
        encoding: 'utf8',
        env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1' },
      });
      const viaFlag = spawnSync(process.execPath, [CLI_ENTRY, ...argv, '--help'], {
        encoding: 'utf8',
        env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1' },
      });
      expect(viaHelp.status).toBe(0);
      expect(viaFlag.status).toBe(0);
      expect(viaHelp.stdout).toBe(viaFlag.stdout);
      expect(viaFlag.stdout).toBe(`${renderHelpFor(argv, {}, operationFacts)}\n`);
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

it('documents host metadata separately from plugin operations', () => {
  const scoped = renderHelp('forge', 'metadata');
  expect(scoped).toContain('without credentials or forge operations');
  expect(renderHelp()).not.toContain('forge metadata');
});

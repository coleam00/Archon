/**
 * The CLI accepts every `archon` command the docs and the two skills name. Its dispatch guards
 * decide, so a changed declaration changes this check with no edit here.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { declaredCommand, declaredPaths, UNADVERTISED_PATHS } from './accepted-flags';
import { cliArgOptions } from './args';
import { isVersionRequest, rejectFlags, rejectVersionFlags, rejectWords } from './dispatch-guards';
import { type FenceState, nextFence } from './docs/plain-markdown';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

/** Each `skip` holds pages that name old commands on purpose. */
const SOURCES: readonly { folder: string; pages: string; skip?: string }[] = [
  { folder: 'packages/docs-web/src/content/docs', pages: '**/*.{md,mdx}', skip: 'upgrading/' },
  { folder: '.claude/skills/archon-cli', pages: '**/*.md' },
];
/** Written whole: CI runs this test for a changed Markdown file whose path a test names. */
const ATTENTION_SKILL = 'packages/core/src/operations/attention-skill/SKILL.md';

interface DocumentedCommand {
  /** The 1-based line the command starts on. */
  line: number;
  command: string;
}

/** A code span, which may wrap a line but not cross a blank one. */
const CODE_SPAN = /(?<!`)(`+)(?!`)(?<text>(?:(?!\n\s*\n)[\s\S])*?[^`])\1(?!`)/g;

/** A command in a code block, with the lines a backslash at the end of one continues it on. */
const CODE_LINE = /^[ \t>]*(?<text>archon[ \t](?:.*\\\n)*.*)$/gm;

/** The indent, inside any block quote, that makes a line outside a fence a code block's. */
const INDENTED = /^(?: {0,3}> ?)*(?: {4}| {0,3}\t)/;

/** Every code span, and every line of a code block, that starts with `archon`. */
function commandsIn(markdown: string): DocumentedCommand[] {
  // The text outside fences and the text of code blocks, each with an empty line for every line it
  // leaves out, so a match in either still counts the page's lines. An indented line is in both: in
  // a list it may be prose.
  const prose: string[] = [];
  const code: string[] = [];
  let fence: FenceState;
  for (const line of markdown.replaceAll('\r\n', '\n').split('\n')) {
    const before = fence;
    fence = nextFence(fence, line);
    const outside = before === undefined && fence === undefined;
    const inside = before !== undefined && fence !== undefined;
    prose.push(outside ? line : '');
    code.push(inside || (outside && INDENTED.test(line)) ? line : '');
  }
  const matches = (lines: readonly string[], pattern: RegExp): DocumentedCommand[] => {
    const text = lines.join('\n');
    return [...text.matchAll(pattern)].map(match => ({
      line: text.slice(0, match.index).split('\n').length,
      command: (match.groups?.text ?? '').replace(/\\?\n[\s>]*/g, ' ').trim(),
    }));
  };
  return [...matches(prose, CODE_SPAN), ...matches(code, CODE_LINE)]
    .filter(({ command }) => /^archon\s/.test(command))
    .sort((a, b) => a.line - b.line);
}

/** One shell word: a quoted text or a `<placeholder>` is part of one, spaces and all. */
const WORD = /\s*((?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|<[^<>]*>|\\.|[^\s"'|;&<>\\])+)/y;

/** What a shell takes off a word: its quotes, and a backslash before a character. A placeholder stays. */
const QUOTING = /"((?:\\.|[^"\\])*)"?|'([^']*)'?|(<[^<>]*>)|\\(.)/g;

/** The words a shell passes after `archon`, up to a comment, a pipe, a redirect or the next command. */
function wordsOf(command: string): string[] {
  const words: string[] = [];
  WORD.lastIndex = 0;
  for (let word = WORD.exec(command)?.[1]; word !== undefined; word = WORD.exec(command)?.[1]) {
    if (word.startsWith('#')) break;
    words.push(word.replace(QUOTING, '$1$2$3$4'));
  }
  return words.slice(1);
}

/** Why the CLI does not accept `command`, or undefined when it does. */
function refusal(command: string): string | undefined {
  const args = wordsOf(command);
  if (isVersionRequest(args)) return rejectVersionFlags(args);
  let parsed;
  try {
    parsed = parseArgs({ args, options: cliArgOptions, allowPositionals: true, strict: true });
  } catch (error) {
    return (error as Error).message;
  }
  const { positionals, values } = parsed;
  const { path, runs, next } = declaredCommand(positionals);
  const named = path.join(' ');
  if (UNADVERTISED_PATHS.includes(named)) return `No operator is told about archon ${named}.`;
  if (next.length > 0 && /^(?:<.*>|\.\.\.)$/.test(positionals[path.length] ?? '')) {
    const accepted = declaredPaths().some(
      declared =>
        (path.length === 0 || declared.startsWith(`${named} `)) &&
        rejectFlags(declared.split(' '), values) === undefined
    );
    return accepted ? undefined : `No command under archon ${named} reads these flags together.`;
  }
  // Elsewhere `...` stands for the arguments a page leaves out.
  const words = positionals.filter(word => word !== '...');
  // Asked as help, the guard accepts the bare name of a group (`archon trigger`), and answers for
  // `state` and `forge`, which otherwise refuse an unknown word themselves. It is asked again with
  // the flags and the words a command reads, of which a bare group has none.
  return (
    rejectWords(words, { ...values, help: true }) ??
    (!runs && Object.keys(values).length === 0 ? undefined : rejectFlags(words, values))
  );
}

/** Every refused command in `markdown`, by the line it starts on. */
function refusedIn(markdown: string): { line: number; command: string; refused: string }[] {
  return commandsIn(markdown).flatMap(({ line, command }) => {
    const refused = refusal(command);
    return refused === undefined ? [] : [{ line, command, refused }];
  });
}

describe('documented commands', () => {
  it('are all accepted by the CLI', () => {
    const files = SOURCES.flatMap(({ folder, pages, skip }) => {
      const found = [...new Bun.Glob(pages).scanSync({ cwd: join(REPO_ROOT, folder) })]
        .map(file => file.replaceAll('\\', '/'))
        .filter(file => skip === undefined || !file.startsWith(skip));
      expect(found.length, `no pages in ${folder}`).toBeGreaterThan(0);
      return found.sort().map(file => `${folder}/${file}`);
    });
    const wrong = [...files, ATTENTION_SKILL].flatMap(file =>
      refusedIn(readFileSync(join(REPO_ROOT, file), 'utf8')).map(
        ({ line, command, refused }) => `${file}:${line} ${command}: ${refused.split('\n')[0]}`
      )
    );
    expect(wrong).toEqual([]);
  });

  it.each<[string, string, number[]]>([
    ['a made-up flag', '`archon doctor --made-up`', [1]],
    ['a real flag on the wrong command', '`archon doctor --watch`', [1]],
    ['an unknown command', '`archon frob`', [1]],
    ['an unknown subcommand of state', '`archon state frob`', [1]],
    ['a word the command does not read', '`archon doctor <dir>`', [1]],
    ['a flag on a bare group', '`archon trigger --json`', [1]],
    ['a made-up flag after a placeholder', '`archon ai ... --made-up`', [1]],
    ['a made-up flag after a text flag', '`archon workflow runs --project --made-up`', [1]],
    ['a text flag without its value', '`archon workflow runs --project`', [1]],
    ["a made-up flag on a group's help", '`archon item --help --made-up`', [1]],
    ['an indented code block', 'Text.\n\n    archon doctor\n    archon doctor --watch', [4]],
    ['a span that wraps a line', 'Text.\n\nRun `archon doctor\n--made-up` now.', [3]],
    [
      'a command continued over lines',
      '```bash\necho\narchon doctor \\\n  --made-up\narchon doctor --watch\n```\n`archon frob`',
      [3, 5, 7],
    ],
  ])('refuses %s', (_case, markdown, lines) => {
    expect(refusedIn(markdown).map(({ line }) => line)).toEqual(lines);
  });

  it.each([
    ['a bare group', '`archon trigger`'],
    ['a placeholder for a command word', '`archon ai ... --scope user` and `archon <command>`'],
    ['a placeholder for other arguments', '`archon workflow run ... --branch <branch>`'],
    ['a quoted value that names a flag', '`archon chat "explain --made-up"`'],
    ['a version request', '`archon --version`'],
    ['a comment', '```bash\narchon doctor # not --made-up\n```'],
    ['what follows a pipe', '```bash\narchon workflow status --json | jq --made-up\n```'],
  ])('accepts %s', (_case, markdown) => {
    expect(commandsIn(markdown)).not.toEqual([]);
    expect(refusedIn(markdown)).toEqual([]);
  });
});

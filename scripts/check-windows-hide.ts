import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gitOutput } from './check-test-cleanup-drift';

/**
 * Every child process Archon starts is a console program. On Windows, a console program started
 * without `windowsHide` opens a console window even when its parent has none, and a background
 * workflow run then steals focus. This check reads each spawn-family call under
 * each package's `src` and `scripts/` and requires `windowsHide` in its arguments. A call that must
 * show a real window carries `windows-hide-exempt: <reason>` on its line, the line above it, or
 * inside its arguments.
 *
 * Test, test-support and fixture files inherit the hidden console of the test runner, so their
 * ordinary spawns are not checked. A `detached: true` spawn creates a console of its own on
 * Windows, so the check holds those to `windowsHide` even in a test. That limit is what keeps
 * running the suite from a detached workflow run from flashing windows.
 *
 * `--scope <dir>` (repeatable; `check:changed` passes it) reads only the checked files under
 * those directories.
 *
 * Limits:
 * - Calls made through a local wrapper are checked at the wrapper's own spawn call, not at its
 *   callers. A wrapper that forwards its caller's options cannot be inspected; exempt its call.
 * - Import bindings are read textually. A call through a binding the file shadows locally is
 *   still matched; a spawn reached some other way (a dynamic `import()`, a re-export) is missed.
 * - Strings, comments and template literals are masked, so `spawn(` in prose never matches and
 *   a call inside a template interpolation is not read.
 * - Regex literals are not masked; a pattern containing a spawn name followed by `(` can match.
 */

const REPO_ROOT = resolve(import.meta.dir, '..');
const CHECKED_FILE = /\.(?:[cm]?ts|tsx)$/;
const CHILD_PROCESS_MODULE = /^(?:node:)?child_process$/;
const SPAWNERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'];
const EXEMPT = /windows-hide-exempt:\s*\S/;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|test-support|test-fixtures|fixtures)\/|\.(?:test|spec)\./;

export type Scope = readonly string[] | undefined;

interface Comment {
  start: number;
  end: number;
  text: string;
}

interface Bindings {
  /** Local name to the `node:child_process` function it imports. */
  names: Map<string, string>;
  /** Names bound to the module object (`import * as cp`). */
  namespaces: Set<string>;
}

export interface SpawnCall {
  callee: string;
  /** Offset of the callee identifier. */
  start: number;
  /** Offset of the opening parenthesis. */
  open: number;
  /** Offset of the matching closing parenthesis. */
  close: number;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The source with comments, strings and template literals replaced by spaces (newlines kept),
 * and every comment it replaced. Masking first means call matching and parenthesis pairing
 * cannot see punctuation inside prose or literals.
 */
export function scanSource(text: string): { masked: string; comments: Comment[] } {
  // Split by UTF-16 unit, not code point: every offset below is a `string` index.
  const chars = text.split('');
  const comments: Comment[] = [];
  const blank = (from: number, to: number): void => {
    for (let index = from; index < to; index++) {
      if (chars[index] !== '\n') chars[index] = ' ';
    }
  };
  let index = 0;
  while (index < text.length) {
    const span = spanAt(text, index);
    if (span === null) {
      index++;
      continue;
    }
    if (span.comment)
      comments.push({ start: index, end: span.stop, text: text.slice(index, span.stop) });
    blank(index, span.stop);
    index = span.stop;
  }
  return { masked: chars.join(''), comments };
}

interface Span {
  /** Where the comment or literal ends, exclusive. */
  stop: number;
  /** Whether the span is a comment. */
  comment: boolean;
}

/** The end of the comment or quoted literal starting at `index`, or null for ordinary code. */
function spanAt(text: string, index: number): Span | null {
  const char = text[index];
  const next = text[index + 1];
  if (char === '/' && next === '/') return lineComment(text, index);
  if (char === '/' && next === '*') return blockComment(text, index);
  // The whole template, interpolation included, is opaque: a call written inside `${}` is
  // outside this check's reach (see the limits above).
  if (char === '"' || char === "'") return quoted(text, index);
  if (char === '`') return template(text, index);
  return null;
}

function lineComment(text: string, index: number): Span {
  const end = text.indexOf('\n', index);
  return { stop: end === -1 ? text.length : end, comment: true };
}

function blockComment(text: string, index: number): Span {
  const end = text.indexOf('*/', index + 2);
  return { stop: end === -1 ? text.length : end + 2, comment: true };
}

function quoted(text: string, index: number): Span {
  const quote = text[index];
  let stop = index + 1;
  while (stop < text.length && text[stop] !== '\n') {
    if (text[stop] === '\\') stop += 2;
    else if (text[stop] === quote) {
      stop++;
      break;
    } else stop++;
  }
  return { stop: Math.min(stop, text.length), comment: false };
}

function template(text: string, index: number): Span {
  let stop = index + 1;
  while (stop < text.length) {
    if (text[stop] === '\\') {
      stop += 2;
      continue;
    }
    if (text[stop] === '`') {
      stop++;
      break;
    }
    // An interpolation may hold another template; its closing backtick must not be read as
    // this template's end, which would expose the inner text as code.
    if (text[stop] === '$' && text[stop + 1] === '{') {
      stop = interpolation(text, stop + 2);
      continue;
    }
    stop++;
  }
  return { stop: Math.min(stop, text.length), comment: false };
}

/** Just past the `}` that closes an interpolation whose body starts at `index`. */
function interpolation(text: string, index: number): number {
  let depth = 1;
  let stop = index;
  while (stop < text.length && depth > 0) {
    const span = spanAt(text, stop);
    if (span !== null) {
      stop = span.stop;
      continue;
    }
    if (text[stop] === '{') depth++;
    else if (text[stop] === '}') depth--;
    stop++;
  }
  return stop;
}

function addNamedBinding(bindings: Bindings, clause: string): void {
  for (const element of clause.split(',')) {
    const [imported, local] = element
      .trim()
      .split(/\s+as\s+/)
      .map(part => part.trim());
    if (imported === undefined || !SPAWNERS.includes(imported)) continue;
    bindings.names.set(local ?? imported, imported);
  }
}

/** The local bindings a file imports from `node:child_process`. */
export function childProcessBindings(text: string): Bindings {
  const bindings: Bindings = { names: new Map(), namespaces: new Set() };
  // One declaration at a time: the clause may not run past `;` or a quote, so an earlier
  // `import ... from 'node:fs'` cannot be consumed together with this one.
  const imports =
    /(?:^|\n)\s*import\s+(?:type\s+)?([^;'"]*?)\s+from\s+['"]((?:node:)?child_process)['"]/g;
  for (const match of text.matchAll(imports)) {
    const clause = match[1];
    if (!CHILD_PROCESS_MODULE.test(match[2])) continue;
    const namespace = /^\*\s+as\s+(\w+)$/.exec(clause);
    if (namespace) {
      bindings.namespaces.add(namespace[1]);
      continue;
    }
    const named = /^\{([^}]*)\}$/.exec(clause);
    if (named) {
      addNamedBinding(bindings, named[1]);
      continue;
    }
    // A default import is the module object under Bun's CommonJS interop.
    if (/^[A-Za-z_$][\w$]*$/.test(clause)) bindings.namespaces.add(clause);
  }
  const requires =
    /\b(?:const|let|var)\s+\{([^}]*)\}\s*=\s*require\(['"](?:node:)?child_process['"]\)/g;
  for (const match of text.matchAll(requires)) addNamedBinding(bindings, match[1]);
  return bindings;
}

function matchingClose(masked: string, open: number): number {
  let depth = 0;
  for (let index = open; index < masked.length; index++) {
    if (masked[index] === '(') depth++;
    else if (masked[index] === ')') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Every spawn-family call in `text`, read through the file's `node:child_process` bindings. */
export function spawnCalls(text: string): SpawnCall[] {
  const { masked } = scanSource(text);
  const bindings = childProcessBindings(text);
  const calls: SpawnCall[] = [];
  const add = (callee: string, match: RegExpMatchArray): void => {
    const relativeOpen = match[0].lastIndexOf('(');
    const open = (match.index ?? 0) + relativeOpen;
    const close = matchingClose(masked, open);
    if (close !== -1) calls.push({ callee, start: match.index ?? 0, open, close });
  };
  for (const [local, imported] of bindings.names) {
    const pattern = new RegExp(`(?<![\\w$.])${escapeRegExp(local)}\\s*\\(`, 'g');
    for (const match of masked.matchAll(pattern)) add(imported, match);
  }
  for (const namespace of bindings.namespaces) {
    const pattern = new RegExp(
      `(?<![\\w$.])${escapeRegExp(namespace)}\\s*\\.\\s*(${SPAWNERS.join('|')})\\s*\\(`,
      'g'
    );
    for (const match of masked.matchAll(pattern)) add(match[1], match);
  }
  const bun = /(?<![\w$.])Bun\s*\.\s*(spawn|spawnSync)\s*\(/g;
  for (const match of masked.matchAll(bun)) add(`Bun.${match[1]}`, match);
  return calls.sort((left, right) => left.start - right.start);
}

function lineNumbers(text: string): (position: number) => number {
  const starts = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\n') starts.push(index + 1);
  }
  return position => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (starts[middle] <= position) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

function isExempt(
  comments: readonly Comment[],
  call: SpawnCall,
  lineAt: (position: number) => number
): boolean {
  const line = lineAt(call.start);
  return comments.some(comment => {
    if (!EXEMPT.test(comment.text)) return false;
    const inside = comment.start >= call.open && comment.start <= call.close;
    const sameLine = lineAt(comment.start) === line;
    const above = lineAt(comment.end - 1) === line - 1;
    return inside || sameLine || above;
  });
}

/** Failure lines for one file's text; `file` is the path shown in them. */
export function checkSource(file: string, text: string): string[] {
  const { masked, comments } = scanSource(text);
  const lineAt = lineNumbers(text);
  const test = isTestPath(file);
  const failures: string[] = [];
  for (const call of spawnCalls(text)) {
    const args = masked.slice(call.open + 1, call.close);
    // A non-detached test child inherits the test runner's console; only a detached one gets
    // a new console window of its own.
    if (test && !/\bdetached\b/.test(args)) continue;
    // The option itself, not the word: `windowsHide: false` and a shorthand variable need an
    // explicit exemption instead of reading as hidden.
    if (/\bwindowsHide\s*:\s*true\b/.test(args)) continue;
    if (isExempt(comments, call, lineAt)) continue;
    failures.push(
      `${file}:${lineAt(call.start)}: ${call.callee}() can open a console window on Windows; pass windowsHide: true, or put // windows-hide-exempt: <reason> on or above the call`
    );
  }
  return failures;
}

const inScope = (file: string, scope: Scope): boolean =>
  scope === undefined || scope.some(directory => file.startsWith(`${directory}/`));

/** A checked file: TypeScript under a package's `src`, or anywhere under `scripts/`. */
export const isCheckedPath = (path: string): boolean =>
  CHECKED_FILE.test(path) && (path.startsWith('scripts/') || /^packages\/[^/]+\/src\//.test(path));

/** Tracked and untracked checked files under `scope`, as absolute paths. */
export function windowsHideFiles(root: string, scope: Scope): string[] {
  return gitOutput(['ls-files', '--cached', '--others', '--exclude-standard'], root)
    .split('\n')
    .filter(path => isCheckedPath(path) && inScope(path, scope))
    .map(path => join(root, path))
    .filter(path => existsSync(path));
}

/** Every `--scope <dir>` value, without a trailing slash; `undefined` when there is none. */
export function parseScope(argv: readonly string[]): Scope {
  const directories: string[] = [];
  for (
    let index = argv.indexOf('--scope');
    index !== -1;
    index = argv.indexOf('--scope', index + 1)
  ) {
    const directory = argv[index + 1];
    if (directory === undefined || directory.startsWith('--')) {
      throw new Error('--scope needs a directory');
    }
    directories.push(directory.replace(/\/+$/, ''));
  }
  return directories.length > 0 ? directories : undefined;
}

function main(): void {
  const scope = parseScope(process.argv);
  const files = windowsHideFiles(REPO_ROOT, scope);
  const failures = files.flatMap(file =>
    checkSource(relative(REPO_ROOT, file).split('\\').join('/'), readFileSync(file, 'utf8'))
  );
  if (failures.length > 0) {
    console.error(['windowsHide check failed:', ...failures.map(line => `  ${line}`)].join('\n'));
    process.exit(1);
  }
  const scoped = scope === undefined ? '' : ` (scoped to ${scope.join(', ')})`;
  console.log(`windowsHide check passed${scoped}: ${files.length} files.`);
}

if (import.meta.main) main();

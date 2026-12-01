import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { gitOutput } from './check-test-cleanup-drift';

/**
 * Every child process Archon starts is a console program. On Windows, a console program started
 * without `windowsHide` opens a console window even when its parent has none, and a background
 * workflow run then steals focus. This check parses each spawn-family call under each package's
 * `src` and `scripts/` and requires `windowsHide: true` in the call's options object. A call that
 * must show a real window carries `windows-hide-exempt: <reason>` on its line, the line above it,
 * or inside its arguments.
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
 * - A spawn reached through a dynamic `import()` or a re-export is missed.
 * - `windowsHide` must be a literal `true` on an option of the call itself: a spread, a variable,
 *   or a nested object (such as `JSON.stringify({ windowsHide: true })`) does not count.
 */
const REPO_ROOT = resolve(import.meta.dir, '..');
const CHECKED_FILE = /\.(?:[cm]?ts|tsx)$/;
const CHILD_PROCESS_MODULE = /^(?:node:)?child_process$/;
const SPAWNERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'];
const EXEMPT = /windows-hide-exempt:\s*\S/;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|test-support|test-fixtures|fixtures)\/|\.(?:test|spec)\./;

export type Scope = readonly string[] | undefined;

interface Bindings {
  /** Local name to the `node:child_process` function it imports. */
  names: Map<string, string>;
  /** Names bound to the module object (`import * as cp`, default import, `require`). */
  namespaces: Set<string>;
}

interface Comment {
  pos: number;
  end: number;
  text: string;
}

const BUN_SPAWNERS = new Set(['spawn', 'spawnSync']);

/** The file's comments, read as trivia of the parsed nodes so a template cannot hide one. */
function commentsOf(source: ts.SourceFile): Comment[] {
  const text = source.getFullText();
  const comments: Comment[] = [];
  const seen = new Set<number>();
  const add = (ranges: ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      comments.push({ pos: range.pos, end: range.end, text: text.slice(range.pos, range.end) });
    }
  };
  const walk = (node: ts.Node): void => {
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    add(ts.getTrailingCommentRanges(text, node.getEnd()));
    // `forEachChild` skips punctuation, so a comment inside an empty object literal belongs to
    // a token only `getChildren` returns.
    for (const child of node.getChildren(source)) walk(child);
  };
  walk(source);
  return comments;
}

/** Whether `node` is a `require('child_process')` call. */
function isChildProcessRequire(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    CHILD_PROCESS_MODULE.test(node.arguments[0].text)
  );
}

/** Add `local` as the spawner `imported` names, when it is one. */
function addNamedBinding(bindings: Bindings, local: ts.Node, imported: ts.Node | undefined): void {
  if (
    ts.isIdentifier(local) &&
    imported !== undefined &&
    ts.isIdentifier(imported) &&
    SPAWNERS.includes(imported.text)
  )
    bindings.names.set(local.text, imported.text);
}

function bindImport(node: ts.ImportDeclaration, bindings: Bindings): void {
  if (
    !ts.isStringLiteralLike(node.moduleSpecifier) ||
    !CHILD_PROCESS_MODULE.test(node.moduleSpecifier.text)
  )
    return;
  // A default import is the module object under Bun's CommonJS interop.
  if (node.importClause?.name) bindings.namespaces.add(node.importClause.name.text);
  const named = node.importClause?.namedBindings;
  if (named && ts.isNamespaceImport(named)) {
    bindings.namespaces.add(named.name.text);
    return;
  }
  if (!named || !ts.isNamedImports(named)) return;
  for (const element of named.elements)
    addNamedBinding(bindings, element.name, element.propertyName ?? element.name);
}

function bindRequire(node: ts.VariableDeclaration, bindings: Bindings): void {
  if (!node.initializer || !isChildProcessRequire(node.initializer)) return;
  if (ts.isIdentifier(node.name)) {
    bindings.namespaces.add(node.name.text);
    return;
  }
  if (!ts.isObjectBindingPattern(node.name)) return;
  for (const element of node.name.elements)
    addNamedBinding(bindings, element.name, element.propertyName ?? element.name);
}

/** The local names a file binds to `node:child_process` and its spawn-family functions. */
function childProcessBindings(file: ts.SourceFile): Bindings {
  const bindings: Bindings = { names: new Map(), namespaces: new Set() };
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) bindImport(node, bindings);
    else if (ts.isVariableDeclaration(node)) bindRequire(node, bindings);
    ts.forEachChild(node, walk);
  };
  walk(file);
  return bindings;
}

/** The spawn-family function a callee names, or null for any other expression. */
function spawnerOf(expression: ts.Expression, bindings: Bindings): string | null {
  if (ts.isIdentifier(expression)) return bindings.names.get(expression.text) ?? null;
  if (!ts.isPropertyAccessExpression(expression)) return null;
  const name = expression.name.text;
  if (ts.isIdentifier(expression.expression) && expression.expression.text === 'Bun')
    return BUN_SPAWNERS.has(name) ? `Bun.${name}` : null;
  if (!SPAWNERS.includes(name)) return null;
  const owner = expression.expression;
  if (ts.isIdentifier(owner) && bindings.namespaces.has(owner.text)) return name;
  return isChildProcessRequire(owner) ? name : null;
}

function isPropertyNamed(property: ts.ObjectLiteralElementLike, name: string): boolean {
  if (ts.isSpreadAssignment(property)) return false;
  const key = property.name;
  return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === name;
}

/** The local values the checker can read, and the writes that make one unreadable. */
interface Values {
  /** A local name to the object literal it holds, while no other declaration or write touches it. */
  objects: Map<string, ts.ObjectLiteralExpression>;
  /** Names holding an array literal, which are never options. */
  arrays: Set<string>;
}

function writtenName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
    return ts.isIdentifier(expression.expression) ? expression.expression.text : null;
  return null;
}

/** The local values a file declares: only an object a call could still read. */
function localValues(file: ts.SourceFile): Values {
  const values: Values = { objects: new Map(), arrays: new Set() };
  const forget = (name: string): void => {
    values.objects.delete(name);
    values.arrays.delete(name);
  };
  const record = (
    name: string,
    initializer: ts.Expression | undefined,
    constant: boolean
  ): void => {
    if (!constant || initializer === undefined) {
      forget(name);
      return;
    }
    if (ts.isArrayLiteralExpression(initializer)) {
      values.objects.delete(name);
      values.arrays.add(name);
      return;
    }
    // A second declaration of the name in another scope makes it ambiguous.
    if (!ts.isObjectLiteralExpression(initializer) || values.objects.has(name)) {
      forget(name);
      return;
    }
    values.arrays.delete(name);
    values.objects.set(name, initializer);
  };
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const constant = (node.parent.flags & ts.NodeFlags.Const) !== 0;
      record(node.name.text, node.initializer, constant);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const target = writtenName(node.left);
      if (target !== null) forget(target);
    }
    if (ts.isDeleteExpression(node)) {
      const target = ts.isPropertyAccessExpression(node.expression)
        ? writtenName(node.expression.expression)
        : null;
      if (target !== null) forget(target);
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  return values;
}

/** Where each spawner takes its options, counting the command as argument 0. */
const OPTIONS_INDEX: Readonly<Record<string, number>> = {
  spawn: 2,
  spawnSync: 2,
  exec: 1,
  execSync: 1,
  execFile: 2,
  execFileSync: 2,
  'Bun.spawn': 1,
  'Bun.spawnSync': 1,
};

/**
 * The call's options: the object literal or readable name in its options slot. `execFile` and
 * `spawn` may omit the args array, and `execFile`/`exec` may end with a callback, which moves
 * the options one slot earlier.
 */
function readableObject(slot: ts.Expression | undefined, values: Values): ts.Expression | null {
  return slot !== undefined && ts.isIdentifier(slot) && values.objects.has(slot.text) ? slot : null;
}

/** Whether `exec`/`execFile` ends with a callback beside an args array, so options are absent. */
function isCallbackSlot(spawner: string, earlier: ts.Expression | undefined): boolean {
  return (
    (spawner === 'exec' || spawner === 'execFile') &&
    earlier !== undefined &&
    ts.isArrayLiteralExpression(earlier)
  );
}

function optionsOf(call: ts.CallExpression, spawner: string, values: Values): ts.Expression | null {
  const index = OPTIONS_INDEX[spawner] ?? call.arguments.length - 1;
  const direct = call.arguments[index];
  const earlier = call.arguments[index - 1];
  const literal = [direct, earlier].find(
    (slot): slot is ts.ObjectLiteralExpression =>
      slot !== undefined && ts.isObjectLiteralExpression(slot)
  );
  if (literal !== undefined) return literal;
  const named = readableObject(earlier, values);
  if (direct === undefined) return named;
  if (!ts.isIdentifier(direct)) return null;
  if (values.objects.has(direct.text)) return direct;
  if (named !== null) return named;
  return isCallbackSlot(spawner, earlier) ? null : direct;
}

function objectOf(expression: ts.Expression, values: Values): ts.ObjectLiteralExpression | null {
  if (ts.isObjectLiteralExpression(expression)) return expression;
  return ts.isIdentifier(expression) ? (values.objects.get(expression.text) ?? null) : null;
}

/** What the options say about `name`: true, false, unknown, or null when they say nothing. */
function flagValue(
  options: ts.Expression | null,
  values: Values,
  name: string
): 'true' | 'false' | 'unknown' | null {
  if (options === null) return null;
  const object = objectOf(options, values);
  return object === null ? 'unknown' : flagIn(object, values, name, new Set());
}

function flagIn(
  object: ts.ObjectLiteralExpression,
  values: Values,
  name: string,
  seen: Set<ts.ObjectLiteralExpression>
): 'true' | 'false' | 'unknown' | null {
  if (seen.has(object)) return 'unknown';
  seen.add(object);
  let value: 'true' | 'false' | 'unknown' | null = null;
  for (const property of object.properties) {
    const propertyValue = propertyFlag(property, values, name, seen);
    if (propertyValue !== undefined) value = propertyValue;
  }
  // Only a cycle on the current path is unknown; a repeated spread is ordinary.
  seen.delete(object);
  return value;
}

/** What one property says about `name`, or undefined when it says nothing. */
function propertyFlag(
  property: ts.ObjectLiteralElementLike,
  values: Values,
  name: string,
  seen: Set<ts.ObjectLiteralExpression>
): 'true' | 'false' | 'unknown' | undefined {
  if (ts.isSpreadAssignment(property)) {
    // A later spread overrides what came before; one that cannot be read makes it unknown.
    const spread = objectOf(property.expression, values);
    return spread === null ? 'unknown' : (flagIn(spread, values, name, seen) ?? undefined);
  }
  // A computed key could name the flag, so its value cannot be trusted.
  if (ts.isComputedPropertyName(property.name)) return 'unknown';
  if (!isPropertyNamed(property, name)) return undefined;
  if (!ts.isPropertyAssignment(property)) return 'unknown';
  const kind = property.initializer.kind;
  if (kind === ts.SyntaxKind.TrueKeyword) return 'true';
  return kind === ts.SyntaxKind.FalseKeyword ? 'false' : 'unknown';
}

function isExempt(
  comments: readonly Comment[],
  call: ts.CallExpression,
  file: ts.SourceFile
): boolean {
  const callStart = call.getStart(file);
  const callEnd = call.getEnd();
  const lineAt = (position: number): number =>
    file.getLineAndCharacterOfPosition(position).line + 1;
  const line = lineAt(callStart);
  return comments.some(comment => {
    if (!EXEMPT.test(comment.text)) return false;
    const inside = comment.pos >= callStart && comment.pos <= callEnd;
    const sameLine = lineAt(comment.pos) === line;
    const above = lineAt(comment.end - 1) === line - 1;
    return inside || sameLine || above;
  });
}

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

function scriptKindOf(file: string): ts.ScriptKind {
  return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** Failure lines for one file's text; `file` is the path shown in them. */
export function checkSource(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const bindings = childProcessBindings(source);
  const values = localValues(source);
  const comments = commentsOf(source);
  const test = isTestPath(file);
  const failures: string[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const spawner = spawnerOf(node.expression, bindings);
      if (spawner !== null) {
        const options = optionsOf(node, spawner, values);
        // A non-detached test child inherits the test runner's console; only a detached one gets
        // a new console window of its own. Options that cannot be read may detach, so they count.
        const detached = flagValue(options, values, 'detached');
        const checked = !test || detached === 'true' || detached === 'unknown';
        if (checked && flagValue(options, values, 'windowsHide') !== 'true') {
          if (!isExempt(comments, node, source)) {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            failures.push(
              `${file}:${line}: ${node.expression.getText(source)}() can open a console window on Windows; pass windowsHide: true, or put // windows-hide-exempt: <reason> on or above the call`
            );
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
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
